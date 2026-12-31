// Inspect only the committed files consumed by the numeric Bun adapter.
// Never import a strategy, evaluate a proposal, run a checkout filter or fetch.
import { spawnSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { posix, resolve } from "node:path";
import { parseArgs } from "node:util";

const strategy = "strategy.js";
const policy = "challenges/tuning/policy.json";
const limit = 262144;
const stale =
  "Use a project checkout root with the reviewed challenge and all required files matching their commit.";
const unverified =
  "Check the committed solver files. Use a regular, unchanged strategy.js and a valid challenges/tuning/policy.json, each up to 256 KiB.";

export const usage = [
  "aptllm [--challenge NAME] solvers",
  "aptllm --challenge NAME solvers --strategy DIR [--expect-solver DIGEST] [--expect-benchmark SHA256]",
  "Inspect committed numeric strategies without running them. Returns JSON.",
  "List solvers/NAME in this project or inspect one trusted local Git directory.",
].join("\n");

function options(args) {
  const { values } = parseArgs({
    args,
    options: {
      strategy: { type: "string", multiple: true },
      "expect-solver": { type: "string", multiple: true },
    },
  });
  const dirs = values.strategy;
  const pins = values["expect-solver"];
  if (
    (dirs && (dirs.length !== 1 || !dirs[0].trim())) ||
    (pins && (!dirs || pins.length !== 1 || !/^[0-9a-f]{64}$/.test(pins[0])))
  )
    throw Error(usage);
  return { dir: dirs?.[0], expected: pins?.[0] };
}

// All pathspecs are literal. Read Git's tree and compare blob identities against
// the same bytes we inspect, rather than asking a filter to normalize a file.
function checkout(cwd, deadline, error) {
  const git = (...args) => {
    const timeout = Math.ceil(deadline - performance.now());
    if (timeout <= 0) throw Error("Local inspection timed out. Inspect one solver with --strategy DIR.");
    const result = spawnSync(
      "git",
      ["--literal-pathspecs", "--no-replace-objects", "-c", "core.fsmonitor=false", ...args],
      {
        cwd,
        maxBuffer: 1048576,
        timeout,
        windowsHide: true,
        env: {
          ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
          // Use Git's portable null path. Node's Windows device path is not a Git config file.
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_ALLOW_PROTOCOL: "",
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
    );
    if (result.error || result.status !== 0 || !isUtf8(result.stdout)) {
      if (args[0] === "rev-parse")
        throw Error("Cannot read local Git history. Check that Git is installed and the checkout has a commit.");
      throw Error(error);
    }
    return result.stdout.toString();
  };
  const head = () => git("rev-parse", "--verify", "HEAD^{commit}").trim();
  const revision = head();
  if (!/^[0-9a-f]{40}$/.test(revision)) throw Error(error);
  const nested = git("rev-parse", "--show-prefix").replace(/\r?\n$/, "") !== "";
  const entries = (...paths) =>
    git("ls-tree", "-z", revision, "--", ...paths)
      .split("\0")
      .filter(Boolean);
  return {
    revision,
    nested,
    entries,
    checkHead() {
      if (head() !== revision) throw Error("Checkout changed during inspection. Review it again.");
    },
  };
}

function checkedFiles(tree, paths, read, error, reserved = []) {
  const all = paths.concat(reserved);
  const keys = all.map((path) => path.toLowerCase() + "/").sort();
  if (keys.some((key, i) => i && key.startsWith(keys[i - 1])) || all.join("").length > 24000)
    throw Error(error);
  const entries = new Map();
  for (const line of tree.entries(...all)) {
    const file = /^(100644|100755) blob ([a-f0-9]{40})\t(.+)$/.exec(line);
    if (!file) throw Error(error);
    entries.set(file[3], { id: file[2], executable: file[1] === "100755" });
  }
  // Held-out inputs need a regular tracked path. Do not read their contents.
  if (!all.every((path) => entries.has(path))) throw Error(error);
  return paths.map((path) => {
    const entry = entries.get(path);
    const { bytes, executable } = read(path);
    const blob = createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex");
    if (blob !== entry.id || (process.platform !== "win32" && executable !== entry.executable))
      throw Error(error);
    return bytes;
  });
}

function directories(tree) {
  const names = tree.entries("solvers/").flatMap((line) => {
    const match = /^040000 tree [a-f0-9]{40}\t(solvers\/[a-zA-Z0-9][\w.-]{0,63})$/.exec(line);
    return match ? [match[1]] : [];
  });
  if (names.length > 32)
    throw Error("More than 32 solver directories. Inspect one with --strategy DIR.");
  if (!names.length) return [];
  // Documentation and other files do not make a directory a solver.
  const manifests = new Set(
    tree
      .entries(...names.flatMap((name) => [name + "/" + strategy, name + "/" + policy]))
      .map((line) => line.slice(line.indexOf("\t") + 1)),
  );
  return names.filter(
    (name) => manifests.has(name + "/" + strategy) || manifests.has(name + "/" + policy),
  );
}

export function discover(args, task, read) {
  const { dir, expected } = options(args);
  const { brief, spec, raw, fixed } = task;
  if (spec.validate) throw Error(brief.prerequisites);
  if (!brief.solverDiscovery)
    throw Error(
      "Use the CLI for this challenge. Numeric strategies need an open, single-file grid and supported scoring rules.",
    );

  const deadline = performance.now() + 15000;
  const project = checkout(process.cwd(), deadline, stale);
  if (project.nested) throw Error(stale);
  try {
    let budget = 8388608;
    checkedFiles(
      project,
      [...fixed.keys(), ...(spec.proposalInputs ?? [])],
      (path) => {
        const file = fixed.get(path) ?? read(process.cwd(), path, budget);
        if (path !== brief.manifest) budget -= file.bytes.length;
        if (budget < 0) throw Error(stale);
        return file;
      },
      stale,
      raw.confirmation?.inputs ?? [],
    );
  } catch {
    throw Error(stale);
  }

  let selected = project;
  let root = dir ? resolve(dir) : process.cwd();
  if (dir) {
    try {
      if (!lstatSync(root).isDirectory()) throw Error(unverified);
      root = realpathSync(root);
    } catch {
      throw Error(unverified);
    }
    selected = checkout(root, deadline, unverified);
  }
  const paths = dir ? [""] : directories(project);
  const seen = new Set();
  const reserved = new Set(
    [...fixed.keys(), ...(raw.confirmation?.inputs ?? [])].map((path) => resolve(path).toLowerCase()),
  );
  const solvers = paths.map((directory) => {
    const files = [strategy, policy].map((file) => posix.join(directory, file));
    if (files.some((path) => reserved.has(resolve(root, path).toLowerCase())))
      throw Error("Keep solver files separate from the solution, scoring inputs and confirmation.");
    let digest;
    try {
      const [source, settings] = checkedFiles(
        selected,
        files,
        (path) => read(root, path, limit),
        unverified,
      );
      if (![source, settings].every(isUtf8) || source.includes(0) || !source.toString().trim())
        throw Error(unverified);
      // Match the version 1 adapter's digest, including its trimming and JSON encoding.
      const value = JSON.parse(settings.toString().trim(), (_, v) => {
        if (typeof v === "number" && !Number.isFinite(v)) throw Error(unverified);
        return v;
      });
      digest = createHash("sha256")
        .update(JSON.stringify([source.toString().trim(), value]))
        .digest("hex");
    } catch {
      throw Error((directory ? directory + " · " : "") + unverified);
    }
    if (expected && digest !== expected)
      throw Error("Solver changed. Review the committed strategy and policy again.");
    if (seen.has(digest))
      throw Error("Duplicate solver. Compare distinct methods or inspect one with --strategy DIR.");
    seen.add(digest);
    return {
      ...(directory && { directory }),
      revision: selected.revision,
      digest,
      layout: directory || selected.nested ? "subdirectory" : "checkout-root",
    };
  });
  if (selected !== project) selected.checkHead();
  project.checkHead();
  return {
    inspection: "static",
    challenge: brief.challenge,
    benchmark: brief.benchmark,
    revision: project.revision,
    dimensions: raw.bounds.length,
    reference: spec.propose ? "project-proposer" : "choose-another-solver",
    confirmation: brief.confirmation ? "declared" : "undeclared",
    solvers,
    next: solvers.length
      ? "Review the code, policy, grid and worker support. Older workers require a checkout root and explicit bounds. Use independent histories and equal budgets. This check cannot confirm behavior or performance."
      : "Inspect a separate committed solver with --strategy DIR. No solver was run.",
  };
}
