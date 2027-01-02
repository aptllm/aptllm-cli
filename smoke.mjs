import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workflowContent } from "./bin/workflow.mjs";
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
      "bin/supervise.mjs",
      "bin/measurements.mjs",
      "bin/solvers.mjs",
      "bin/review.mjs",
      "bin/change-review.mjs",
      "bin/workflow.mjs",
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
  // Verify what a consumer actually receives, including every install command.
  const installed = file("node_modules/@aptllm/cli");
  const { version } = JSON.parse(readFileSync(join(installed, "package.json"), "utf8"));
  const guide = readFileSync(join(installed, "README.md"), "utf8");
  assert.equal(pack.filename, `aptllm-cli-${version}.tgz`);
  assert.deepEqual(
    guide.match(/https:\/\/github\.com\/aptllm\/aptllm-cli\/releases\/download\/v[\w.+-]+/g),
    [`https://github.com/aptllm/aptllm-cli/releases/download/v${version}`],
    "Packed README release URL must match the installed version",
  );
  assert.deepEqual(
    guide.match(/aptllm-cli-[\w.+-]+\.tgz/g),
    [pack.filename, pack.filename],
    "Packed README download and install must both use the current tarball",
  );
  // A later version check can hide a failed installation if an older CLI is on PATH.
  const install = guide.split("## Install\n")[1].split("```sh\n")[1].split("\n```")[0];
  assert.deepEqual(
    install.split(/\s*&&\s*/).map((step) => step.trim()),
    [
      `release=https://github.com/aptllm/aptllm-cli/releases/download/v${version}`,
      `curl -fsSLO "$release/${pack.filename}"`,
      'curl -fsSLO "$release/SHA256SUMS"',
      "shasum -a 256 -c SHA256SUMS",
      `npm install -g --ignore-scripts ./${pack.filename}`,
      "aptllm --version",
    ],
    "The documented install must stop on a failed download, checksum or installation",
  );
  const cli = (...args) =>
    run(file("node_modules/.bin/aptllm"), args, {
      GITHUB_OUTPUT: file("unexpected"),
      GITHUB_TOKEN: "sentinel",
    });
  assert.equal(cli("--version").trim(), pack.version);
  assert.match(cli("solvers","--help"), /--strategy DIR/);
  const reviewHelp = cli("review","--help");
  assert.match(reviewHelp, /--expect-plan/);
  assert.match(reviewHelp, /--expect-confirmation/);
  assert.match(reviewHelp, /--bundle .*review\.json --dry-run/);
  for (const command of ["setup","try"]) {
    const help = cli(command,"--help");
    for (const flag of ["--holdout","--confirm-flag","--confirm-guard"])
      assert(help.includes(flag));
  }
  assert.match(reviewHelp, /--reproduce PLAN\.DEVELOPMENT\.RESULT/);
  // An unrelated project without Git metadata, supported source extensions,
  // a package manager, or GitHub integration.
  {
    const workspace = file("scan-budget");
    for (const dir of ["tests","src/a","src/b","src/core"]) mkdirSync(join(workspace,dir),{recursive:true});
    const scan = () => JSON.parse(run(file("node_modules/.bin/aptllm"),["scan","."],{},workspace));
    const source = "fn parse() {} #[test] fn roundtrip() { parse(); }";
    for (const dir of ["a","b"]) writeFileSync(join(workspace,"src",dir,"tests.rs"),source);
    assert.deepEqual(scan().opportunities,[]);
    for (let i=0;i<260;i++) writeFileSync(join(workspace,"tests",i+".rs"),source);
    for (let i=0;i<5;i++) writeFileSync(join(workspace,"src/core",i+".rs"),source);
    const result = scan();
    assert.equal(result.opportunitiesLimited,true);
    assert.equal(result.opportunities.length,5);
    assert(result.opportunities.every(item=>item.path.startsWith("src/core/")));
  }
  {
    const dir = file("cargo-preview");
    mkdirSync(join(dir,"tools/benches"),{recursive:true});
    const put = (path,text) => writeFileSync(join(dir,path),text);
    put("Cargo.toml",'[package]\nname="measure"\nedition="2024"\n[workspace]\nmembers = [\n"a", "b", "c"\n]\nexclude = ["tools"]');
    put("solution.rs","pub fn solve() {}");
    put("tools/benches/measure.rs","fn main() {}");
    const invoke = (...args) => spawnSync(file("node_modules/.bin/aptllm"),args,{cwd:dir,encoding:"utf8"});
    const preview = invoke("setup","./solution.rs","./tools/benches/measure.rs","min","--manifest-only","--dry-run");
    assert.equal(preview.status,0,preview.stderr);
    assert.match(preview.stdout,/--edition=2024/);
    assert.equal(JSON.parse(invoke("scan",".").stdout).benchmarks[0].excludedFromCargoWorkspace,true);
    const partial = invoke("setup","solution.rs","min","Cargo.toml","--command",'["cargo","bench"]',"--manifest-only","--dry-run");
    assert.equal(partial.status,0,partial.stderr);
    assert.match(partial.stderr,/workspace member manifests in inputs: a, b, c/);
    put("score.mjs",'console.log(JSON.stringify({score:1}));');
    const args = ["solution.rs","min","--command",'["node","score.mjs"]'];
    assert.match(invoke("setup",...args,"--manifest-only","--dry-run").stderr,/score.mjs is absent from inputs/);
    put("score.mjs",'import {readFileSync} from "node:fs"; readFileSync("missing.txt");');
    const failure = invoke("try","solution.rs","score.mjs","min");
    assert.notEqual(failure.status,0);
    assert.match(failure.stderr,/Check inputs/);
  }
  const project = file("model lab");
  mkdirSync(join(project,"packages","routing","fixtures"),{recursive:true});
  const local = (...args) => run(file("node_modules/.bin/aptllm"),args,{},project);
  for (const flag of ["--help", "-h"]) {
    assert.match(local("check",flag),/check --all .*--report-only .*--require-workflow/);
    assert.match(local("baseline",flag),/baseline --only .*\naptllm baseline --group .*\naptllm baseline --all/);
    assert.match(local("list",flag),/^aptllm list\n/);
  }
  assert.match(local("try","--challenge","x","--help"), /min\|max/);
  assert.throws(()=>local("try","solve.py","eval.py"),/Expected a scoring direction/);
  assert.throws(()=>local("try","solve.py","eval.py","min","--command","[]"),/either a positional evaluator or --command/);
  const schema = JSON.parse(local("schema"));
  assert(schema.required.includes("evaluate"));
  assert.equal(schema.properties.inputs.anyOf[0].maxItems,64);
  assert.equal(schema.properties.inputs.anyOf[0].uniqueItems,true);
  assert.equal(schema.properties.inputs.anyOf[1].properties.extra.uniqueItems,true);
  assert.equal(schema.properties.evaluate.anyOf[0].type,"array");
  const src = "packages/routing/planner.dsl";
  const data = "packages/routing/fixtures";
  writeFileSync(join(project,src),"4");
  writeFileSync(join(project,data,"peak.csv"),"10");
  writeFileSync(join(project,data,"off peak.csv"),"5");
  const program = "const fs=require('node:fs'); process.chdir('packages/routing'); " +
    "const n=Number(fs.readFileSync('planner.dsl')); " +
    "console.log(JSON.stringify({score:n+Number(fs.readFileSync('fixtures/'+process.argv[1]))}))";
  const command = JSON.stringify(["node","-e",program,"off peak.csv"]);
  const contract = [src,"min",data+"/off peak.csv","--command",command];
  const trialScore = JSON.parse(local("try",...contract));
  assert.equal(trialScore.score,9);
  local("setup",...contract,"--manifest-only");
  assert.equal(JSON.parse(local("baseline")).benchmark,trialScore.benchmark);
  assert(!existsSync(join(project,".github")));
  assert(!existsSync(join(project,".git")));
  assert.throws(()=>local("try",src,"min","--command","node eval"),/JSON array/);
  run("git",["init","-q"],{},project);
  run("git",["add","packages"],{},project);
  writeFileSync(join(project,data,"untracked.csv"),"9");
  const named = ["--challenge","cost","setup",src,"min","--command",command,
    "--include","packages/routing","--include",data,"--manifest-only"];
  const previewCost = local(...named,"--dry-run");
  assert.match(previewCost,/Fixed inputs: 2\/64, 3 bytes/);
  assert(!previewCost.includes("untracked.csv"));
  assert(!existsSync(join(project,"challenges")));
  local(...named);
  const fixed = JSON.parse(readFileSync(join(project,"challenges/cost/aptllm.json")));
  assert.deepEqual(fixed.inputs,[data+"/off peak.csv",data+"/peak.csv"]);
  assert.deepEqual(fixed.evaluate,JSON.parse(command));
  assert.deepEqual(JSON.parse(local("check","--all")).map(x=>x.challenge),["default","cost"]);
  assert.deepEqual(JSON.parse(local("check","--only","cost")).map(x=>x.challenge),["cost"]);
  assert.deepEqual(JSON.parse(local("baseline","--only","cost,default")).map(x=>x.score),[9,9]);
  assert.throws(()=>local("check","--only","cost,missing"));
  assert.throws(()=>local("baseline","--only","cost,cost"));
  assert.deepEqual(JSON.parse(local("baseline","--all")).map(x=>x.score),[9,9]);
  const guidance = join(project,"aptllm.project.json");
  const beforeHints = local("check","--all");
  writeFileSync(join(project,"CONTRIBUTING.md"),"## Install");
  const hints = {
    starter:"cost", groups:{quick:["cost"],full:["default","cost"]},
    challenges:{
      cost:{guide:"CONTRIBUTING.md#install", prerequisites:"Node 24", dataSetup:"No download", cost:"Seconds"},
      default:{guide:"CONTRIBUTING.md", dataSetup:"Review dependencies"},
    },
  };
  writeFileSync(guidance,JSON.stringify(hints));
  const scan = JSON.parse(local("scan","."));
  assert.equal(scan.starter.name,"cost");
  assert.deepEqual(scan.starter.editable,[src]);
  assert.deepEqual(scan.starter.command,JSON.parse(command));
  assert.match(scan.starter.compare,/--challenge cost compare/);
  assert.deepEqual(scan.groups,hints.groups);
  assert.match(local("guide"),/CONTRIBUTING.md#install/);
  assert.match(local("--challenge","default","guide"),/Review dependencies/);
  assert.equal(local("check","--all"),beforeHints);
  assert.deepEqual(JSON.parse(local("check","--group","quick")).map(x=>x.challenge),["cost"]);
  assert.deepEqual(JSON.parse(local("baseline","--group","full")).map(x=>x.score),[9,9]);
  assert.throws(()=>local("baseline","--group","unknown"),/Unknown group/);
  for (const bad of [{starter:"missing"},{groups:{quick:["cost","cost"]}},
      {challenges:{cost:{guide:"../outside.md"}}},{starter:"cost",command:"node"}]) {
    writeFileSync(guidance,JSON.stringify(bad));
    assert.throws(()=>local("check","--group","quick"),/aptllm.project.json/);
    assert.equal(local("check","--all"),beforeHints);
    assert.equal(JSON.parse(local("scan")).starter,undefined);
  }
  rmSync(guidance);
  symlinkSync("CONTRIBUTING.md",guidance);
  assert.throws(()=>local("check","--group","quick"),/aptllm.project.json/);
  rmSync(guidance);
  assert.throws(()=>local(...named,"--include","../outside"),/repository-relative/);
  assert.throws(()=>local(...named,"--include","missing"),/No tracked files/);
  assert.throws(()=>local("--challenge","cost","baseline","--all"));
  symlinkSync("peak.csv",join(project,data,"alias.csv"));
  run("git",["add",data+"/alias.csv"],{},project);
  assert.throws(()=>local(...named,"--dry-run"),/Symlinks/);
  // Compare a complete editable set in a nested package, using an offline
  // dataset larger than the ordinary fixed-input limit.
  {
    const cacheDir = file("objects");
    mkdirSync(cacheDir);
    const corpus = Buffer.alloc(1048577, 7);
    const sha = createHash("sha256").update(corpus).digest("hex");
    const dataset = { path: data + "/large.bin", bytes: corpus.length, sha256: sha };
    const evaluate = {
      command: ["node", "-e", `
        const fs = require("node:fs");
        if (process.env.APTLLM_DATA_DIR || process.env.GITHUB_TOKEN) throw Error("Inherited host state");
        const score = Number(fs.readFileSync("planner.dsl")) + Number(fs.readFileSync("second")) +
          Number(process.env.BONUS) + fs.readFileSync("fixtures/large.bin")[0];
        fs.writeFileSync("fixtures/large.bin","isolated");
        console.log(JSON.stringify({ score }));
      `],
      cwd: "packages/routing", env: { BONUS: "2" },
      editable: ["packages/routing/second"], datasets: [dataset],
    };
    const configure = profile => writeFileSync(join(project,"aptllm.json"),JSON.stringify({...fixed,evaluate:profile}));
    configure(evaluate);
    writeFileSync(join(project,evaluate.editable[0]),"3");
    const profiled = (...args) => run(file("node_modules/.bin/aptllm"),args,
      { APTLLM_DATA_DIR: cacheDir, GITHUB_TOKEN: "secret" }, project);
    const single = (...args) => profiled("--challenge","default",...args);
    assert.throws(()=>single("check"),/APTLLM_DATA_DIR/);
    writeFileSync(join(cacheDir,sha),corpus);
    const pin = JSON.parse(single("check")).benchmark;
    assert.equal(JSON.parse(single("baseline")).score,16);
    run(process.execPath,[join(pkg,"action.mjs")],
      { APTLLM_DATA_DIR: cacheDir, GITHUB_OUTPUT: file("profile-result"), INPUT_CHALLENGE: "default" }, project);
    assert(readFileSync(file("profile-result"), "utf8").includes("score=16\nbenchmark=" + pin + "\n"));
    assert.deepEqual(readFileSync(join(cacheDir,sha)),corpus);
    const preview = profiled("setup","--all","--dry-run");
    assert.match(preview,/Prepare pinned datasets/);
    assert.match(preview,/aptllm-cli@702e478ecb94dbe5c007c91efce08ef37ce7edd9/);
    run("git",["add","aptllm.json",evaluate.editable[0]],{},project);
    run("git",["-c","user.name=Fixture","-c","user.email=test@example.org",
      "-c","commit.gpgsign=false","commit","-qm","Base"],{},project);
    writeFileSync(join(project,src),"9");
    writeFileSync(join(project,evaluate.editable[0]),"6");
    const result = JSON.parse(single("compare","--base","HEAD","--repeat","2"));
    assert.equal(result.benchmark,pin);
    assert.deepEqual(result.pairs.map(p=>[p.base.score,p.working.score]),[[16,24],[16,24]]);
    assert.notEqual(result.baseSha256,result.workingSha256);
    configure({...evaluate,env:{BONUS:"3"}});
    assert.notEqual(JSON.parse(single("check")).benchmark,pin);
    configure(evaluate);
    corpus[0]++;
    writeFileSync(join(cacheDir,sha),corpus);
    for (const args of [["check"],["baseline"],["compare","--base","HEAD"]])
      assert.throws(()=>single(...args),/SHA-256 mismatch/);
    const updated = createHash("sha256").update(corpus).digest("hex");
    writeFileSync(join(cacheDir,updated),corpus);
    configure({...evaluate,datasets:[{...dataset,sha256:updated}]});
    assert.notEqual(JSON.parse(single("check")).benchmark,pin);
    for (const key of ["BASH_ENV","PYTHONPATH","CARGO_BUILD_RUSTC_WRAPPER","HTTP_PROXY","GIT_SSH_COMMAND","JAVA_TOOL_OPTIONS","TMP","RUSTC_WRAPPER"]) {
      configure({...evaluate,env:{[key]:"bad"}});
      assert.throws(()=>single("check"));
    }
    for (const invalid of [{cwd:".GiT"},{datasets:[{...dataset,path:".GIT/config"}]},{cwd:"../escape"},{editable:[src]},{env:{PATH:"."}},
        {datasets:[{...dataset,path:src}]},{datasets:[{...dataset,path:"../cache"}]},
        {editable:[data+"/alias.csv"]},{unknown:true}]) {
      configure({...evaluate,...invalid});
      assert.throws(()=>single("check"));
    }
  }
  rmSync(project, {recursive:true});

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
  const minimal = [...setup, "--manifest-only"];
  const preview = cli(...minimal, "--dry-run");
  assert.deepEqual(preview.split("\n").filter(l => /^(Create|Append)/.test(l)),
    ["Create challenges/quality/aptllm.json"]);
  assert(!existsSync(manifest));
  cli(...minimal);
  writeFileSync(file("AGENTS.md"), "Existing instructions");
  const localHelp = cli("guide");
  const { previews } = JSON.parse(cli("--challenge","quality","guide","--json"));
  assert.deepEqual(Object.keys(previews),["compare"]);
  assert.equal(previews.compare.budget.maxMeasurements,6);
  assert.deepEqual(previews.compare.argv,[
    "aptllm","--challenge","quality","--expect-benchmark",trial.benchmark,
    "compare","--base","HEAD","--repeat","3","--progress","--dry-run",
  ]);
  assert.match(localHelp, /challenges\/quality\/aptllm.json/);
  assert.match(localHelp, /Edit only `solution\.txt`/);
  assert.match(localHelp, /aptllm --challenge quality baseline/);
  assert.match(localHelp, /aptllm --challenge quality compare --base HEAD --repeat 3 --progress --dry-run/);
  assert.match(localHelp, /Reject gains that break correctness/);
  assert.equal(readFileSync(file("AGENTS.md"), "utf8"), "Existing instructions");
  assert(!existsSync(file(".github")));
  assert.equal(JSON.parse(cli("baseline")).score, 7);
  assert.equal(JSON.parse(cli("check")).benchmark, trial.benchmark);
  cli(...setup);
  assert.match(cli(...setup), /Already configured/);
  const guideFile = file(".github/aptllm/quality.md");
  const generatedGuide = readFileSync(guideFile, "utf8");
  assert(generatedGuide.includes(localHelp.trim()));
  const oldGuide = generatedGuide.replace(/\nReview `challenges\/quality\/aptllm\.json`\.[\s\S]*?\n\nStart with a failing test/, "\nStart with a failing test");
  assert.notEqual(oldGuide, generatedGuide);
  writeFileSync(guideFile, oldGuide);
  assert.match(cli(...setup), /Already configured/);
  assert.equal(readFileSync(guideFile, "utf8"), oldGuide);
  writeFileSync(guideFile, generatedGuide);
  cli(...setup, "--mcp-origin", "https://app.example.org");
  assert.match(cli(...setup), /Already configured/);
  assert.equal(JSON.parse(cli("list"))[0].name, "quality");
  const singleWorkflow = readFileSync(file(".github/workflows/aptllm-report.yml"), "utf8");
  const [singleEvaluate, singleReport] = singleWorkflow.split("\n  report:");
  assert(!singleEvaluate.includes("id-token: write"));
  assert(!singleWorkflow.includes(".github/aptllm-report.ts") && !singleWorkflow.includes("  push:"));
  assert.match(singleReport, /repository: aptllm\/aptllm-cli/);
  assert.match(singleReport, /APTLLM_BENCHMARK:/);
  assert(!existsSync(file(".github/aptllm-evaluate.mjs")));
  assert.match(cli("setup","--all"), /Already configured/);
  cli("check","--require-workflow","--all");
  // Exercise the installed executable on a simple private, manual workflow.
  const singlePath = file(".github/workflows/aptllm-report.yml");
  const mismatched = singleWorkflow.replace(
    /          ref: [a-f0-9]{40}/,
    "          ref: ca9716804ee95aee530bd07b0fd48a69beecb89f",
  );
  assert.notEqual(mismatched, singleWorkflow);
  writeFileSync(singlePath, mismatched);
  assert.throws(() => cli("check", "--all", "--require-workflow"), /reporter pin/);
  writeFileSync(singlePath, singleWorkflow);
  cli("check", "--all", "--require-workflow");
  assert.deepEqual(JSON.parse(cli("check","--challenge=quality")), JSON.parse(cli("check")));
  assert.throws(() => cli("--challenge","quality","check","--challenge","quality"),/once/);
  const discovered = JSON.parse(cli("scan", ".")).challenges;
  assert.deepEqual(discovered, [
    {
      name: "quality",
      status: "open",
      manifest: "challenges/quality/aptllm.json",
      check: "aptllm --challenge quality check",
      baseline: "aptllm --challenge quality baseline",
    },
  ]);
  // Discovery tolerates malformed manifests and never runs repository code.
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
  // The benchmark is untracked and a separate edit is staged.
  const git = (...args) => run("git", args);
  git("-c", "user.name=CLI test", "-c", "user.email=test@example.org",
    "-c", "commit.gpgsign=false", "commit", "-qm", "No solution yet");
  writeFileSync(file("solution.txt"), "5");
  git("add", "solution.txt");
  git("-c", "user.name=CLI test", "-c", "user.email=test@example.org",
    "-c", "commit.gpgsign=false", "commit", "-qm", "Base solution");
  {
    const localDir = file(".strategy/private");
    mkdirSync(localDir,{recursive:true});
    writeFileSync(join(localDir,"aptllm.json"),readFileSync(manifest));
    const flags = ["--challenges-dir",".strategy","--challenge","private"];
    const localPin = JSON.parse(cli(...flags,"check")).benchmark;
    assert.equal(JSON.parse(cli(...flags,"baseline")).score,5);
    assert.equal(JSON.parse(cli(...flags,"compare","--base","HEAD","--dry-run")).benchmark,localPin);
    assert(!existsSync(file("challenges/private")));
    for (const command of ["setup","action","scan"]) assert.throws(()=>cli(...flags,command));
    for (const path of ["..","/tmp",".git"]) assert.throws(()=>cli("--challenges-dir",path,...flags.slice(2),"check"),/relative file paths/);
    symlinkSync(".strategy",file("private-link"));
    assert.throws(()=>cli("--challenges-dir","private-link",...flags.slice(2),"check"),/Symlinks/);
    rmSync(file("private-link"));
  }
  const unchanged = JSON.parse(cli("compare","--base","HEAD","--dry-run"));
  assert.equal(unchanged.identical, true);
  assert(!("pairs" in unchanged));
  writeFileSync(file("solution.txt"), "7");
  git("add", "bench.go");
  const before = () => [git("show-ref", "--head"), git("remote", "-v"),
    readFileSync(file(".git/index")), readFileSync(file("solution.txt")), readFileSync(manifest)];
  const state = before();
  const previewPair = JSON.parse(cli("compare","--base","HEAD","--dry-run"));
  assert.equal(previewPair.identical, false);
  const pair = JSON.parse(cli("compare", "--base", "HEAD", "--repeat", "2"));
  for (const key of ["benchmark","base","baseSha256","workingSha256","changedInputs"])
    assert.deepEqual(previewPair[key], pair[key]);
  const progress = spawnSync(file("node_modules/.bin/aptllm"),
    ["compare","--base","HEAD","--repeat","2","--progress"], {cwd,encoding:"utf8"});
  assert.equal(progress.status, 0);
  assert.deepEqual(JSON.parse(progress.stdout), pair);
  assert.deepEqual(progress.stderr.split("\n").filter(l => l.startsWith("Pair")).map(l => l.replace(/ [0-9]+ms$/, "")),
    ["Pair 1/2 base start", "Pair 1/2 base finish", "Pair 1/2 working start", "Pair 1/2 working finish",
     "Pair 2/2 working start", "Pair 2/2 working finish", "Pair 2/2 base start", "Pair 2/2 base finish"]);
  assert.equal(pair.benchmark, check.benchmark);
  assert.equal(pair.base, git("rev-parse", "HEAD").trim());
  assert.notEqual(pair.baseSha256, pair.workingSha256);
  assert.equal(pair.counts.improved, 2);
  assert.deepEqual(pair.summary.delta, {min:2,max:2,median:2,mean:2});
  assert.equal(pair.summary.valid,2);
  assert.equal(pair.summary.excluded,0);
  const review = cli("compare","--base","HEAD","--repeat","2","--markdown");
  assert.match(review,/Median paired difference .2. across 2 valid pairs/);
  assert.match(review,/Benchmark inputs differ/);
  assert(review.includes(pair.benchmark) && review.includes(pair.workingSha256));
  assert(!review.includes("evaluate.mjs"));
  assert.throws(()=>cli("compare","--base","HEAD","--markdown","--dry-run"),/requires a measured comparison/);
  const isolated = run(file("node_modules/.bin/aptllm"),["compare","--base","HEAD","--dry-run"],
    {GIT_DIR:file("no-such-repo"),GIT_WORK_TREE:"/invalid",GIT_CONFIG_COUNT:"1"});
  assert.deepEqual(JSON.parse(isolated),previewPair);
  assert.deepEqual(pair.changedInputs, ["challenges/quality/aptllm.json", "evaluate.mjs"]);
  for (const row of pair.pairs)
    assert.deepEqual(row, {base: {score: 5}, working: {score: 7}, delta: 2, verdict: "improved"});
  {
    const args = ["compare", "--base", "HEAD", "--base-evaluator"];
    const override = "evaluate.mjs=old.mjs";
    writeFileSync(file("old.mjs"), 'console.log(JSON.stringify({score:9}))');
    const preview = JSON.parse(cli(...args, override, "--dry-run"));
    assert.equal(preview.evaluatorMode, "paired-independent");
    assert.equal(preview.workingBenchmark, pair.benchmark);
    assert.notEqual(preview.baseBenchmark, pair.benchmark);
    assert.equal(preview.baseEvaluator.sha256, createHash("sha256").update(readFileSync(file("old.mjs"))).digest("hex"));
    assert.throws(()=>cli(...args, override, "--markdown"),/same evaluator/);
    const separate = JSON.parse(cli(...args, override, "--repeat", "2"));
    assert.equal(separate.baseBenchmark, preview.baseBenchmark);
    assert.equal(separate.workingBenchmark, preview.workingBenchmark);
    assert(!("benchmark" in separate || "counts" in separate));
    assert.deepEqual(separate.pairs, Array(2).fill({base:{score:9},working:{score:7}}));
    assert.throws(() => cli(...args, override, "--cases"), /same evaluator/);
    assert.throws(() => cli(...args, override, "--base-evaluator", override), /once/);
    assert.throws(() => cli(...args, "solution.txt=old.mjs"), /declared fixed input/);
    assert.throws(() => cli(...args, "evaluate.mjs=evaluate.mjs"), /Identical evaluator/);
    for (const path of ["../old.mjs", ".GiT/config", "/tmp/file"])
      assert.throws(() => cli(...args, "evaluate.mjs=" + path), /relative file paths/);
    symlinkSync("old.mjs",file("alias.mjs"));
    assert.throws(() => cli(...args, "evaluate.mjs=alias.mjs"), /Symlinks/);
    rmSync(file("alias.mjs"));
    writeFileSync(file("old.mjs"), "process.exit(1)");
    assert.notEqual(JSON.parse(cli(...args, override, "--dry-run")).baseBenchmark, preview.baseBenchmark);
    assert.throws(() => cli(...args, override), /Pair 1 base failed/);
    writeFileSync(file("old.mjs"), Buffer.alloc(1048577));
    assert.throws(() => cli(...args, override), /exceeds 1 MiB/);
    rmSync(file("old.mjs"));
  }
  assert.throws(() => cli("compare", "--base", "HEAD~1"), /Missing regular solution/);
  assert.throws(() => cli("compare", "--base", "HEAD", "--repeat", "0"), /repeat/);
  assert.throws(() => cli("compare", "--base", "unknown"), /Cannot resolve/);
  assert.deepEqual(before(), state);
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
  {
    const originalManifest = readFileSync(manifest);
    const originalEvaluator = readFileSync(file("evaluate.mjs"));
    const program = `
      import {readFileSync} from "node:fs";
      const working = Number(readFileSync("solution.txt")) === 7;
      const cases = working ? {privateB:1, privateA:0} : {privateA:1,privateB:0};
      console.log(JSON.stringify({score:0.5, cases}));
    `;
    writeFileSync(file("evaluate.mjs"), program);
    const compareCases = ["compare","--base","HEAD","--cases"];
    const plain = JSON.parse(cli("compare","--base","HEAD"));
    assert(!("cases" in plain.pairs[0]));
    const checked = spawnSync(file("node_modules/.bin/aptllm"),
      [...compareCases,"--repeat","2","--progress"], {cwd,encoding:"utf8"});
    assert.equal(checked.status,0,checked.stderr);
    assert(!/privateA|privateB/.test(checked.stdout+checked.stderr));
    const details = JSON.parse(checked.stdout);
    assert.equal(details.benchmark,plain.benchmark);
    assert.equal(details.counts.tied,2);
    for (const pair of details.pairs)
      assert.deepEqual(pair.cases,{improved:1,regressed:1,unchanged:0});
    writeFileSync(file("evaluate.mjs"),program.replace("privateA:0","privateA:1"));
    const baseSpec = JSON.parse(originalManifest);
    for (const direction of ["max","min"]) {
      writeFileSync(manifest,JSON.stringify({...baseSpec,direction,evaluate:{command:baseSpec.evaluate}}));
      const result = JSON.parse(cli(...compareCases));
      assert.deepEqual(result.pairs[0].cases,{improved:+(direction==="max"),regressed:+(direction==="min"),unchanged:1});
    }
    writeFileSync(manifest,originalManifest);
    writeFileSync(file("evaluate.mjs"),program.replace("privateB:1","privateX:1"));
    assert.throws(()=>cli(...compareCases),/1 missing, 1 extra/);
    for (const invalid of ['{"privateA":1,"private\\u0041":2}','{"privateA":null}',"[]","{}"]) {
      writeFileSync(file("evaluate.mjs"),"console.log("+JSON.stringify('{"score":1,"cases":'+invalid+'}')+")");
      assert.throws(()=>cli(...compareCases),err=>/case/i.test(err.stderr)&&!err.stderr.includes("privateA"));
    }
    writeFileSync(file("evaluate.mjs"),originalEvaluator);
  }
  {
    const original = readFileSync(manifest);
    const flat = JSON.parse(original);
    const shared = "challenges/fixed.json";
    const writeList = items => writeFileSync(file(shared),JSON.stringify(items));
    const declare = extra => writeFileSync(manifest,JSON.stringify({...flat, inputs:{shared,extra}}));
    writeList(flat.inputs);
    declare([]);
    const resolved = JSON.parse(cli("check"));
    assert.equal(resolved.benchmark,check.benchmark);
    assert.deepEqual(resolved.inputs,flat.inputs);
    assert.equal(JSON.parse(cli("baseline")).score,7);
    assert.deepEqual(JSON.parse(cli("compare","--base","HEAD","--dry-run")).inputs,flat.inputs);
    assert.equal(JSON.parse(cli("compare","--base","HEAD")).benchmark,check.benchmark);
    const resultPath = file("shared-output");
    run(process.execPath,[join(pkg,"action.mjs")], {INPUT_CHALLENGE:"quality", GITHUB_OUTPUT:resultPath});
    assert.equal(readFileSync(resultPath,"utf8"),reported);
    const preview = cli("setup","--all","--dry-run");
    assert.match(preview,/aptllm-cli@702e478ecb94dbe5c007c91efce08ef37ce7edd9/);
    assert.match(preview,/ref: 702e478ecb94dbe5c007c91efce08ef37ce7edd9/);
    assert.deepEqual(JSON.parse(readFileSync(manifest)).inputs,{shared,extra:[]});
    declare(["bench.go"]);
    assert.deepEqual(JSON.parse(cli("check")).inputs,["bench.go",...flat.inputs]);
    assert.notEqual(JSON.parse(cli("check")).benchmark,check.benchmark);
    declare([]);
    for (const invalid of [[shared],{shared},["solution.txt"],["../escape"],[],
        [...flat.inputs,...flat.inputs],Array(65).fill("evaluate.mjs")]) {
      writeList(invalid);
      assert.throws(()=>cli("check"));
    }
    rmSync(file(shared));
    symlinkSync("quality/aptllm.json",file(shared));
    assert.throws(()=>cli("check"),/Symlinks/);
    rmSync(file(shared));
    writeFileSync(manifest,original);
  }
  {
    const oldSpec = readFileSync(manifest);
    const oldEval = readFileSync(file("evaluate.mjs"));
    const command = ["node","evaluate.mjs"];
    const result = {pointer:"/scores/a~1b~0/0",scale:100,unit:"percent"};
    const configure = definition => writeFileSync(manifest,JSON.stringify({
      ...JSON.parse(oldSpec),evaluate:{command,result:definition},
    }));
    writeFileSync(file("evaluate.mjs"),`
      import {readFileSync} from "node:fs";
      const x = Number(readFileSync("solution.txt")) / 10;
      console.log(JSON.stringify({scores:{"a/b~":[x]}, sensitive:"omit-me"}));
    `);
    configure(result);
    const paired = JSON.parse(cli("compare","--base","HEAD"));
    assert.equal(paired.pairs[0].base.score,50);
    assert.equal(paired.pairs[0].working.score,70);
    assert.equal(paired.pairs[0].delta,20);
    const nativeWorkflow = cli("setup","--all","--dry-run");
    assert.match(nativeWorkflow,/aptllm-cli@702e478ecb94dbe5c007c91efce08ef37ce7edd9/);
    assert.match(nativeWorkflow,/ref: 702e478ecb94dbe5c007c91efce08ef37ce7edd9/);
    const nativeOutput = file("native-output");
    run(process.execPath,[join(pkg,"action.mjs")], {INPUT_CHALLENGE:"quality",GITHUB_OUTPUT:nativeOutput});
    assert.equal(readFileSync(nativeOutput,"utf8"),
      "score=70\nbenchmark="+paired.benchmark+'\nresult={"score":70}\n');
    for (const patch of [{scale:1},{unit:"fraction"},{pointer:"/scores"}]) {
      configure({...result,...patch});
      assert.notEqual(JSON.parse(cli("check")).benchmark,paired.benchmark);
    }
    for (const patch of [{scale:0},{pointer:"invalid"},{pointer:"/bad~2"}]) {
      configure({...result,...patch});
      assert.throws(()=>cli("check"));
    }
    configure(result);
    writeFileSync(file("evaluate.mjs"),"process.exit(9)");
    const args = ["inspect-results","base.json","edit.json","--pointer","/scores/x","--direction","max","--unit","percent","--scale","100"];
    writeFileSync(file("base.json"),'{"scores":{"x":0.5}}');
    writeFileSync(file("edit.json"),'{"scores":{"x":0.75},"sensitive":"omit-me"}');
    const report = JSON.parse(cli(...args));
    assert.equal(report.delta,25);
    assert.equal(report.verification,"unverified");
    assert.equal(report.publicationEligible,false);
    assert.equal(report.inputs,"unknown");
    assert(!JSON.stringify(report).includes("omit-me"));
    for (const invalid of ["{}",'{"scores":{"x":"1"}}','{"scores":{"x":1e309}}']) {
      writeFileSync(file("edit.json"),invalid);
      assert.throws(()=>cli(...args),/Missing report|finite numeric/);
    }
    writeFileSync(file("evaluate.mjs"),oldEval);
    writeFileSync(manifest,oldSpec);
  }
  writeFileSync(file("evaluate.mjs"), `import {readFileSync} from "node:fs";
    if (Number(readFileSync("solution.txt")) === 7) {
      console.error("error[E0308]: mismatched types");
      process.exit(1);
    }
    console.log('{"score":5}');`);
  assert.throws(() => cli("compare","--base","HEAD"), err => {
    assert.equal(err.stdout,"");
    assert.match(err.stderr,/Pair 1 working failed/);
    assert.match(err.stderr,/error\[E0308\]/);
    assert.match(err.stderr,/Both revisions use the working tree evaluator/);
    return true;
  });
  const failure = 'console.error("first cause\\n" + "🙂".repeat(500) + "\\nlast cause"); process.exit(1)';
  writeFileSync(file("evaluate.mjs"), failure);
  assert.equal(JSON.parse(cli("compare","--base","HEAD","--dry-run")).dryRun, true);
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
  assert.deepEqual(JSON.parse(cli("compare","--base","HEAD")).regressedCriteria, []);
  spec.criteria[0].min = 1.5;
  writeFileSync(manifest, JSON.stringify(spec));
  assert.throws(() => cli("baseline"), /seed 1: Outside limits/);
  assert.throws(() => action(), /seed 1: Outside limits/);
  assert.equal(readFileSync(output, "utf8"), reported);
  spec.criteria[0].min = 2;
  writeFileSync(manifest, JSON.stringify(spec));
  assert.throws(() => cli("compare", "--base", "HEAD"), (err) => {
    const report = JSON.parse(err.stdout);
    assert.equal(report.counts.invalid, 1);
    assert.deepEqual(report.regressedCriteria, []);
    assert.equal(report.pairs[0].delta, null);
    assert.equal(report.pairs[0].criteria[1].verdict, "tied");
    assert.match(report.pairs[0].working.error, /Outside limits/);
    return true;
  });
  assert.throws(() => cli("compare","--base","HEAD","--markdown"), (err) =>
    err.stdout.includes("Invalid pairs are excluded") && !err.stdout.includes("Median paired difference"));
  assert.throws(() => action(), /Outside limits/);
  assert.equal(readFileSync(output, "utf8"), reported);
  writeFileSync(file("old.mjs"), readFileSync(file("evaluate.mjs"), "utf8") + "\n");
  assert.throws(() => cli("compare", "--base", "HEAD", "--base-evaluator", "evaluate.mjs=old.mjs"), err => {
    const report = JSON.parse(err.stdout);
    assert.equal(report.evaluatorMode, "paired-independent");
    assert.match(report.pairs[0].base.error, /Outside limits/);
    assert.match(report.pairs[0].working.error, /Outside limits/);
    assert(!("verdict" in report.pairs[0]));
    return true;
  });
  rmSync(file("old.mjs"));
  const mixedSpec = {
    ...spec, seeds: undefined, direction: "max",
    criteria: [
      { name: "hits", direction: "max", weight: 2 },
      { name: "loss", direction: "min", weight: 1 },
      { name: "coverage", direction: "max", weight: 0 },
      { name: "stable", direction: "min", weight: 0 },
    ],
  };
  writeFileSync(manifest, JSON.stringify(mixedSpec));
  writeFileSync(file("evaluate.mjs"), `
    import { readFileSync } from "node:fs";
    const hits = Number(readFileSync("solution.txt"));
    console.log(JSON.stringify({metrics:{hits, loss:hits, coverage:10-hits, stable:1}}));
  `);
  const mixed = spawnSync(file("node_modules/.bin/aptllm"),
    ["compare","--base","HEAD","--repeat","3"], {cwd, encoding:"utf8"});
  assert.equal(mixed.status, 0, mixed.stderr);
  assert.match(mixed.stderr, /Review regressions in loss, coverage/);
  assert.equal(JSON.parse(mixed.stdout).counts.improved, 3);
  assert.match(cli("compare","--base","HEAD","--markdown"), /Regressed criteria in pair 1.*loss.*coverage/);
  assert.deepEqual(JSON.parse(mixed.stdout).regressedCriteria,
    [1,2,3].map(pair => ({ pair, names: ["loss","coverage"] })));
  symlinkSync("solution.txt", file("link.txt"));
  spec.solution = "link.txt";
  writeFileSync(manifest, JSON.stringify(spec));
  assert.throws(() => cli("check"), /symlink/i);
  const workflow = file(".github/workflows/aptllm-report.yml");
  const original = readFileSync(workflow);
  const readme = readFileSync(file("README.md"));
  cli("--challenge","second","setup","solution.txt","measure.mjs","min","fixed data.txt","--manifest-only");
  assert.deepEqual(readFileSync(workflow),original);
  assert.deepEqual(readFileSync(file("README.md")),readme);
  writeFileSync(manifest,JSON.stringify({...spec,solution:"solution.txt"}));
  assert.throws(() => cli("setup","--all"),/Preserving/);
  assert.deepEqual(readFileSync(workflow),original);
  rmSync(workflow);
  assert.match(cli("setup","--all","--dry-run"),/Challenges: quality, second/);
  assert(!existsSync(workflow));
  cli("setup","--all");
  const generated = readFileSync(workflow,"utf8");
  const [evaluate, report] = generated.split("\n  report:");
  assert(!evaluate.includes("id-token: write"));
  assert.match(report,/id-token: write/);
  assert.match(report,/repository: aptllm\/aptllm-cli/);
  const actionPin = evaluate.match(/uses: aptllm\/aptllm-cli@([a-f0-9]{40})/)[1];
  assert.equal(report.match(/ref: ([a-f0-9]{40})/)[1], actionPin);
  assert.match(report,/APTLLM_BENCHMARK:/);
  assert.match(report,/APTLLM_CHALLENGE: "second"/);
  assert(!generated.includes("pull_request"));
  assert.match(cli("setup","--all"),/Already configured/);
  cli("check","--all","--require-workflow");
  const scoped = ["check","--all","--report-only","quality","--require-workflow"];
  assert.throws(() => cli(...scoped), /evaluate retired second.*report retired second/);
  for (const scope of ["quality,quality", "retired", ""])
    assert.throws(() => cli("check","--all","--report-only",scope), /existing reporting/);
  // Leaving an empty step still invokes the Action with its default name.
  const emptyStep = generated.replace(/^ *([a-z_]+|APTLLM_CHALLENGE): "second"$/gm, "");
  writeFileSync(workflow, emptyStep);
  assert.throws(() => cli(...scoped), /Action pin/);
  const subset = workflowContent(["quality"], [spec]);
  writeFileSync(workflow, subset);
  assert.equal(JSON.parse(cli(...scoped)).length, 2);
  const advisory = spawnSync(file("node_modules/.bin/aptllm"), scoped.slice(0,-1), {cwd,encoding:"utf8"});
  assert.equal(advisory.status, 0);
  assert.equal(advisory.stderr, "");
  const secondPath = file("challenges/second/aptllm.json");
  const secondManifest = readFileSync(secondPath);
  const other = JSON.parse(secondManifest);
  writeFileSync(file("other.txt"),"2");
  writeFileSync(secondPath,JSON.stringify({...other,solution:"other.txt",inputs:[...other.inputs,"solution.txt"]}));
  const warning = spawnSync(file("node_modules/.bin/aptllm"), scoped, {cwd,encoding:"utf8"});
  assert.equal(warning.status,0,warning.stderr);
  assert.equal(JSON.parse(warning.stdout).length,2);
  assert.match(warning.stderr,/Editing quality changes fixed inputs for second .*solution.txt/);
  writeFileSync(secondPath, "{}");
  assert.throws(() => cli(...scoped));
  writeFileSync(secondPath, secondManifest);
  assert.throws(() => cli("check","--all","--require-workflow"), /missing second/);
  writeFileSync(workflow, subset.replace('APTLLM_CHALLENGE: "quality"', 'APTLLM_CHALLENGE: "second"'));
  assert.throws(() => cli(...scoped), /report retired second.*report missing quality/);
  writeFileSync(workflow, generated.replace('"second"', '"quality"'));
  assert.throws(() => cli(...scoped), /evaluate repeats quality/);
  const edited = generated.replaceAll('"second"', '"retired"');
  writeFileSync(workflow,edited);
  const choices = cli("guide");
  for (const name of ["quality", "second"])
    assert.match(choices, new RegExp("aptllm --challenge " + name + " guide"));
  cli("--challenge","second","guide");
  assert.equal(readFileSync(file("AGENTS.md"), "utf8"), "Existing instructions");
  assert.equal(readFileSync(workflow,"utf8"), edited);
  assert.throws(()=>cli("check","--all","--require-workflow"), /evaluate retired retired.*evaluate missing second.*report missing second/);
  cli("check","--all");
  cli("setup","--all","--dry-run");
  assert.equal(readFileSync(workflow,"utf8"), edited);
  assert.throws(()=>cli("--challenge","second","setup","--all"));
  console.log("Offline install, setup, scoring and Action checks passed");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
