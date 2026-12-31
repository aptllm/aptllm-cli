// Both jobs use the same reviewed Action and reporter revision.
export const validationPin = "702e478ecb94dbe5c007c91efce08ef37ce7edd9";
// The previous generator used the same workflow shape. Accept only its
// complete output, including matching revisions for every measurement.
const previousPin = "cc618ebb5e8263656eace9076e7e0b882a9be758";
export function needsValidationAction(spec) {
  return Boolean(
    spec.validate ||
    spec.receiptSchema ||
    spec.seeds ||
    spec.status === "guard",
  );
}
export function workflowContent(names, specs, manual = false, hosted = false, designated = []) {
  const pin = validationPin;
  const lines = [
    "name: AptLLM repository measurements",
    "on:",
    ...(manual ? [] : ["  push:"]),
    "  workflow_dispatch:",
    "permissions: {}",
    "concurrency:",
    "  group: aptllm-report-${{ github.ref }}",
    "  cancel-in-progress: true",
    "jobs:",
    "  evaluate:",
    "    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch) && (github.event_name == 'workflow_dispatch' || vars.APTLLM_PLATFORM_ORIGIN != '')",
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 20",
    "    permissions:",
    "      contents: read",
    "    outputs:",
    ...names.flatMap((_, i) => [
      "      result" + i + ": ${{ steps.m" + i + ".outputs.result }}",
      "      pin" + i + ": ${{ steps.m" + i + ".outputs.benchmark }}",
    ]),
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "        with:",
    "          persist-credentials: false",
    ...(specs.some(
      (s) =>
        (s.evaluate.command ?? s.evaluate)[0] === "bun" ||
        s.validate?.[0] === "bun",
    )
      ? [
          "      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
          "        with:",
          "          bun-version: 1.4.4",
        ]
      : []),
    ...names.flatMap((name, i) => [
      "      - name: Measure " + name,
      "        id: m" + i,
      "        if: ${{ !cancelled() }}",
      "        uses: aptllm/aptllm-cli@" + pin,
      "        with:",
      "          challenge: " + JSON.stringify(name),
      ...(hosted ? ['          hosted: "true"'] : []),
    ]),
    "  report:",
    "    needs: evaluate",
    "    if: ${{ !cancelled() && needs.evaluate.result != 'skipped' && vars.APTLLM_PLATFORM_ORIGIN != '' }}",
    "    runs-on: ubuntu-24.04",
    "    timeout-minutes: 5",
    "    permissions:",
    "      contents: read",
    "      id-token: write",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "        with:",
    "          repository: aptllm/aptllm-cli",
    "          ref: " + pin,
    "          persist-credentials: false",
    "          sparse-checkout: kit/aptllm-report.ts",
    "          sparse-checkout-cone-mode: false",
    "      - uses: actions/setup-node@2028fbc5c25fe9cf00d9f06a71cc4710d4507903",
    "        with:",
    "          node-version: 24",
    "          package-manager-cache: false",
    ...names.flatMap((name, i) => [
      "      - name: Report " + name,
      "        if: ${{ !cancelled() && needs.evaluate.outputs.result" +
        i +
        " != '' && needs.evaluate.outputs.pin" +
        i +
        " != '' }}",
      "        env:",
      "          APTLLM_PLATFORM_ORIGIN: ${{ vars.APTLLM_PLATFORM_ORIGIN }}",
      "          APTLLM_CHALLENGE: " + JSON.stringify(name),
      ...(designated.includes(name)
        ? ["          APTLLM_PUBLIC_CHALLENGE: " + JSON.stringify(name)]
        : []),
      "          APTLLM_BENCHMARK: ${{ needs.evaluate.outputs.pin" + i + " }}",
      "          APTLLM_RESULT: ${{ needs.evaluate.outputs.result" + i + " }}",
      "        run: node kit/aptllm-report.ts",
    ]),
  ];
  return lines.join("\n") + "\n";
}

// Only accept byte-for-byte output from this generator (apart from CRLF).
// Extracting names alone must never authorize a rewrite of a custom workflow.
export function generatedWorkflow(text) {
  if (!text) return;
  const names = [...text.matchAll(/^          challenge: "([a-z0-9][a-z0-9-]{0,47})"$/gm)].map(m => m[1]);
  if (!names.length || names.length > 32 || names.length !== new Set(names).size) return;
  const designated = [...text.matchAll(/^          APTLLM_PUBLIC_CHALLENGE: "([a-z0-9][a-z0-9-]{0,47})"$/gm)].map(m => m[1]);
  const manual = !text.includes("\n  push:\n");
  const hosted = text.includes('\n          hosted: "true"\n');
  const runtime = text.includes("uses: oven-sh/setup-bun@") ? "bun" : "node";
  const current = workflowContent(names, [{ evaluate: [runtime] }], manual, hosted, designated);
  const previous = current
    .replaceAll("uses: aptllm/aptllm-cli@" + validationPin, "uses: aptllm/aptllm-cli@" + previousPin)
    .replace("          ref: " + validationPin + "\n", "          ref: " + previousPin + "\n");
  if (text !== current && text !== previous) return;
  return { names, designated, manual, hosted, current, pin: text === current ? validationPin : previousPin };
}

// One unified hunk, without shelling out to Git or reading the user's config.
export function workflowDiff(path, original, content) {
  if (original === content) return "No workflow changes.";
  const a = original ? original.trimEnd().split("\n") : [];
  const b = content.trimEnd().split("\n");
  let first = 0, suffix = 0;
  while (first < a.length && a[first] === b[first]) first++;
  while (suffix < Math.min(a.length, b.length) - first &&
      a.at(-1 - suffix) === b.at(-1 - suffix)) suffix++;
  const start = Math.max(0, first - 3), trim = Math.max(0, suffix - 3);
  return [
    original ? "--- a/" + path : "--- /dev/null", "+++ b/" + path,
    "@@ -" + (a.length ? start + 1 : 0) + "," + (a.length - trim - start) +
      " +" + (start + 1) + "," + (b.length - trim - start) + " @@",
    ...a.slice(start, first).map(line => " " + line),
    ...a.slice(first, a.length - suffix).map(line => "-" + line),
    ...b.slice(first, b.length - suffix).map(line => "+" + line),
    ...b.slice(b.length - suffix, b.length - trim).map(line => " " + line),
  ].join("\n");
}
