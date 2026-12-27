// These signals identify questions for review. They cannot prove reachability,
// algorithmic complexity or the size of the generated binary.
const heap = /alloc|heap|tracemalloc|traced|memory|peak bytes/i;
const work =
  /(?:\b(?:cpu|time|cycles?|work|instructions?|ir|latency|throughput|ops)\b|_ns\b)/i;
const ir = /\bir\b|llvm|instruction count/i;

function count(text, re) {
  return Array.from(text.matchAll(re)).length;
}
function lines(text) {
  return text ? text.split(/\r?\n/).length - Number(text.endsWith("\n")) : 0;
}
function largeTables(text) {
  const result = new Map();
  for (const [, name, bits, n] of text.matchAll(
    /\b(?:static|const)\s+(?:mut\s+)?(\w+)\s*:\s*(?:&\s*)?\[\s*[uif](8|16|32|64|128)\s*;\s*([\d_]+)\s*\]/g,
  ))
    result.set(name, (Number(n.replaceAll("_", "")) * Number(bits)) / 8);
  return result;
}
export function diffReview(spec, paths, original, candidate) {
  const warnings = new Set();
  let net = 0;
  const objective = [
    spec.metric,
    ...(spec.criteria ?? []).map((c) => c.name),
  ].join(" ");
  for (const [index, path] of paths.entries()) {
    const before = original[index].toString();
    const after = candidate[index].toString();
    if (before === after) continue;
    net += lines(after) - lines(before);
    const added = (pattern) => count(after, pattern) > count(before, pattern);
    if (heap.test(objective)) {
      if (
        added(
          /\b(?:struct|class|def|fn)\s+\w*(?:json|toml|parser|scanner|lexer|parse_)\w*/gi,
        )
      )
        warnings.add(
          "Review the new parser or scanner against a maintained library for correctness and CPU cost.",
        );
      if (added(/\b(?:def|fn|function)\s+\w*sort\w*/gi))
        warnings.add(
          "Compare the custom sort with the standard implementation at N and 2N.",
        );
    }
    if (!path.endsWith(".rs")) continue;
    if (ir.test(objective)) {
      if (added(/#\s*\[\s*inline\s*\(\s*never\s*\)\s*\]/g))
        warnings.add(
          "New #[inline(never)] can move work outside the IR count.",
        );
      if (added(/#\s*\[\s*cold\s*\]/g))
        warnings.add("New #[cold] can move work outside the IR count.");
    }
    const old = largeTables(before);
    for (const [key, size] of largeTables(after))
      if (size > 4096 && size > (old.get(key) ?? 0))
        warnings.add(
          "A new or expanded static array exceeds 4 KiB. Check binary size and cache pressure.",
        );
  }
  if (net > 200)
    warnings.add(
      "Net growth exceeds 200 lines (+" + net + "). Review maintenance cost.",
    );
  return [...warnings];
}

// Only inspect literal tool invocations. A Python harness for a Rust solution
// is expected to use the Rust toolchain.
function externalTools(sources) {
  const tools = new Map();
  for (const text of sources)
    for (const match of text.matchAll(
      /\b(?:subprocess\.(?:run|Popen|call|check_call|check_output)|os\.system|shutil\.which)\s*\(\s*(?:[\[(]\s*)?["'](?:[\w./-]+\/)?(cargo|rustc|node|npm|bun|gcc|g\+\+|clang|swift|go|make|cmake|java|git)(?=["'\s])/g,
    )) {
      const name = match[1];
      // Explicit optional builds and handled command absence are weaker signals.
      const before = text.slice(Math.max(0, match.index - 400), match.index);
      const after = text.slice(match.index, match.index + 700);
      const optional =
        /if [^\n]*\b(?:args|options)\.\w+[^\n]*:\s*\w*\s*=?\s*$/.test(before) ||
        (/\btry:\s*\w*\s*=?\s*$/.test(before) &&
          /\bexcept\b[^\n]*\b(?:OSError|FileNotFoundError)\b/.test(after));
      tools.set(name, optional && tools.get(name) !== false);
    }
  return [...tools].sort();
}

function calls(source) {
  const code = source
    .replace(
      /^[ \t]*#\[cfg\(test\)\]\s*(?:pub\s+)?mod\s+\w+\s*\{[\s\S]*?^\}/gm,
      "",
    )
    .replace(/\/\/[^\n]*/g, "")
    .replace(/\bfn\s+\w+/g, "");
  return new Set(
    Array.from(
      code.matchAll(/\b(\w+)(?:::\s*<[^>\n]{1,80}>)?\s*\(/g),
      (m) => m[1],
    ),
  );
}

// Cache each crate's call names once per scan. Skip uncertain results when
// the source budget is exhausted or the inventory is incomplete.
export function reviewer(sizes, read, limited) {
  const crates = new Map();
  function callers(path) {
    const owner = path.match(/^(.*\bsrc\/)/)?.[1];
    if (!owner || limited || !sizes.has(path)) return;
    if (!crates.has(owner)) {
      const all = new Set(),
        exports = new Set();
      for (const p of sizes.keys()) {
        if (
          !p.startsWith(owner) ||
          !p.endsWith(".rs") ||
          /(?:^|\/)(?:tests?|benches)(?:\/|\.rs$)/.test(p)
        )
          continue;
        const source = read(p);
        if (source === undefined) return;
        for (const name of calls(source)) all.add(name);
        for (const [declaration] of source.matchAll(
          /\bpub(?:\(\w+\))?\s+use\s+[^;]{1,4096};/g,
        ))
          for (const name of declaration.match(/\w+/g)) exports.add(name);
      }
      crates.set(owner, { all, exports });
    }
    return crates.get(owner);
  }
  return (spec, inputs) => {
    const warnings = [],
      review = [],
      probeOnly = [];
    const objectives = [
      spec.metric,
      ...(spec.criteria ?? []).map((c) => c.name),
    ].join(" ");
    if (heap.test(objectives) && !work.test(objectives) && !spec.validate)
      review.push(
        "No paired CPU or work budget declared. Test N and 2N and inspect the production caller.",
      );
    if (spec.solution.endsWith(".py")) {
      const sources = [
        spec.solution,
        ...inputs.filter((p) => p.endsWith(".py")),
      ]
        .map(read)
        .filter(Boolean);
      for (const [tool, optional] of externalTools(sources))
        (optional ? review : warnings).push(
          "Python may require " +
            tool +
            ". Test with a minimal PATH before claiming Python-only support.",
        );
    }
    if (spec.solution.endsWith(".rs")) {
      const probes = inputs.filter((p) =>
        /(?:^|\/)[\w-]*probe[\w-]*\.rs$/.test(p),
      );
      const source = probes.length && read(spec.solution);
      if (source) {
        const crate = callers(spec.solution);
        if (crate) {
          const real = crate.all;
          const tested = calls(probes.map(read).join("\n"));
          // A public API or shared implementation may have external users.
          // Distinguish this uncertainty from an isolated local entry point.
          const uncertain = [];
          const functions = [
            ...source.matchAll(
              /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)/gm,
            ),
          ];
          for (const [index, match] of functions.entries()) {
            const name = match[1];
            if (!tested.has(name) || real.has(name)) continue;
            const body = source.slice(match.index, functions[index + 1]?.index);
            const shared = functions.some(
              ([, other]) =>
                other !== name && real.has(other) && body.includes(other),
            );
            if (
              match[0].startsWith("pub ") ||
              shared ||
              crate.exports.has(name)
            )
              uncertain.push(name);
            else probeOnly.push(name);
          }
          if (uncertain.length)
            review.push(
              "No direct non-test caller found for " +
                uncertain.slice(0, 6).join(", ") +
                ". Trace shared kernels or exported APIs to the production caller.",
            );
        }
      }
      if (probeOnly.length)
        warnings.push(
          "Probe calls " +
            probeOnly.slice(0, 6).join(", ") +
            ". No direct non-test caller found in scanned crate sources. Check exports and indirect calls.",
        );
    }
    return { warnings, review };
  };
}
