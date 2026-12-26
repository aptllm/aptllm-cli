// Run only in the evaluation job. This executes trusted repository code.
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const name = process.env.APTLLM_CHALLENGE;
if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name ?? ""))
  throw Error("Invalid challenge");
function file(path) {
  let part = ".";
  for (const segment of path.split("/")) {
    if (
      !/^[-\w. ]+$/.test(segment) ||
      [".", "..", ".aptllm", ".nest", ".git"].includes(segment)
    )
      throw Error("Expected a repository file");
    part = join(part, segment);
    if (lstatSync(part).isSymbolicLink()) throw Error("Symlinks unsupported");
  }
  if (!lstatSync(part).isFile()) throw Error("Expected a file");
  return part;
}
const manifest =
  name === "default" ? "aptllm.json" : "challenges/" + name + "/aptllm.json";
const spec = JSON.parse(readFileSync(file(manifest), "utf8"));
const cwd = mkdtempSync(join(tmpdir(), "aptllm-evaluate-"));
try {
  for (const path of [spec.solution, ...spec.inputs]) {
    const source = file(path);
    const target = join(cwd, source);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
  const [program, ...args] = spec.evaluate;
  if (!Number.isSafeInteger(spec.timeoutMs) || spec.timeoutMs < 1 || spec.timeoutMs > 2147478647)
    throw Error("Invalid timeoutMs");
  const env = { APTLLM_CHALLENGE: name };
  for (const key of ["PATH", "HOME", "TMPDIR", "TEMP", "TMP", "LANG",
    "JAVA_HOME", "GOROOT", "GOCACHE", "RUSTUP_HOME", "CARGO_HOME", "SystemRoot"])
    if (process.env[key]) env[key] = process.env[key];
  const run = spawnSync(program, args, {
    env,
    cwd,
    encoding: "utf8",
    input: "",
    timeout: spec.timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 1048576,
  });
  if (run.error?.code === "ENOENT")
    throw Error(
      "Evaluator command unavailable. Install " +
        program +
        " on the runner or update aptllm.json.",
    );
  if (run.error) throw run.error;
  if (run.status !== 0) {
    if (new URL(import.meta.url).search !== "?local")
      throw Error(run.stderr.slice(-1000) || "Evaluation failed");
    const bytes = Buffer.from(run.stderr);
    if (bytes.length <= 1000) throw Error(run.stderr || "Evaluation failed");
    let head = 480, tail = bytes.length - 480;
    while ((bytes[head] & 0xc0) === 0x80) head--;
    while ((bytes[tail] & 0xc0) === 0x80) tail++;
    throw Error(
      bytes.toString("utf8", 0, head) +
      "\n... " + (tail - head) + " bytes omitted ...\n" +
      bytes.toString("utf8", tail),
    );
  }
  const output = JSON.parse(run.stdout);
  const key = spec.seeds ? "samples" : spec.criteria ? "metrics" : "score";
  if (!Object.hasOwn(output, key)) throw Error("Expected " + key);
  if (key === "score" && !Number.isFinite(output.score))
    throw Error("Expected a finite numeric score");
  const result = JSON.stringify({ [key]: output[key] });
  if (Buffer.byteLength(result) > 65536)
    throw Error("Result exceeds report limit");
  if (process.env.GITHUB_STEP_SUMMARY) {
    // Keep repository-controlled text out of the Markdown summary.
    const summary =
      key === "score" ? "Score " + output.score : "Collected " + key;
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      "### AptLLM · " + name + "\n\n" + summary + "\n",
    );
  }
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, "result=" + result + "\n");
  else console.log(result);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
