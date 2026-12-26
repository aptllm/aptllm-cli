import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const pkg = import.meta.dirname;
const cwd = mkdtempSync(join(tmpdir(), "aptllm-consumer-"));
const file = (name) => join(cwd, name);
const run = (cmd, args, extra = {}, dir = cwd) =>
  execFileSync(cmd, args, {
    cwd: dir,
    encoding: "utf8",
    stdio: "pipe",
    env: {
      ...process.env,
      NPM_CONFIG_USERCONFIG: "/dev/null",
      NPM_CONFIG_CACHE: file("cache"),
      ...extra,
    },
  });
try {
  const [pack] = JSON.parse(
    run(
      "npm",
      [
        "pack",
        "--offline",
        "--ignore-scripts",
        "--json",
        "--pack-destination",
        cwd,
      ],
      {},
      pkg,
    ),
  );
  assert.deepEqual(
    pack.files.map((item) => item.path).sort(),
    [
      "README.md",
      "LICENSE-MIT",
      "LICENSE-APACHE",
      "ZOD-LICENSE",
      "bin/aptllm.mjs",
      "bin/zod.mjs",
      "kit/aptllm-evaluate.mjs",
      "kit/run.mjs",
      "kit/aptllm-report.ts",
      "kit/aptllm-report.yml",
      "package.json",
    ].sort(),
  );
  run("npm", [
    "install",
    "--prefix",
    cwd,
    "--offline",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    file(pack.filename),
  ]);
  const cli = (...args) =>
    run(file("node_modules/.bin/aptllm"), args, {
      GITHUB_OUTPUT: file("unexpected"),
      GITHUB_TOKEN: "sentinel",
    });
  assert.equal(cli("--version").trim(), pack.version);
  writeFileSync(file("solution.txt"), "7");
  writeFileSync(
    file("evaluate.mjs"),
    `import {readFileSync} from "node:fs";
 if(process.env.GITHUB_OUTPUT || process.env.GITHUB_TOKEN) throw Error("Unexpected environment");
 console.log(JSON.stringify({score:Number(readFileSync("solution.txt"))}));`,
  );
  writeFileSync(file("bench.go"), "func BenchmarkParser(b *testing.B) {}");
  const first = JSON.parse(cli("scan"));
  assert.equal(first.opportunities[0].path, "bench.go");
  assert.deepEqual(first.challenges, []);
  assert.match(first.next, /aptllm try/);
  writeFileSync(file("test_search.py"), "def test_encode(): encode()");
  writeFileSync(file("encoder.py"), "def encode(): pass\ndef test_encode(): encode()");
  run("git", ["init", "-q"]);
  run("git", ["add", "encoder.py"]);
  writeFileSync(file(".gitignore"), "encoder.py\nignored.py\n");
  const count = JSON.parse(cli("scan")).files;
  writeFileSync(file("ignored.py"), "def encode(): pass\ndef test_encode(): encode()");
  assert.equal(JSON.parse(cli("scan")).files, count);
  assert.equal(JSON.parse(cli("scan", ".", "--include-ignored")).files, count + 1);
  const paths = JSON.parse(cli("scan")).opportunities.map((item) => item.path);
  assert(paths.includes("encoder.py") && !paths.includes("test_search.py"));
  writeFileSync(file("encoder.rs"), "fn main() {}");
  writeFileSync(file("rust-toolchain.toml"), '[toolchain]\nchannel="stable"');
  const rust = (pins) => {
    writeFileSync(file("aptllm.json"), JSON.stringify({
      title: "Encode", timeoutMs: 10000, metric: "Bytes", direction: "min", solution: "encoder.rs",
      inputs: ["evaluate.mjs", ...pins], evaluate: ["node", "evaluate.mjs"],
    }));
    const result = spawnSync(file("node_modules/.bin/aptllm"), ["check"], { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert(JSON.parse(result.stdout).benchmark);
    return result.stderr;
  };
  assert.match(rust([]), /rust-toolchain.toml/);
  assert.equal(rust(["rust-toolchain.toml"]), "");
  for (const name of ["aptllm.json", "test_search.py", "encoder.py", "encoder.rs", "rust-toolchain.toml"])
    rmSync(file(name));
  const setup = [
    "--challenge",
    "quality",
    "setup",
    "solution.txt",
    "evaluate.mjs",
    "max",
  ];
  const manifest = file("challenges/quality/aptllm.json");
  assert.match(cli(...setup, "--dry-run"), /Preview only/);
  assert(!existsSync(manifest));
  const attempt = [...setup];
  attempt[2] = "try";
  assert.throws(() => cli(...attempt.slice(0, -1)), /min\|max/);
  assert.throws(() => cli(...attempt, "--dry-run"));
  const trial = JSON.parse(cli(...attempt));
  assert.equal(trial.provisional, true);
  assert.equal(trial.score, 7);
  assert(!existsSync(manifest));
  assert(!existsSync(file(".github")));
  writeFileSync(file("invalid.mjs"), 'console.log("progress")');
  assert.throws(
    () => cli("try", "solution.txt", "invalid.mjs", "min"),
    /only JSON/,
  );
  assert(!existsSync(file("aptllm.json")));
  assert.throws(() => cli(...attempt, "solution.txt"), /once/);
  symlinkSync("solution.txt", file("linked.txt"));
  assert.throws(
    () => cli("try", "linked.txt", "evaluate.mjs", "min"),
    /symlink/i,
  );
  writeFileSync(file("fixed data.txt"), "3");
  writeFileSync(
    file("measure.mjs"),
    'import {readFileSync} from "node:fs"; console.log(JSON.stringify({score:Number(readFileSync("fixed data.txt"))}))',
  );
  const lower = JSON.parse(
    cli(
      "try",
      "solution.txt",
      "measure.mjs",
      "min",
      "fixed data.txt",
      "--metric",
      "Loss",
    ),
  );
  assert.equal(lower.score, 3);
  assert.equal(lower.metric, "Loss");
  assert.equal(lower.direction, "min");
  assert(!existsSync(file(".github")));
  cli(...setup);
  assert.match(cli(...setup), /Already configured/);
  assert.equal(JSON.parse(cli("list"))[0].name, "quality");
  const discovered = JSON.parse(cli("scan", ".")).challenges;
  assert.deepEqual(discovered, [
    {
      name: "quality",
      manifest: "challenges/quality/aptllm.json",
      check: "aptllm --challenge quality check",
      baseline: "aptllm --challenge quality baseline",
    },
  ]);
  // Discovery checks paths without parsing manifests or invoking an evaluator.
  writeFileSync(file("aptllm.json"), "incomplete");
  assert.deepEqual(
    JSON.parse(cli("scan")).challenges.map((c) => c.name),
    ["default", "quality"],
  );
  rmSync(file("aptllm.json"));
  symlinkSync("solution.txt", file("aptllm.json"));
  assert.throws(() => cli("scan"), /symlink/i);
  rmSync(file("aptllm.json"));
  const check = JSON.parse(cli("check"));
  const baseline = JSON.parse(cli("baseline"));
  assert.equal(baseline.score, 7);
  assert.equal(trial.benchmark, baseline.benchmark);
  assert.equal(baseline.benchmark, check.benchmark);
  assert(!existsSync(file("unexpected")));
  const output = file("output");
  const action = (name = "quality") =>
    run(process.execPath, [join(pkg, "action.mjs")], {
      INPUT_CHALLENGE: name,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: file("summary"),
      GITHUB_TOKEN: "sentinel",
    });
  assert.throws(() => action("../quality"));
  assert(!existsSync(output));
  action();
  const reported = readFileSync(output, "utf8");
  assert.equal(
    reported,
    `score=7\nbenchmark=${check.benchmark}\nresult={"score":7}\n`,
  );
  const failure = 'console.error("first cause\\n" + "🙂".repeat(500) + "\\nlast cause"); process.exit(1)';
  writeFileSync(file("evaluate.mjs"), failure);
  assert.throws(() => cli("baseline"), (err) => {
    assert.equal(err.stdout, "");
    assert.match(err.stderr, /first cause\n.*\n.*bytes omitted.*\n.*\nlast cause/);
    assert(!err.stderr.includes("�") && Buffer.byteLength(err.stderr) < 1100);
    return true;
  });
  assert.throws(() => action(), (err) => {
    assert(!err.stderr.includes("first cause") && !err.stderr.includes("last cause"));
    return true;
  });
  const spec = JSON.parse(readFileSync(manifest));
  spec.criteria = [
    { name: "hits", direction: "max", weight: 2, min: 1 },
    { name: "loss", direction: "min", weight: 1 },
  ];
  spec.seeds = [1, 2];
  writeFileSync(manifest, JSON.stringify(spec));
  const samples = [1, 2].map((seed) => ({
    seed,
    metrics: { hits: seed, loss: 1 },
  }));
  writeFileSync(
    file("evaluate.mjs"),
    "console.log(JSON.stringify(" + JSON.stringify({ samples }) + "))",
  );
  assert.equal(JSON.parse(cli("baseline")).score, 2);
  spec.criteria[0].min = 2;
  writeFileSync(manifest, JSON.stringify(spec));
  assert.throws(() => action(), /Outside limits/);
  assert.equal(readFileSync(output, "utf8"), reported);
  symlinkSync("solution.txt", file("link.txt"));
  spec.solution = "link.txt";
  writeFileSync(manifest, JSON.stringify(spec));
  assert.throws(() => cli("check"), /symlink/i);
  console.log("Offline install, setup, scoring and Action checks passed");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
