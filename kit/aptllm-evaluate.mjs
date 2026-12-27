// Compatibility entry point for checkouts that invoke the kit directly.
process.env.INPUT_CHALLENGE = process.env.APTLLM_CHALLENGE ?? "default";
process.argv = [process.execPath, process.argv[1], process.env.GITHUB_OUTPUT ? "action" : "baseline"];
if (!process.env.GITHUB_OUTPUT) process.argv.push("--challenge", process.env.INPUT_CHALLENGE);
await import("../bin/aptllm.mjs");
