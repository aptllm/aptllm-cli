// Preserve existing workflows unless the manifest requires the newer runtime.
export const validationPin = "410d9290e43dbc1001480751a88b3b19eb4dacc4";
export function needsValidationAction(spec) {
  return Boolean(
    spec.validate ||
    spec.receiptSchema ||
    spec.seeds ||
    spec.status === "guard",
  );
}
export function workflowContent(names, specs, manual = false) {
  const pin = specs.some(needsValidationAction)
    ? validationPin
    : "d22c3b135b781fa012aa9900015612f72199c11a";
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
      "          APTLLM_BENCHMARK: ${{ needs.evaluate.outputs.pin" + i + " }}",
      "          APTLLM_RESULT: ${{ needs.evaluate.outputs.result" + i + " }}",
      "        run: node kit/aptllm-report.ts",
    ]),
  ];
  return lines.join("\n") + "\n";
}
