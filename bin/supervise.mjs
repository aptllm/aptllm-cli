import { spawn } from "node:child_process";

// This bounds a trusted local evaluation. A process group is not a sandbox.
export function runEvaluator(program, args, cwd, env, timeout) {
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(program, args, {
      cwd,
      env,
      detached: grouped,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks = { stdout: [], stderr: [] };
    let failure;
    function stop(error) {
      failure ??= error;
      if (error) {
        child.stdout.destroy();
        child.stderr.destroy();
      }
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch (cause) {
        if (cause.code !== "ESRCH") failure ??= cause;
      }
    }
    const interrupt = () => stop(Error("Evaluation interrupted"));
    process.once("SIGINT", interrupt);
    process.once("SIGTERM", interrupt);
    const timer = setTimeout(
      () => stop(Error("Evaluator timed out after " + timeout + " ms")),
      timeout,
    );
    for (const stream of ["stdout", "stderr"]) {
      let size = 0;
      child[stream].on("data", (chunk) => {
        if (failure) return;
        size += chunk.length;
        if (size > 1048576)
          stop(Error("Evaluator " + stream + " exceeds 1 MiB"));
        else chunks[stream].push(chunk);
      });
      child[stream].on("error", stop);
    }
    child.once("error", (error) => {
      failure ??=
        error.code === "ENOENT"
          ? Error(
              "Evaluator command unavailable. Check the working directory and install " +
                program +
                " or update aptllm.json.",
            )
          : error;
    });
    // Descendants may still hold the pipes open after the direct child exits.
    child.once("exit", () => {
      if (grouped) stop();
    });
    child.once("close", (status) => {
      clearTimeout(timer);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      if (failure) return reject(failure);
      resolve({
        status,
        stdout: Buffer.concat(chunks.stdout).toString("utf8"),
        stderr: Buffer.concat(chunks.stderr),
      });
    });
  });
}

export function diagnostic(bytes) {
  if (bytes.length <= 1000)
    return bytes.toString("utf8").trimEnd() || "Evaluation failed";
  let head = 480,
    tail = bytes.length - 480;
  while ((bytes[head] & 0xc0) === 0x80) head--;
  while ((bytes[tail] & 0xc0) === 0x80) tail++;
  return (
    bytes.toString("utf8", 0, head) +
    "\n... " +
    (tail - head) +
    " bytes omitted ...\n" +
    bytes.toString("utf8", tail).trimEnd()
  );
}
