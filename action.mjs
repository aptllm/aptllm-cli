// Keep Action inputs separate from CLI arguments.
process.argv = [process.execPath, process.argv[1], "action"];
await import("./bin/aptllm.mjs");
