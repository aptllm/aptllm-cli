// Standalone Node 24 sender. No AptLLM checkout or package install required.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

type RequestFn = (url: URL, init: RequestInit) => Promise<Response>;
export async function submit(
  env: Record<string, string | undefined>,
  request: RequestFn = fetch,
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
  const body = JSON.stringify({
    version: 1,
    publicPush: env.APTLLM_PUBLIC_CHALLENGE === need("APTLLM_CHALLENGE") ? true : undefined,
    challenge: need("APTLLM_CHALLENGE"),
    revision: need("GITHUB_SHA"),
    benchmark: env.APTLLM_BENCHMARK || undefined,
    pullRequest:
      env.APTLLM_PR_NUMBER || env.APTLLM_PR_HEAD
        ? { number: Number(need("APTLLM_PR_NUMBER")), head: need("APTLLM_PR_HEAD") }
        : undefined,
    result: JSON.parse(need("APTLLM_RESULT")),
  });
  if (Buffer.byteLength(body) > 65536) throw Error("Report exceeds 64 KiB");
  const url = new URL(need("ACTIONS_ID_TOKEN_REQUEST_URL"));
  if (url.protocol !== "https:") throw Error("Expected HTTPS token service");
  url.searchParams.set(
    "audience",
    endpoint.href +
      "?sha256=" +
      createHash("sha256").update(body).digest("hex"),
  );
  const auth = await request(url, {
    redirect: "error",
    headers: {
      Authorization: "Bearer " + need("ACTIONS_ID_TOKEN_REQUEST_TOKEN"),
    },
  });
  if (!auth.ok)
    throw Error("GitHub identity request failed (" + auth.status + ")");
  const { value } = (await auth.json()) as { value: string };
  if (!value) throw Error("No GitHub identity token");
  const response = await request(endpoint, {
    method: "POST",
    body,
    redirect: "error",
    headers: {
      Authorization: "Bearer " + value,
      "Content-Type": "application/json",
    },
  });
  if (!response.ok)
    throw Error(
      "AptLLM rejected report (" +
        response.status +
        "). Check workflow, sync and challenge configuration.",
    );
  return (await response.json()) as { score: number | null; benchmark: string };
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
