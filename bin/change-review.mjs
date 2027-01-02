import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { parseArgs } from "node:util";

export const reviewUsage = [
  "aptllm [--challenge NAME] review --base REV [--repeat 1..20] [--min-gain NUMBER] [--require-validation] [--expect-confirmation SHA256] [--reproduce PLAN.DEVELOPMENT.RESULT] (--dry-run | --expect-plan SHA256)",
  "aptllm review --bundle PATH/TO/review.json --dry-run [--repeat 1..20] [--min-gain NUMBER] [--require-validation]",
  "After inspecting and applying the patch, check its exact inputs against a Runner review bundle. This checks files and rules only. It does not verify the author or scores.",
  "Preview one selected edit. No project code runs until you execute the returned plan.command or plan.argv with --expect-plan.",
  "Requires an open challenge with confirmation and unchanged benchmark files. Uses three development pairs by default.",
  "Use --expect-confirmation with the full confirmation fingerprint to check the held-out rules before starting development.",
  "Every pair must strictly improve by at least --min-gain in score units without regressing any criterion. Only then run one confirmation pair.",
  "Run once in a trusted checkout without secrets. Keep the JSON locally. Review the markdown field before sharing it.",
  "A reviewer with the same edit can preview reproduce.command. Use it unchanged. A different plan stops before measurement. Different measurements block the review.",
].join("\n");

export function pairBudget(developmentPairs, confirmationPairs, declared) {
  const maxMeasurements = 2 * (developmentPairs + confirmationPairs);
  return {
    developmentPairs,
    confirmationPairs,
    maxMeasurements,
    maxValidations: declared ? maxMeasurements : 0,
  };
}

function digest(parts) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

// Keep only decision evidence. In particular, evaluator receipts, diagnostics,
// case IDs, environment variables and arbitrary manifest text stay local.
function assess(result, minimum, declared) {
  const pairs = result.pairs.map((pair) => {
    const { base, working, delta, criteria = [], guards = [] } = pair;
    const invalid =
      pair.verdict === "invalid" ||
      !Number.isFinite(delta) ||
      (declared && [base, working].some((row) => row.validation !== "passed"));
    const gain = invalid ? null : result.direction === "min" ? -delta : delta;
    const losses = criteria
      .filter((row) => row.verdict === "regressed")
      .map((row) => row.name);
    let reason;
    if (invalid) reason = "invalid";
    else if (guards.some((row) => !row.passed)) reason = "guard";
    else if (losses.length) reason = "criterion";
    else if (gain === 0) reason = "tied";
    else if (gain < 0) reason = "regressed";
    else if (gain < minimum) reason = "below-minimum";
    else if (pair.verdict !== "improved") reason = "invalid";
    return {
      base: base.score,
      working: working.score,
      gain,
      reason,
      losses,
      guards,
      // Capture all scored criteria and seed measurements, even if a
      // zero-weight check or offsetting changes leave the total unchanged.
      ...((base.metrics || working.metrics) && {
        metricsFingerprint: digest([
          base.metrics,
          working.metrics,
          base.samples,
          working.samples,
        ]),
      }),
    };
  });
  const passed = pairs.length && pairs.every((pair) => !pair.reason);
  return {
    state: passed ? "passed" : "blocked",
    validation: result.validation,
    planFingerprint: result.planFingerprint,
    pairs,
  };
}

function markdown(report) {
  const fmt = (value) => value ?? "—";
  const lines = [
    "### Local review · " + report.challenge + " · " + report.outcome,
    "",
    (report.direction === "min" ? "Lower" : "Higher") +
      " scores win. Required gain per pair ≥ " +
      report.policy.minimumGain +
      " with strict improvement. Validation " +
      report.validation +
      ".",
    "",
    "| Pair | Base | Edit | Gain | Decision |",
    "| --- | ---: | ---: | ---: | --- |",
  ];
  for (const [label, phase] of [
    ["Development", report.development],
    ["Confirmation", report.confirmation],
  ]) {
    for (const [index, row] of phase.pairs.entries()) {
      const why =
        row.reason === "criterion"
          ? "Regressed " + row.losses.join(", ")
          : row.reason === "below-minimum"
            ? "Below minimum gain"
            : row.reason === "guard"
              ? "Failed guard"
              : (row.reason ?? "Passed");
      lines.push(
        "| " +
          [
            label + " " + (index + 1),
            fmt(row.base),
            fmt(row.working),
            fmt(row.gain),
            why,
          ].join(" | ") +
          " |",
      );
    }
  }
  if (report.confirmation.state === "skipped")
    lines.push(
      "",
      report.development.state === "passed"
        ? "Confirmation skipped because the development measurements differ from the original review."
        : "Confirmation skipped because development did not pass.",
    );
  for (const guard of report.confirmation.pairs[0]?.guards ?? [])
    lines.push(
      "",
      "- " +
        guard.metric +
        " · " +
        guard.base +
        " → " +
        guard.working +
        " (" +
        guard.direction +
        ", tolerance " +
        guard.tolerance +
        ") · " +
        (guard.passed ? "passed" : "failed"),
    );
  if (report.warningCount)
    lines.push(
      "",
      "Review " +
        report.warningCount +
        " local warnings before accepting this result.",
    );
  if (report.validation === "undeclared")
    lines.push(
      "",
      "No validator declared. Verify correctness with the project tests.",
    );
  for (const [key, value] of [
    ["Base commit", report.base],
    ["Benchmark", report.benchmark],
    ["Base solution", report.baseSha256],
    ["Edited solution", report.workingSha256],
    ["Confirmation rules", report.confirmationFingerprint],
    ["Review plan", report.planFingerprint],
    ["Measurements", report.resultFingerprint],
  ])
    lines.push("", key + " `" + value + "`");
  if (report.reproduction) {
    lines.push(
      "",
      report.reproduction.state === "matched"
        ? "Matched the recorded measurements. The review decision still applies."
        : "Measurements differ from the original review. Compare the environment, inputs and individual pairs before accepting this change.",
    );
  }
  if (report.reproduce) {
    lines.push(
      "",
      "#### Reproduce locally",
      "",
      "Check out the same edit and inspect the project code. Preview the exact review without running the evaluator.",
      "",
      "```sh",
      report.reproduce.command,
      "```",
      "",
      "Check the plan and budget before running `plan.command` in a trusted environment without secrets. Check the exit status, `outcome` and `reproduction.state`.",
    );
  }
  lines.push(
    "",
    "Local measurements only. Check the diff, environment and test coverage before accepting a change.",
  );
  return lines.join("\n");
}

// Read only the file the reviewer selected. Do not follow paths, run commands,
// apply patches or import scores from the bundle.
function bundleData(path) {
  const limit = 256 * 1024;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || !before.size || before.size > limit) throw Error();
    const fd = openSync(path, constants.O_RDONLY |
      (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const file = fstatSync(fd);
      if (!file.isFile() || file.dev !== before.dev || file.ino !== before.ino ||
        file.size !== before.size) throw Error();
      const bytes = Buffer.alloc(file.size + 1);
      let used = 0;
      while (used < bytes.length) {
        const n = readSync(fd, bytes, used, bytes.length - used, null);
        if (!n) break;
        used += n;
      }
      const data = bytes.subarray(0, used);
      if (used !== file.size || !isUtf8(data)) throw Error();
      return JSON.parse(data.toString("utf8"));
    } finally {
      closeSync(fd);
    }
  } catch {
    throw Error("Cannot read the review bundle. Choose a regular UTF-8 review.json file up to 256 KiB.");
  }
}

function readBundle(path) {
  const record = bundleData(path);
  const p = record?.preview;
  const sha = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const required = record?.validation === "passed";
  if (
    !p || typeof p.challenge !== "string" || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(p.challenge) ||
    typeof p.base !== "string" || !/^[a-f0-9]{40}$/.test(p.base) ||
    ![p.benchmark, p.confirmationFingerprint, p.baseSha256, p.workingSha256].every(sha) ||
    record.state !== "passed" || record.benchmark !== p.benchmark ||
    (!required && record.validation !== "undeclared") ||
    record.replayEvaluations !== 4 || record.replayValidations !== (required ? 4 : 0)
  ) throw Error("Incomplete review bundle. Check the Runner version, replay and validation status.");

  // Both workers supply the same preview. Bun also records the revision
  // and edit digest. The native worker keeps the revision in its settings.
  const native = Object.hasOwn(record, "settings");
  if (
    (native && (record.settings?.revision !== p.base || record.settings?.challenge !== p.challenge)) ||
    ((!native || Object.hasOwn(record, "revision")) && record.revision !== p.base) ||
    ((!native || Object.hasOwn(record, "digest")) && record.digest !== p.workingSha256)
  ) throw Error("The review bundle disagrees about the revision or edit.");
  const argv = [
    "aptllm", "--challenge", p.challenge, "--expect-benchmark", p.benchmark,
    "review", "--base", p.base, ...(required ? ["--require-validation"] : []),
    "--expect-confirmation", p.confirmationFingerprint, "--dry-run",
  ];
  if (!Array.isArray(p.argv) || p.argv.length !== argv.length ||
    argv.some((arg, i) => p.argv[i] !== arg) || p.command !== argv.join(" "))
    throw Error("The review bundle instructions disagree with its inputs or validation status.");
  return { ...p, required };
}

export async function reviewChange(args, inspect, expected, parseLimit) {
  const { values, tokens } = parseArgs({
    args,
    tokens: true,
    options: {
      base: { type: "string" },
      bundle: { type: "string" },
      repeat: { type: "string" },
      "min-gain": { type: "string" },
      "require-validation": { type: "boolean" },
      "expect-confirmation": { type: "string" },
      "expect-plan": { type: "string" },
      reproduce: { type: "string" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) return reviewUsage;
  if (new Set(tokens.map((t) => t.name)).size !== tokens.length)
    throw Error("Specify each review option once.");
  const fromBundle = values.bundle !== undefined;
  if (fromBundle && (!values["dry-run"] || values["expect-plan"] !== undefined || values.reproduce !== undefined))
    throw Error("Use --bundle only with --dry-run. Execute the returned plan separately or use --reproduce for measured results.");
  const bundle = fromBundle ? readBundle(values.bundle) : undefined;
  if (bundle && ((expected && bundle.benchmark !== expected) ||
    (values["expect-confirmation"] !== undefined && bundle.confirmationFingerprint !== values["expect-confirmation"])))
    throw Error("Your benchmark or confirmation fingerprint differs from the review bundle.");
  const compare = (options, pin) => inspect(options, pin, bundle?.challenge);
  const revision = values.base ?? bundle?.base;
  const confirmationPin = values["expect-confirmation"] ?? bundle?.confirmationFingerprint;
  const repeat = values.repeat ?? "3";
  if (!revision || !/^(?:[1-9]|1[0-9]|20)$/.test(repeat))
    throw Error(reviewUsage);
  const minimumGain = parseLimit(values["min-gain"] ?? "0", "--min-gain");
  if (minimumGain < 0)
    throw Error("Use a nonnegative --min-gain in absolute score units.");
  const reference = values.reproduce;
  if (
    reference !== undefined &&
    !/^[a-f0-9]{64}(?:\.[a-f0-9]{64}){2}$/.test(reference)
  )
    throw Error(
      "Use --reproduce PLAN.DEVELOPMENT.RESULT exactly as printed in the original review.",
    );
  const pin = values["expect-plan"];
  if ((pin !== undefined) === !!values["dry-run"])
    throw Error(
      "Preview with --dry-run, then run the returned command with --expect-plan.",
    );
  if (pin !== undefined && !/^[a-f0-9]{64}$/.test(pin))
    throw Error(
      "Use the full --expect-plan fingerprint from the review preview.",
    );

  // Resolve a moving ref once. Both phase plans cover the editable bytes and
  // modes. The confirmation plan also binds the separate rules and inputs.
  const fixed = await compare(
    [
      "--base",
      revision,
      "--confirm",
      "--dry-run",
      ...(confirmationPin !== undefined ? ["--expect-confirmation", confirmationPin] : []),
    ],
    expected ?? bundle?.benchmark,
  );
  if (bundle) {
    if (fixed.base !== bundle.base || fixed.baseSha256 !== bundle.baseSha256)
      throw Error("The base revision or original files differ from the review bundle.");
    if (fixed.workingSha256 !== bundle.workingSha256)
      throw Error("The local edit differs from the review bundle. Check the patch and local changes before previewing again.");
    if ((fixed.validation === "pending") !== bundle.required)
      throw Error("The local validation rule differs from the review bundle.");
  }
  if (fixed.status !== "open")
    throw Error(
      "Use compare for a regression guard. Review requires an open challenge.",
    );
  if (fixed.identical)
    throw Error(
      "Editable files are unchanged. Choose the revision before the edit or use compare to measure repeatability.",
    );
  if (fixed.changedModes)
    throw Error(
      "Review requires unchanged file permissions. Inspect the mode change separately with compare.",
    );
  const declared = fixed.validation === "pending";
  const requireValidation = !!values["require-validation"] || !!bundle?.required;
  if (requireValidation && !declared)
    throw Error("Declare validate in aptllm.json before requiring validation.");
  const devArgs = ["--base", fixed.base, "--repeat", repeat];
  const dev = await compare([...devArgs, "--dry-run"], fixed.benchmark);
  if (
    dev.baseSha256 !== fixed.baseSha256 ||
    dev.workingSha256 !== fixed.workingSha256 ||
    dev.changedModes ||
    dev.changedInputs.length
  )
    throw Error("Files changed during planning. Recheck the edit.");
  const policy = { minimumGain, requireValidation };
  const budget = pairBudget(Number(repeat), 1, declared);
  const originalPlan = digest([
    "aptllm-review-v1",
    dev.plan.fingerprint,
    fixed.plan.fingerprint,
    policy,
  ]);
  // Keep the underlying review identity stable across machines. Bind the
  // expected evidence separately so removing it invalidates an authorized run.
  const [requiredPlan, expectedDevelopment, expectedResult] =
    reference?.split(".") ?? [];
  const fingerprint = reference
    ? digest([
        "aptllm-reproduction-v1",
        originalPlan,
        expectedDevelopment,
        expectedResult,
      ])
    : originalPlan;
  if (
    (requiredPlan && originalPlan !== requiredPlan) ||
    (pin !== undefined && pin !== fingerprint)
  )
    throw Error(
      "Review plan changed. Preview the edit, rules and budget again.",
    );
  const { challenge, base, benchmark, baseSha256, workingSha256, direction } =
    fixed;
  const identity = {
    challenge,
    base,
    benchmark,
    baseSha256,
    workingSha256,
    direction,
    policy,
    budget,
    confirmationFingerprint: fixed.confirmation.fingerprint,
  };
  const reviewArgs = [
    "aptllm",
    "--challenge",
    challenge,
    "--expect-benchmark",
    benchmark,
    "review",
    "--base",
    base,
    "--repeat",
    repeat,
    "--min-gain",
    String(minimumGain),
    ...(requireValidation ? ["--require-validation"] : []),
    "--expect-confirmation",
    fixed.confirmation.fingerprint,
  ];
  if (!pin) {
    const argv = [
      ...reviewArgs,
      ...(reference ? ["--reproduce", reference] : []),
      "--expect-plan",
      fingerprint,
    ];
    return {
      ...identity,
      ...(reference && {
        reproduction: {
          originalPlan,
          expectedDevelopment,
          expectedResult,
          state: "pending",
        },
      }),
      dryRun: true,
      ...(bundle && { bundle: { inputs: "matched" } }),
      metric: fixed.metric,
      validation: fixed.validation,
      warnings: fixed.warnings,
      confirmation: fixed.confirmation,
      plan: { fingerprint, argv, command: argv.join(" ") },
    };
  }
  const development = assess(
    await compare(
      [...devArgs, "--expect-plan", dev.plan.fingerprint],
      benchmark,
    ),
    minimumGain,
    declared,
  );
  const developmentFingerprint = digest([
    "aptllm-development-v1",
    originalPlan,
    development,
  ]);
  const developmentChanged =
    !!reference && expectedDevelopment !== developmentFingerprint;
  const confirmation =
    development.state === "passed" && !developmentChanged
      ? assess(
          await compare(
            [
              "--base",
              base,
              "--confirm",
              "--expect-confirmation",
              fixed.confirmation.fingerprint,
              "--expect-plan",
              fixed.plan.fingerprint,
            ],
            benchmark,
          ),
          minimumGain,
          declared,
        )
      : { state: "skipped", pairs: [] };
  const validation = !declared
    ? "undeclared"
    : development.validation === "passed" &&
        (confirmation.state === "skipped" ||
          confirmation.validation === "passed")
      ? "passed"
      : "failed";
  // Only stable evidence from assess() enters this comparison. No timings,
  // arbitrary evaluator output, local paths or Markdown formatting.
  const resultFingerprint = digest([
    "aptllm-measurements-v1",
    originalPlan,
    validation,
    development,
    confirmation,
  ]);
  const differs =
    developmentChanged || (!!reference && expectedResult !== resultFingerprint);
  const outcome =
    confirmation.state === "passed" && !differs ? "improved" : "blocked";
  if (differs)
    console.error(
      "Measurements differ from the recorded review. Inspect the individual pairs and environment.",
    );
  const preview = [
    ...reviewArgs,
    "--reproduce",
    [originalPlan, developmentFingerprint, resultFingerprint].join("."),
    "--dry-run",
  ];
  if (outcome === "blocked") process.exitCode = 1;
  const report = {
    schema: "aptllm-review-v1",
    ...identity,
    developmentFingerprint,
    resultFingerprint,
    ...(reference && {
      reproduction: {
        originalPlan,
        expectedDevelopment,
        expectedResult,
        state: differs ? "different" : "matched",
      },
    }),
    ...(!differs && {
      reproduce: { argv: preview, command: preview.join(" ") },
    }),
    outcome,
    validation,
    warningCount: fixed.warnings.length,
    planFingerprint: fingerprint,
    development,
    confirmation,
  };
  return { ...report, markdown: markdown(report) };
}
