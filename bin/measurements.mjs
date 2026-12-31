// Summarize paired differences directly. A difference of medians discards
// pairing. Invalid pairs are still present in the detailed comparison.
function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return {
    min: sorted[0],
    median:
      sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2,
    mean: sorted.reduce((sum, x) => sum + x / sorted.length, 0),
    max: sorted.at(-1),
  };
}

export function summarize(pairs) {
  const valid = pairs.filter(
    (p) => p.verdict !== "invalid" && Number.isFinite(p.delta),
  );
  return {
    valid: valid.length,
    excluded: pairs.length - valid.length,
    ...(valid.length && {
      base: distribution(valid.map((p) => p.base.score)),
      working: distribution(valid.map((p) => p.working.score)),
      delta: distribution(valid.map((p) => p.delta)),
    }),
  };
}

// Produce a copyable review note without raw paths, data, logs or case names.
// Treat free-form repository text as data even in a Markdown renderer.
export function reviewNote(result) {
  const { challenge, metric, direction, summary, pairs, counts } = result;
  const literal = (value) =>
    "\x60" +
    value.replace(/[\x60|\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim() +
    "\x60";
  const repeatability = counts.varied !== undefined;
  const label = result.confirmation ? "Confirmation · " + result.confirmation.state :
    repeatability ? "Repeatability" : "Local comparison";
  const lines = [
    "### AptLLM · " + literal(challenge) + " · " + label,
    "",
    literal(metric) +
      " · " +
      (direction === "min" ? "lower" : "higher") +
      " is better. Both sides used the working evaluator.",
    "",
    repeatability
      ? counts.varied + " varied · " + counts.tied + " tied · " + counts.invalid + " invalid"
      : (result.status === "guard" ? counts.held + " held · " : counts.improved + " improved · ") +
        counts.tied + " tied · " + counts.regressed + " regressed · " + counts.invalid + " invalid",
    "",
  ];
  if (result.scope === "development")
    lines.push("Development only. The project declares a separate confirmation step.", "");
  if (result.status === "guard") lines.push("Regression guard. Preserve the existing floor.", "");
  lines.push("Validation " + result.validation + ".", "");
  for (const warning of result.warnings) lines.push("**Review** " + literal(warning), "");
  if (result.changedInputs.length)
    lines.push(
      "**Review required.** Benchmark inputs differ from the base or were missing there (" +
        result.changedInputs.length +
        ").",
      "",
    );
  if (result.changedModes?.length)
    lines.push("**Review required.** Editable file permissions changed.", "");
  else if (result.identical)
    lines.push("The editable files match the base. Use the revision before your change to measure its effect.", "");
  if (summary.excluded)
    lines.push(
      "**Outside limits.** Invalid pairs are excluded from the summary. Review the failed checks locally.",
      "",
    );
  lines.push(
    "| Pair | Base | Working | Working − base | Outcome |",
    "| --- | ---: | ---: | ---: | --- |",
  );
  for (const [i, p] of pairs.entries())
    lines.push(
      "| " +
        [
          i + 1,
          p.base.score ?? "—",
          p.working.score ?? "—",
          p.delta ?? "—",
          p.verdict,
        ].join(" | ") +
        " |",
    );
  if (summary.valid)
    lines.push(
      "",
      "Median paired difference " +
        literal(String(summary.delta.median)) +
        " across " +
        summary.valid +
        " valid " +
        (summary.valid === 1 ? "pair." : "pairs."),
    );
  for (const [i, p] of pairs.entries()) {
    const failed = p.guards?.filter(g=>!g.passed).map(g=>literal(g.metric));
    if (failed?.length) lines.push("", "**Failed confirmation guards in pair " + (i + 1) + "** " + failed.join(", "));
    const misses = p.criteria
      ?.filter((c) => c.verdict === "regressed")
      .map((c) => literal(c.name));
    if (misses?.length)
      lines.push(
        "",
        "**Regressed criteria in pair " + (i + 1) + "** " + misses.join(", "),
      );
    if (p.cases) {
      const c = p.cases;
      const report = c.varied !== undefined
        ? c.varied + " varied · " + c.unchanged + " unchanged"
        : c.improved + " improved · " + c.unchanged + " unchanged · " + c.regressed + " regressed";
      lines.push("", "Pair " + (i + 1) + " cases · " + report);
    }
  }
  lines.push(
    "",
    "- Base revision " + literal(result.base),
    "- Benchmark " + literal(result.benchmark),
    ...(result.planFingerprint ? ["- Reviewed comparison " + literal(result.planFingerprint)] : []),
    ...(result.confirmation ? ["- Confirmation fingerprint " + literal(result.confirmation.fingerprint)] : []),
    "- Base solution SHA-256 " + literal(result.baseSha256),
    "- Working solution SHA-256 " + literal(result.workingSha256),
    "",
    result.confirmation
      ? "Local confirmation only. Review correctness and environment. Independent reproduction is still needed."
      : "Local evidence only. Review correctness, environment and confirmation separately.",
  );
  return lines.join("\n");
}
