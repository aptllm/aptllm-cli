// Standalone Node 24 sender. No AptLLM checkout or package install required.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

type RequestFn = (url: URL, init: RequestInit) => Promise<Response>;
const clock = {
  now: () => performance.now(),
  sleep: (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

class DeliveryError extends Error {
  retryMs?: number;
  constructor(message: string, retryMs?: number) {
    super(message);
    this.retryMs = retryMs;
  }
}

// Never shorten a provider delay or guess at a malformed header.
function retryAfter(response: Response, fallback?: number) {
  const value = response.headers.get("Retry-After");
  if (value === null) return fallback;
  if (/^\d+$/.test(value)) return Math.max(1000, Number(value) * 1000);
  const date = new Date(value);
  if (Number.isFinite(date.getTime()) && date.toUTCString() === value)
    return Math.max(1000, date.getTime() - Date.now());
}

function conflict(code: unknown, response: Response) {
  switch (code) {
    case "sync_busy":
    case "sync_pending":
      return new DeliveryError(
        "Repository sync is pending. Check status before rerunning the current revision.",
        retryAfter(response),
      );
    case "snapshot_unavailable":
    case "sync_stopped":
      return new DeliveryError(
        "Check repository access, sync status and the challenge name.",
      );
    case "unsigned_revision":
      return new DeliveryError(
        "The report revision must match the signed workflow run.",
      );
    case "benchmark_mismatch":
      return new DeliveryError(
        "The benchmark changed. Review the pinned inputs and measure again.",
      );
    case "attempt_conflict":
      return new DeliveryError(
        "This run attempt already reported a different result. Check its receipt.",
      );
    case "pr_head_unavailable":
      return new DeliveryError(
        "Check the current pull request head and measure that revision.",
      );
    case "revision_mismatch":
      return new DeliveryError(
        "The imported revision differs. Check sync status and measure the current default branch if this run was superseded.",
      );
    default:
      return new DeliveryError(
        "Check the imported revision, benchmark and previous run attempt before rerunning.",
      );
  }
}

// Limit decoded bytes even when the host streams a compressed response.
async function readJSON(response: Response) {
  if (!response.body) throw Error("Empty response");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 256 * 1024) throw Error("Oversized response");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function rejected(
  response: Response,
  identity: boolean,
  backoff: number,
) {
  const status = response.status;
  const transient = [408, 502, 503, 504].includes(status);
  const code =
    !identity && (status === 409 || status === 429)
      ? (await readJSON(response).catch(() => null))?.code
      : undefined;
  if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  if (identity)
    return new DeliveryError(
      "GitHub identity request failed. Check id-token permission.",
      transient || status === 429 ? retryAfter(response, backoff) : undefined,
    );
  if (transient)
    return new DeliveryError(
      "AptLLM is temporarily unavailable. Check the receipt before rerunning.",
      retryAfter(response, backoff),
    );
  if (status === 409) return conflict(code, response);
  if (status === 429) {
    if (code === "report_capacity")
      return new DeliveryError(
        "Report storage is at capacity. Contact support before sending more results.",
      );
    const delay =
      code === undefined || code === "rate_limited"
        ? retryAfter(response)
        : undefined;
    if (delay !== undefined)
      return new DeliveryError(
        "Report rate limit reached. Try again later.",
        delay,
      );
    return new DeliveryError(
      "Check request limits and report storage capacity before retrying.",
    );
  }
  if (status === 401)
    return new DeliveryError(
      "Check GitHub identity permission and the API origin.",
    );
  if (status === 403)
    return new DeliveryError(
      "Check repository access and the default branch reporting workflow.",
    );
  if (status === 400 || status === 413)
    return new DeliveryError("Check the report format and 64 KiB size limit.");
  if (status === 422)
    return new DeliveryError(
      "Check the configured score, metrics and seed samples.",
    );
  return new DeliveryError(
    "Check the reporting endpoint and repository settings.",
  );
}

const temporary = new Set([
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ECONNRESET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export async function submit(
  env: Record<string, string | undefined>,
  request: RequestFn = fetch,
  timer = clock,
) {
  function need(name: string) {
    const value = env[name];
    if (!value) throw Error("Missing " + name);
    return value;
  }
  const origin = new URL(need("APTLLM_PLATFORM_ORIGIN"));
  if (origin.protocol !== "https:" || origin.href !== origin.origin + "/")
    throw Error("Expected a bare HTTPS origin");
  const endpoint = new URL("/v1/actions/results", origin);
  const submission = {
    version: 1,
    publicPush:
      env.APTLLM_PUBLIC_CHALLENGE === need("APTLLM_CHALLENGE")
        ? true
        : undefined,
    challenge: need("APTLLM_CHALLENGE"),
    revision: need("GITHUB_SHA"),
    benchmark: env.APTLLM_BENCHMARK || undefined,
    pullRequest:
      env.APTLLM_PR_NUMBER || env.APTLLM_PR_HEAD
        ? {
            number: Number(need("APTLLM_PR_NUMBER")),
            head: need("APTLLM_PR_HEAD"),
          }
        : undefined,
    result: JSON.parse(need("APTLLM_RESULT")),
  };
  const body = JSON.stringify(submission);
  if (Buffer.byteLength(body) > 65536) throw Error("Report exceeds 64 KiB");
  const url = new URL(need("ACTIONS_ID_TOKEN_REQUEST_URL"));
  if (url.protocol !== "https:") throw Error("Expected HTTPS token service");
  url.searchParams.set(
    "audience",
    endpoint.href +
      "?sha256=" +
      createHash("sha256").update(body).digest("hex"),
  );
  const credential = need("ACTIONS_ID_TOKEN_REQUEST_TOKEN");
  const deadline = timer.now() + 65_000;
  for (let attempt = 1; ; attempt++) {
    const backoff = attempt * 1000;
    async function send(target: URL, init: RequestInit, identity: boolean) {
      const remaining = Math.floor(deadline - timer.now());
      if (remaining <= 0)
        throw new DeliveryError(
          "Report deadline reached. Check for an existing receipt.",
        );
      const signal = AbortSignal.timeout(
        Math.min(remaining, identity ? 8000 : 25_000),
      );
      try {
        const response = await request(target, {
          ...init,
          redirect: "error",
          signal,
        });
        if (!response.ok) {
          const error = await rejected(response, identity, backoff);
          error.message =
            (identity ? "GitHub" : "AptLLM") +
            " (" +
            response.status +
            "). " +
            error.message;
          throw error;
        }
        return await readJSON(response);
      } catch (error) {
        if (error instanceof DeliveryError) throw error;
        const code = (error as { cause?: { code?: string } })?.cause?.code;
        if (signal.aborted || (code && temporary.has(code)))
          throw new DeliveryError(
            "Connection interrupted. Check for an existing receipt.",
            backoff,
          );
        throw new DeliveryError(
          identity
            ? "GitHub identity request failed."
            : "Unable to confirm the report receipt. Check the API origin and workflow.",
        );
      }
    }

    try {
      // The audience and body are immutable across retries, including a lost response.
      const auth = await send(
        url,
        {
          headers: { Authorization: "Bearer " + credential },
        },
        true,
      );
      if (typeof auth?.value !== "string" || !auth.value)
        throw new DeliveryError("Missing GitHub identity token.");
      const receipt = await send(
        endpoint,
        {
          method: "POST",
          body,
          headers: {
            Authorization: "Bearer " + auth.value,
            "Content-Type": "application/json",
          },
        },
        false,
      );
      if (
        receipt?.revision !== submission.revision ||
        receipt.pullRequest?.number !== submission.pullRequest?.number ||
        receipt.pullRequest?.head !== submission.pullRequest?.head ||
        typeof receipt.benchmark !== "string" ||
        !/^[a-f0-9]{64}$/.test(receipt.benchmark) ||
        (submission.benchmark && receipt.benchmark !== submission.benchmark) ||
        (env.GITHUB_RUN_ID && receipt.run !== env.GITHUB_RUN_ID) ||
        (env.GITHUB_RUN_ATTEMPT &&
          receipt.attempt !== env.GITHUB_RUN_ATTEMPT) ||
        (receipt.score !== null && !Number.isFinite(receipt.score))
      )
        throw new DeliveryError(
          "Unexpected report receipt. Check the reported revision and benchmark.",
        );
      return receipt as { score: number | null; benchmark: string };
    } catch (error) {
      if (!(error instanceof DeliveryError)) throw error;
      const delay = error.retryMs;
      if (
        attempt >= 3 ||
        delay === undefined ||
        delay > 15_000 ||
        timer.now() + delay >= deadline
      )
        throw error;
      await timer.sleep(delay);
    }
  }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const report = await submit(process.env);
    console.log(
      "AptLLM recorded",
      report.benchmark,
      report.score === null ? "outside limits" : "score " + report.score,
    );
  } catch (e) {
    console.error(
      e instanceof SyntaxError
        ? "Invalid JSON"
        : e instanceof Error
          ? e.message
          : "Report failed",
    );
    process.exitCode = 1;
  }
}
