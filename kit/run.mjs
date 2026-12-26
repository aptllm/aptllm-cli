// The standalone CLI owns error formatting. Keep generated workflow files unchanged.
try {
  await import("./aptllm-evaluate.mjs?local");
} catch (error) {
  const message =
    error instanceof SyntaxError
      ? 'Expected only JSON on stdout, for example {"score":7}. Send progress to stderr.'
      : error.message;
  console.error(message);
  process.exitCode = 1;
}
