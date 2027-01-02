import { createHash } from "node:crypto";
import { submit } from "./kit/aptllm-report.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvaluator } from "./bin/supervise.mjs";
import { summarize } from "./bin/measurements.mjs";
import { workflowContent, validationPin } from "./bin/workflow.mjs";

test("manual template is the pinned generator output", () => {
  assert.equal(
    readFileSync(
      new URL("./kit/aptllm-report.yml", import.meta.url),
      "utf8",
    ).replaceAll("\r\n", "\n"),
    workflowContent(["default"], [{ evaluate: ["bun"] }], true),
  );
});

test("summary preserves pairing and excludes failed guardrails", () => {
  const pairs = [
    [1, 10],
    [11, 10],
    [9, 21],
  ].map(([a, b]) => ({
    base: { score: a },
    working: { score: b },
    delta: b - a,
  }));
  const summary = summarize([...pairs, { verdict: "invalid", delta: null }]);
  assert.equal(summary.valid, 3);
  assert.equal(summary.excluded, 1);
  assert.equal(summary.delta.median, 9);
  assert.equal(summary.working.median - summary.base.median, 1);
  assert.deepEqual(summarize([{ verdict: "invalid", delta: null }]), {
    valid: 0,
    excluded: 1,
  });
});

test("named challenges keep manifest paths portable and share the kit evaluator", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "aptllm named "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "challenges", "first"), { recursive: true });
  writeFileSync(join(cwd, "code file.txt"), "11");
  writeFileSync(
    join(cwd, "check.mjs"),
    'import {readFileSync} from "node:fs"; console.log(JSON.stringify({score:Number(readFileSync("code file.txt"))}))',
  );
  writeFileSync(
    join(cwd, "challenges", "first", "aptllm.json"),
    JSON.stringify({
      title: "First",
      metric: "count",
      solution: "code file.txt",
      inputs: ["check.mjs"],
      direction: "min",
      evaluate: { command: ["node", "check.mjs"] },
      timeoutMs: 5000,
    }),
  );
  function run(entry, ...args) {
    const env = { ...process.env, APTLLM_CHALLENGE: "first" };
    delete env.GITHUB_OUTPUT;
    return JSON.parse(
      execFileSync(
        process.execPath,
        [join(import.meta.dirname, entry), ...args],
        {
          cwd,
          env,
          encoding: "utf8",
        },
      ),
    );
  }
  const measured = run("bin/aptllm.mjs", "baseline", "--challenge=first");
  assert.equal(measured.score, 11);
  assert.deepEqual(run("kit/run.mjs"), measured);
  assert.deepEqual(run("kit/aptllm-evaluate.mjs"), measured);
});

test(
  "all local modes stage executable inputs with the measured bytes",
  { skip: process.platform === "win32" },
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "aptllm-modes-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const run = (...args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [join(import.meta.dirname, "bin/aptllm.mjs"), ...args],
          { cwd, encoding: "utf8" },
        ),
      );
    const git = (...args) =>
      execFileSync("git", args, { cwd, encoding: "utf8" });
    writeFileSync(join(cwd, "code.txt"), "2");
    writeFileSync(
      join(cwd, "bench.sh"),
      '#!/bin/sh\nprintf \'{"score":%s,"notes":"skip","cases":{"first":3}}\\n\' "$(cat code.txt)"\n',
      { mode: 0o700 },
    );
    const command = ["./bench.sh"];
    const manifest = {
      title: "Measure",
      metric: "count",
      solution: "code.txt",
      inputs: ["bench.sh"],
      direction: "max",
      timeoutMs: 5000,
    };
    const put = (evaluate) =>
      writeFileSync(
        join(cwd, "aptllm.json"),
        JSON.stringify({ ...manifest, evaluate }),
      );
    put(command);
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "Base",
    );
    writeFileSync(join(cwd, "code.txt"), "3");
    assert.equal(
      run(
        "try",
        "code.txt",
        "max",
        "bench.sh",
        "--command",
        JSON.stringify(command),
      ).score,
      3,
    );
    for (const cfg of [command, { command }]) {
      put(cfg);
      assert.equal(run("baseline").score, 3);
      assert.equal(run("compare", "--base", "HEAD").pairs[0].delta, 1);
      assert.equal(
        run("compare", "--base", "HEAD", "--cases").pairs[0].cases.unchanged,
        1,
      );
    }
  },
);

test("timeout stops the worker as well as its waiting parent", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "aptllm-timeout-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // The OS may need time to stop a tree. Signal the worker only after
  // runEvaluator settles so an in-flight stop cannot produce a false alarm.
  const script = [
    "const fs = require('node:fs')",
    "fs.writeFileSync('started',String(process.pid))",
    "const poll = setInterval(()=>{ if(fs.existsSync('after-cleanup')) { fs.writeFileSync('late','1'); process.exit(0) } }, 20)",
    "setTimeout(()=>clearInterval(poll),15000)",
  ].join(";");

  await assert.rejects(
    runEvaluator(
      process.execPath,
      [
        "-e",
        "require('node:child_process').spawn(process.execPath,['-e',process.argv[1]],{stdio:'ignore'});setInterval(()=>{},1000)",
        script,
      ],
      cwd,
      {},
      2000,
    ),
    (error) => {
      assert.match(error.message, /timed out/);
      assert.doesNotMatch(error.message, /could not confirm cleanup/);
      return true;
    },
  );
  assert(existsSync(join(cwd, "started")));
  writeFileSync(join(cwd, "after-cleanup"), "1");
  if (process.platform === "win32") {
    const pid = Number(readFileSync(join(cwd, "started"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  }
  await new Promise((done) => setTimeout(done, 1000));
  assert(!existsSync(join(cwd, "late")));
});

test("local failures are bounded", async () => {
  await assert.rejects(
    runEvaluator(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(1100000))"],
      process.cwd(),
      {},
      5000,
    ),
    /exceeds/,
  );
  await assert.rejects(
    runEvaluator("aptllm-missing-command", [], process.cwd(), {}, 5000),
    /command unavailable/,
  );
});

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

function stagedProject(t) {
  const cwd = mkdtempSync(join(tmpdir(), "aptllm validation "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const write = (path, text) => writeFileSync(join(cwd, path), text);
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const env = {
    ...process.env,
    APTLLM_SEEDS: "unexpected",
    INPUT_CHALLENGE: "default",
  };
  delete env.GITHUB_OUTPUT;
  delete env.GITHUB_STEP_SUMMARY;
  const run = (...args) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./bin/aptllm.mjs", import.meta.url)), ...args],
      { cwd, env, encoding: "utf8" },
    );
  function ok(...args) {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }
  const spec = {
    title: "Owner",
    solution: "cost.txt",
    metric: "bytes",
    direction: "min",
    inputs: ["test.mjs", "score.mjs"],
    evaluate: ["node", "score.mjs"],
    validate: ["node", "test.mjs"],
    timeoutMs: 5000,
  };
  const save = () => write("aptllm.json", JSON.stringify(spec));
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=Tester",
      "-c",
      "user.email=test@example.org",
      "commit",
      "-qm",
      "control",
    );
  };
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  write("cost.txt", "7");
  write(
    "test.mjs",
    `import fs from "node:fs";
    const n = Number(fs.readFileSync("cost.txt"));
    if(n === 4) throw Error("unrelated crash");
    if(n < 3) { console.log('{"rejected":true}'); process.exit(1); }
    fs.writeFileSync("cost.txt","9999");`,
  );
  write(
    "score.mjs",
    `import fs from "node:fs";
    const score = Number(fs.readFileSync("cost.txt"));
    if(score < 3) throw Error("invalid candidate was measured");
    console.log(JSON.stringify({score, cases:{one:score}}))`,
  );
  save();
  commit();
  return { cwd, env, write, spec, save, commit, run, ok };
}

test("missing native compilers get a local install hint without disclosing Action diagnostics", (t) => {
  const { cwd, env, write, run } = stagedProject(t);
  const missing = (tool, prefix, status = 127) => {
    const message = `aptllm: ${prefix}${tool}: command not found`;
    write("score.mjs", `console.error(${JSON.stringify(message)}); process.exit(${status});`);
    const result = run("baseline");
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(message));
    return result.stderr;
  };
  for (const [tool, prefix] of [["rustc", ""], ["cc", "line 1: "], ["c++", "line 2: "]]) {
    assert.ok(missing(tool, prefix).includes("Install " + tool + " "));
  }
  env.GITHUB_OUTPUT = join(cwd, "result");
  const action = run("action");
  assert.equal(action.status, 1);
  assert.match(action.stderr, /Run aptllm baseline locally/);
  assert.doesNotMatch(action.stderr, /command not found|Install/);
  assert.ok(!existsSync(env.GITHUB_OUTPUT));
  assert.doesNotMatch(missing("rustc", "", 1), /Install/);
  assert.doesNotMatch(missing("custom-tool", ""), /Install/);
});

test("check warns when a local TSX validator is missing from staged inputs", (t) => {
  const { write, spec, save, run } = stagedProject(t);
  write("verify.tsx", "throw Error('validation must be opt-in')");
  spec.validate = ["bun", "./verify.tsx"];
  save();
  const result = run("check");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Local command file verify\.tsx is absent from inputs/);
  spec.inputs.push("verify.tsx");
  save();
  const staged = run("check");
  assert.equal(staged.status, 0, staged.stderr);
  assert.equal(staged.stderr, "");
});

test("gates run before scoring in fresh trees and reject better but incorrect solutions", (t) => {
  const { cwd, env, write, spec, save, run, ok } = stagedProject(t);
  const plan = ok("check");
  assert.equal(plan.validation, "pending");
  assert.equal(ok("check", "--validate").validation, "passed");
  assert.equal(ok("baseline").score, 7);
  const { validate } = spec;
  delete spec.validate;
  save();
  assert.notEqual(ok("check").benchmark, plan.benchmark);
  assert.notEqual(run("check", "--validate").status, 0);
  spec.validate = validate;
  save();
  write("cost.txt", "1");
  assert.equal(
    ok("compare", "--base", "HEAD", "--dry-run").validation,
    "pending",
  );
  for (const args of [
    ["check", "--validate"],
    ["check", "--all", "--validate"],
    ["baseline"],
    ["baseline", "--all"],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /validation failed/i);
    assert.doesNotMatch(r.stderr, /was measured/);
  }
  for (const args of [[], ["--cases"]]) {
    const r = run("compare", "--base", "HEAD", "--repeat", "2", ...args);
    assert.equal(r.status, 1, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.counts.invalid, 2);
    assert.equal(data.counts.improved, 0);
    assert.equal(data.summary.valid, 0);
    assert.equal(data.pairs[1].working.score, null);
    assert.equal(data.pairs[1].working.validation, "failed");
  }
  env.GITHUB_OUTPUT = join(cwd, "output");
  assert.equal(run("action").status, 1);
  assert.equal(existsSync(env.GITHUB_OUTPUT), false);
  write("test.mjs", 'throw Error("private detail")');
  assert.doesNotMatch(run("action").stderr, /private detail/);
  spec.validate = ["unavailable-aptllm-test-binary"];
  save();
  assert.equal(ok("check").validation, "pending");
  assert.notEqual(run("baseline").status, 0);
});

test("mutation controls require explicit rejection, catch survivors and ignore crashes", (t) => {
  const { cwd, write, run, ok } = stagedProject(t);
  for (const [path, n] of [
    ["wrong", "1"],
    ["slow", "2"],
    ["crash", "4"],
    ["valid", "6"],
  ])
    write(path, n);
  assert.equal(
    ok("check", "--reject", "wrong", "--reject", "slow").rejected,
    2,
  );
  assert.match(run("check", "--reject", "valid").stderr, /survived/i);
  assert.match(run("check", "--reject", "crash").stderr, /explicit rejection/i);
  assert.notEqual(run("check", "--reject", "../outside").status, 0);
  assert.equal(readFileSync(join(cwd, "cost.txt"), "utf8"), "7");
  write("cost.txt", "1");
  // Use a distinct mutation so this specifically exercises the failing control.
  assert.match(run("check", "--reject", "slow").stderr, /validation failed.*withheld/i);
});

test("mutation checks require one unambiguous contract signal", (t) => {
  const { run, ok, write } = stagedProject(t);
  write("wrong","1");
  function signal(text) {
    write("test.mjs",`import fs from "node:fs";
      if (fs.readFileSync("cost.txt","utf8") === "1") {
        console.log(` + JSON.stringify(text) + `);
        process.exitCode=1;
      }`);
  }
  for (const text of ['{"rejected":false,"rejected":true}',
                       '{"rejected":false,"\\u0072ejected":true}',
                       '{"rejected":true,"reason":"unrelated exception"}',
                       '{"rejected":true} {"rejected":true}', '{"rejected":1}']) {
    signal(text);
    const result = run("check","--reject","wrong");
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/explicit rejection/);
    assert.doesNotMatch(result.stderr,/unrelated exception/);
    assert.equal(result.stdout,"");
  }
  for (const text of [' { "rejected" : true } \n','{"\\u0072ejected":true}']) {
    signal(text);
    assert.equal(ok("check","--reject","wrong").rejected,1);
  }
});

test("mutation checks do not count copies of the same control twice", (t) => {
  const { run, write } = stagedProject(t);
  write("wrong","1");
  write("copy","1");
  for (const path of ["wrong","copy"]) {
    const result = run("check","--reject","wrong","--reject",path);
    assert.notEqual(result.status,0);
    assert.match(result.stderr,/duplicate.*cost\.txt/i);
    assert.equal(result.stdout,"");
  }
});

test("mutation checks can target any editable file with all others held fixed", (t) => {
  const { cwd, run, ok, write, spec, save } = stagedProject(t);
  const target = "second file.txt";
  write(target,"8");
  write("incorrect","1");
  write("survives","5");
  write("same","8");
  write("test.mjs",`import fs from "node:fs";
    const x=fs.readFileSync("cost.txt","utf8"), y=fs.readFileSync("second file.txt","utf8");
    if (x!=="7" && y!=="8") process.exit(2);
    if (x==="1" || y==="1") { console.log('{"rejected":true}'); process.exitCode=1; }
    fs.writeFileSync("second file.txt","0");`);
  write("score.mjs",'throw Error("must not measure during author checks")');
  spec.evaluate={ command:["node","score.mjs"], editable:[target] };
  save();
  const pin=ok("check").benchmark;
  const verified=ok("--challenge","default","check","--expect-benchmark",pin,"--reject","incorrect","--reject-for",target,"incorrect");
  assert.equal(verified.rejected,2);
  assert.equal(verified.validation,"passed");
  assert.equal(verified.benchmark,pin);
  assert.equal(ok("check").benchmark,pin);
  assert.match(run("check","--reject-for",target,"survives").stderr,/survived.*second file\.txt/i);
  assert.match(run("check","--reject-for",target,"same").stderr,/different.*second file\.txt/i);
  assert.match(run("check","--reject","incorrect","--reject-for","cost.txt","incorrect").stderr,/duplicate/i);
  assert.equal(readFileSync(join(cwd,target),"utf8"),"8");
  assert.equal(readFileSync(join(cwd,"cost.txt"),"utf8"),"7");
  assert.match(run("check","--help").stdout,/--reject-for EDITABLE FILE/);
  const hint=run("guide","--challenge","default","--expect-benchmark",pin);
  assert.equal(hint.status,0,hint.stderr);
  assert.ok(hint.stdout.includes("--expect-benchmark " + pin + " check --reject-for EDITABLE FILE"));
});

test("mutation checks inherit the target executable flag", {skip: process.platform==="win32"}, (t) => {
  const { cwd, write, ok, spec, save } = stagedProject(t);
  write("script","run");
  write("wrong","bad");
  write("test.mjs",`import fs from "node:fs";
    if (!(fs.statSync("script").mode & 0o100) || (fs.statSync("cost.txt").mode & 0o100))
      throw Error("Permissions changed");
    if (["script","cost.txt"].some(f=>fs.readFileSync(f,"utf8")==="bad")) {
      console.log('{"rejected":true}'); process.exitCode=1;
    }`);
  spec.evaluate={command:["node","score.mjs"],editable:["script"]};
  save();
  chmodSync(join(cwd,"script"),0o700);
  chmodSync(join(cwd,"wrong"),0o600);
  assert.equal(ok("check","--reject-for","script","wrong").rejected,1);
  chmodSync(join(cwd,"wrong"),0o700);
  assert.equal(ok("check","--reject","wrong").rejected,1);
});

test("negative controls accept a leading ./ and keep duplicate checks", (t) => {
  const { cwd, write, ok, run } = stagedProject(t);
  mkdirSync(join(cwd, "tests"));
  write("tests/wrong value.txt", "1");
  const control = "./tests/wrong value.txt";
  assert.equal(ok("check", "--reject", control).rejected, 1);
  assert.equal(ok("check", "--reject-for", "./cost.txt", control).rejected, 1);
  const duplicate = run("check", "--reject", control, "--reject-for", "cost.txt", control.slice(2));
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /Duplicate mutation/);
  assert.equal(readFileSync(join(cwd, "cost.txt"), "utf8"), "7");
});

test("path errors identify the option before tests run and omit absolute paths", (t) => {
  const { cwd, write, run } = stagedProject(t);
  const flag = join(cwd, "ran");
  write("test.mjs", "import fs from 'node:fs';fs.writeFileSync(" + JSON.stringify(flag) + ",'ran');");
  write("wrong", "1");
  const outside = join(cwd, "wrong");
  for (const [option, ...args] of [
    ["--reject FILE", "check", "--reject", outside],
    ["--reject FILE", "check", "--reject", "../wrong"],
    ["--reject FILE", "check", "--reject", "./../wrong"],
    ["--reject FILE", "check", "--reject", "C:\\work\\wrong.txt"],
    ["editable file in --reject-for", "check", "--reject-for", outside, "wrong"],
    ["replacement file in --reject-for", "check", "--reject-for", "cost.txt", outside],
    ["replacement file in --reject-for", "check", "--reject-for", "cost.txt", ".git/config"],
    ["--editable", "try", "cost.txt", "score.mjs", "min", "--editable", outside],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(option), result.stderr);
    assert.match(result.stderr, /repository root/);
    assert.ok(!result.stderr.includes(cwd));
    assert.ok(!result.stderr.includes("C:\\work"));
    assert.equal(existsSync(flag), false);
  }
  const missing = run("check", "--reject", "missing.txt");
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /missing.txt.*repository root/);
  assert.ok(!missing.stderr.includes(cwd));
  assert.equal(existsSync(flag), false);
});

test("mutation plans reject bad targets and malformed replacements before running any test", (t) => {
  const { cwd, write, run } = stagedProject(t);
  write("invalid-utf8", Buffer.from([255]));
  write("wrong","1");
  const flag = join(cwd,"ran");
  write("test.mjs",`import fs from "node:fs";fs.writeFileSync(`+JSON.stringify(flag)+`,"ran");`);
  for (const args of [
    ["--reject","invalid-utf8"],
    ["--reject","wrong","--reject","wrong"],
    ["--reject-for","test.mjs","wrong"],
    ["--reject-for","unknown","wrong"],
    ["--reject-for","cost.txt","../outside"],
    ["--reject-for","../outside","wrong"],
    ["--reject-for","cost.txt","missing"],
    ["--reject-for","cost.txt","--validate"],
    ["--reject-for","cost.txt"],
    ["--reject-for"],
    ["--all","--reject-for","cost.txt","wrong"],
    ["--challenge","default","--expect-benchmark","d".repeat(64),"--reject-for","cost.txt","wrong"],
    [...Array(16).fill(["--reject","wrong"]).flat(),"--reject-for","cost.txt","wrong"],
  ]) {
    const result = run("check",...args);
    assert.notEqual(result.status,0,args.join(" "));
    assert.equal(result.stdout,"");
    assert.equal(existsSync(flag),false,args.join(" "));
  }
});

test("first guide shows editable paths and safe first steps before any code runs", (t) => {
  const { cwd, spec, write, save, run } = stagedProject(t);
  write("other file.txt", "unchanged");
  spec.evaluate = { command: ["node", "score.mjs"], editable: ["other file.txt"] };
  spec.validate = ["not-installed", "private-argument"];
  save();
  const guide = run("guide");
  assert.equal(guide.status, 0);
  assert.match(guide.stdout, /Edit only `cost\.txt` and `other file\.txt`/);
  assert.match(guide.stdout, /Lower scores are better/);
  const check = guide.stdout.indexOf("aptllm --challenge default check`");
  const gate = guide.stdout.indexOf("aptllm --challenge default check --validate");
  const baseline = guide.stdout.indexOf("aptllm --challenge default baseline");
  assert(check > 0 && check < gate && gate < baseline);
  assert.doesNotMatch(guide.stdout, /private-argument/);
  assert.equal(readFileSync(join(cwd, "other file.txt"), "utf8"), "unchanged");
  spec.direction = "max";
  spec.status = "guard";
  delete spec.validate;
  save();
  const guard = run("guide");
  assert.equal(guard.status, 0);
  assert.match(guard.stdout, /Higher scores are better/);
  assert.match(guard.stdout, /Regression guard/);
  assert.doesNotMatch(guard.stdout, /check --validate/);
});

test("guard status changes guidance and comparisons without invalidating historical pins", (t) => {
  const { spec, save, write, run, ok } = stagedProject(t);
  const pin = ok("check").benchmark;
  spec.status = "guard";
  save();
  assert.equal(ok("list")[0].status, "guard");
  assert.equal(ok("scan").challenges[0].status, "guard");
  assert.match(run("guide").stdout, /regression guard/i);
  assert.equal(ok("check").benchmark, pin);
  write("cost.txt", "5");
  const c = ok("compare", "--base", "HEAD", "--json");
  assert.equal(c.counts.improved, 0);
  assert.equal(c.pairs[0].verdict, "held");
  write("cost.txt", "9");
  assert.equal(run("compare", "--base", "HEAD").status, 1);
  spec.status = "solved";
  save();
  assert.equal(run("check").status, 1);
});

test("declared local receipts and ordered seeds survive staging without reaching Actions", (t) => {
  const { cwd, env, spec, save, write, ok, run } = stagedProject(t);
  spec.receiptSchema = "contract.v1";
  save();
  const text = JSON.stringify({ ok: true, private: "local-only" });
  write(
    "score.mjs",
    "console.log(JSON.stringify({score:3,receipt:" +
      JSON.stringify(text) +
      "}))",
  );
  assert.equal(ok("baseline").receipt, text);
  for (const bad of [undefined, 123, "invalid", '{"schema":"wrong"}']) {
    write(
      "score.mjs",
      "console.log(JSON.stringify(" +
        JSON.stringify({ score: 3, receipt: bad }) +
        "))",
    );
    assert.match(run("baseline").stderr, /receipt/i);
  }
  spec.seeds = [19, 7];
  spec.criteria = [{ name: "bytes", weight: 1, direction: "min" }];
  spec.evaluate = { command: spec.evaluate };
  save();
  write("test.mjs", 'if(process.env.APTLLM_SEEDS!=="[19,7]") process.exit(1)');
  write(
    "score.mjs",
    `const seeds=JSON.parse(process.env.APTLLM_SEEDS);
    console.log(JSON.stringify({samples:seeds.map(seed=>({seed,metrics:{bytes:3}})),
      receipt: JSON.stringify({schema:"contract.v1", private:"local-only"})}))`,
  );
  assert.match(ok("baseline").receipt, /local-only/);
  assert.match(
    ok("compare", "--base", "HEAD").pairs[0].working.receipt,
    /local-only/,
  );
  env.GITHUB_OUTPUT = join(cwd, "output");
  assert.equal(run("action").status, 0);
  assert.doesNotMatch(
    readFileSync(env.GITHUB_OUTPUT, "utf8"),
    /local-only|receipt/,
  );
});

test("review warnings identify new proxy risks without blocking measurements", (t) => {
  const { spec, save, write, commit, run, ok } = stagedProject(t);
  spec.metric = "LLVM IR work units and heap bytes";
  spec.solution = "lib.rs";
  delete spec.validate;
  write("lib.rs", "fn cost() {}\n");
  write("score.mjs", "console.log(JSON.stringify({score:3}))");
  save();
  commit();
  assert.deepEqual(ok("compare", "--base", "HEAD").warnings, []);
  write(
    "lib.rs",
    "#[inline(never)]\n#[cold]\nfn in_place_merge_sort_desc() {}\nstruct JsonReader;\nstatic LUT: [u32; 32_768] = [0; 32_768];\n" +
      "// more\n".repeat(201),
  );
  const result = run("compare", "--base", "HEAD");
  assert.equal(result.status, 0);
  const data = JSON.parse(result.stdout);
  for (const warning of [
    /200/,
    /inline/,
    /cold/,
    /4 KiB/,
    /parser/i,
    /sort/i,
  ]) {
    assert.match(data.warnings.join(" "), warning);
    assert.match(result.stderr, warning);
    assert.match(
      run("compare", "--base", "HEAD", "--markdown").stdout,
      warning,
    );
  }
  write("lib.rs", "static LUT: [u32; 1024] = [0; 1024];\n");
  assert.deepEqual(ok("compare", "--base", "HEAD").warnings, []);
  spec.solution = "job.py";
  spec.metric = "Peak tracemalloc bytes";
  save();
  write(
    "job.py",
    'import subprocess\nsubprocess.check_output(["cargo", "metadata"])\n',
  );
  const scan = ok("scan").challenges[0];
  assert.match(scan.warnings.join(" "), /cargo/);
  assert.match(scan.review.join(" "), /work budget/);
});

test("scan distinguishes isolated probes, real callers and optional tools", (t) => {
  const { cwd, write, spec, save, ok } = stagedProject(t);
  mkdirSync(join(cwd, "src"));
  Object.assign(spec, {
    solution: "src/lib.rs",
    inputs: ["score.mjs", "probe.rs"],
  });
  delete spec.validate;
  write(
    "src/lib.rs",
    "pub(crate) fn shortcut() -> usize { 3 }\n#[cfg(test)]\nmod tests {\nfn demo(){shortcut();}\n}\n",
  );
  write("probe.rs", "fn main(){ shortcut(); }");
  save();
  const scan = () => ok("scan").challenges[0];
  assert.match(scan().warnings.join(" "), /shortcut/);
  write("src/owner.rs", "fn production(){ shortcut(); }");
  assert.equal(scan().warnings, undefined);
  spec.solution = "src/owner.py";
  write(
    spec.solution,
    'import subprocess\nif args.build:\n    subprocess.run(["cargo","build"])',
  );
  save();
  assert.equal(scan().warnings, undefined);
  assert.match(scan().review.join(" "), /cargo/);
});

test("work growth and semantic errors are independent mutation controls", (t) => {
  const { write, ok, run } = stagedProject(t);
  write(
    "test.mjs",
    `import {readFileSync} from "node:fs";
    const mode=Number(readFileSync("cost.txt"));
    const work=n=>mode === 5 ? n*n : n;
    const output=mode === 6 ? 0 : 42;
    if (output !== 42 || work(64)>2*work(32)) {
      console.log('{"rejected":true}'); process.exit(1);
    }`,
  );
  write("quadratic", "5");
  write("incorrect", "6");
  assert.equal(
    ok("check", "--reject", "quadratic", "--reject", "incorrect").rejected,
    2,
  );
  write("cost.txt", "5");
  const r = run("compare", "--base", "HEAD");
  assert.equal(r.status, 1);
  assert.equal(JSON.parse(r.stdout).counts.invalid, 1);
});

test("authoring, negative controls and benchmark identity are portable", (t) => {
  const { cwd, spec, save, write, ok, run } = stagedProject(t);
  Object.assign(spec, { solution: "value", metric: "cost", inputs: [] });
  write("value", "7");
  save();
  assert.equal(
    ok("check").benchmark,
    "20a4a2fed78dcd67f23be794e0f979a84c14d582ddbd72319608d60595b01e8b",
  );
  delete spec.validate;
  save();
  assert.equal(
    ok("check").benchmark,
    "d67d0fe8c19cbca666acbb6de219c76857503a92629e7cb8846737cb90da81b5",
  );
  const args = [
    "--challenge",
    "shipping",
    "setup",
    "cost.txt",
    "score.mjs",
    "min",
    "test.mjs",
    "--manifest-only",
    "--status",
    "guard",
    "--validate",
  ];
  assert.equal(run(...args, "[]").status, 1);
  assert.equal(run(...args, '["node","test.mjs"]').status, 0);
  const manifest = JSON.parse(
    readFileSync(join(cwd, "challenges/shipping/aptllm.json")),
  );
  assert.deepEqual(manifest.validate, ["node", "test.mjs"]);
  assert.equal(manifest.status, "guard");
  assert.equal(
    ok("check", "--challenge", "shipping", "--validate").validation,
    "passed",
  );
});

test("generated workflows require a validation-aware Action when tests are declared", (t) => {
  const { cwd, spec, run } = stagedProject(t);
  const legacy = workflowContent(
    ["default"],
    [{ evaluate: spec.evaluate }],
    true,
  ).replaceAll(validationPin, "d22c3b135b781fa012aa9900015612f72199c11a");
  const fresh = workflowContent(
    ["default"],
    [{ ...spec, validate: ["bun", "test.mjs"] }],
    true,
  );
  const ref = (text) =>
    text.match(/uses: aptllm\/aptllm-cli@([a-f0-9]{40})/)[1];
  assert.notEqual(ref(legacy), ref(fresh));
  assert.match(fresh, /oven-sh\/setup-bun/);
  mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
  const path = join(cwd, ".github", "workflows", "aptllm-report.yml");
  writeFileSync(path, legacy);
  assert.equal(run("check", "--all", "--require-workflow").status, 1);
  writeFileSync(path, fresh);
  assert.equal(run("check", "--all", "--require-workflow").status, 0);
  writeFileSync(path, fresh.replace("ref: " + ref(fresh), "ref: " + ref(legacy)));
  const stale = run("check", "--all", "--require-workflow");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /reporter pin/i);
});

test("simple private workflows require matching Action and reporter revisions", (t) => {
  const { cwd, spec, save, run, write } = stagedProject(t);
  delete spec.validate;
  save();
  const path = ".github/workflows/aptllm-report.yml";
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  const source = workflowContent(["default"], [spec], true);
  const previous = "d22c3b135b781fa012aa9900015612f72199c11a";
  const check = (...flags) => run("check", "--all", ...flags);
  for (const text of [source, source.replaceAll(validationPin, previous).replaceAll("\n", "\r\n")]) {
    write(path, text);
    const valid = check("--require-workflow");
    assert.equal(valid.status, 0, valid.stderr);
  }
  const action = "uses: aptllm/aptllm-cli@" + validationPin;
  for (const [text, reason] of [
    [source.replace("ref: " + validationPin, "ref: " + previous), /reporter pin/],
    [source.replaceAll(validationPin, "main"), /Action pin/],
    [source.replace("repository: aptllm/aptllm-cli", "repository: other/cli"), /reporter pin/],
    [source.replace("uses: aptllm/aptllm-cli@", "uses: other/cli@"), /Action pin/],
    [source + "      - " + action + "\n", /Action pin/],
  ]) {
    write(path, text);
    const strict = check("--require-workflow");
    assert.equal(strict.status, 1, strict.stderr);
    assert.match(strict.stderr, reason);
    const advisory = check();
    assert.equal(advisory.status, 0);
    assert.match(advisory.stderr, reason);
    assert.equal(JSON.parse(advisory.stdout).length, 1);
    assert.equal(readFileSync(join(cwd, path), "utf8"), text);
  }
});

test("private report selection detects an extra unnamed Action step", (t) => {
  const { cwd, spec, save, run, write } = stagedProject(t);
  delete spec.validate;
  save();
  mkdirSync(join(cwd, "challenges/extra"), { recursive: true });
  write("challenges/extra/aptllm.json", JSON.stringify(spec));
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  const path = ".github/workflows/aptllm-report.yml";
  const check = () => run("check", "--all", "--report-only", "extra", "--require-workflow");
  write(path, workflowContent(["extra"], [spec]));
  assert.equal(check().status, 0);
  const both = workflowContent(["default", "extra"], [spec, spec]);
  write(path, both.replace(validationPin, "a".repeat(40)));
  const split = run("check", "--all", "--require-workflow");
  assert.equal(split.status, 1);
  assert.match(split.stderr, /Action pin/);
  write(path, both.replace(/^ *(challenge|APTLLM_CHALLENGE): "default"\n/gm, ""));
  const extra = check();
  assert.equal(extra.status, 1);
  assert.match(extra.stderr, /Action pin.*measurement steps/);
});

test("upgrading an existing workflow never adds a push trigger to the preview", (t) => {
  const { cwd, spec, run } = stagedProject(t);
  const path = join(cwd, ".github", "workflows", "aptllm-report.yml");
  mkdirSync(join(cwd, ".github", "workflows"), { recursive: true });
  const legacy = workflowContent(["default"], [{evaluate: spec.evaluate}], true)
    .replaceAll(validationPin, "d22c3b135b781fa012aa9900015612f72199c11a");
  const push = workflowContent(["default"], [{evaluate: spec.evaluate}]);
  for (const before of [
    legacy, legacy.replaceAll("\n", "\r\n"),
    push.replace("  push:", "  push:\n    branches: [main]"),
    "name: Custom\non: [workflow_dispatch]\n",
  ]) {
    writeFileSync(path, before);
    const preview = run("setup", "--all", "--dry-run");
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /Manual dispatch only/);
    assert.doesNotMatch(preview.stdout, /^  push:/m);
    assert.equal(run("setup", "--all").status, 1);
    assert.equal(readFileSync(path, "utf8"), before);
  }
  writeFileSync(path, push);
  const updated = run("setup", "--all", "--dry-run");
  assert.match(updated.stdout, /^  push:/m);
  assert.equal(readFileSync(path, "utf8"), push);
});

test("hosted Actions recheck the selection before running a stale step", (t) => {
  const { cwd, env, write, spec, run } = stagedProject(t);
  mkdirSync(join(cwd, "challenges", "another"), { recursive: true });
  write("challenges/another/aptllm.json", JSON.stringify(spec));
  env.INPUT_HOSTED = "true";
  env.GITHUB_OUTPUT = join(cwd, "output");
  for (const selection of [undefined, '["another"]', '["removed"]', '{}']) {
    if (selection) write("aptllm.hosted.json", selection);
    const result = run("action");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /aptllm.hosted.json/);
    assert.equal(existsSync(env.GITHUB_OUTPUT), false);
  }
  assert.equal(run("baseline").status, 0);
  write("aptllm.hosted.json", '["default"]');
  assert.equal(run("action").status, 0);
  assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /score=7/);
});

test("a repository can host a reviewed subset and still check its full suite", (t) => {
  const { cwd, spec, write, run, ok } = stagedProject(t);
  for (let i = 0; i < 33; i++) {
    const prefix = "challenges/local-" + i;
    mkdirSync(join(cwd, prefix), { recursive: true });
    write(prefix + "/aptllm.json", JSON.stringify(spec));
  }
  assert.equal(run("setup", "--all", "--dry-run").status, 1);
  write("aptllm.hosted.json", '["default","local-8"]');
  assert.equal(ok("check", "--all").length, 34);
  assert.equal(ok("list").length, 34);
  assert.deepEqual(
    ok("check", "--hosted", "--validate").map((c) => c.challenge),
    ["default", "local-8"],
  );
  assert.equal(ok("baseline", "--hosted").length, 2);
  const preview = run("setup", "--all", "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Measure local-8/);
  assert.doesNotMatch(preview.stdout, /Measure local-9/);
  assert.equal(run("setup", "--all").status, 0);
  const workflow = join(cwd, ".github/workflows/aptllm-report.yml");
  const before = readFileSync(workflow, "utf8");
  assert.equal(run("check", "--all", "--require-workflow").status, 0);
  assert.equal(run("check", "--hosted", "--require-workflow", "--validate").status, 0);
  assert.equal(before.match(/hosted: "true"/g).length, 2);
  writeFileSync(workflow, before.replace('hosted: "true"', 'hosted: "false"'));
  assert.equal(run("check", "--hosted", "--require-workflow").status, 1);
  writeFileSync(workflow, before);
  write("aptllm.hosted.json", '["default"]');
  assert.equal(run("setup", "--all").status, 1);
  const reduced = run("check", "--require-workflow", "--hosted");
  assert.equal(reduced.status, 1);
  assert.match(reduced.stderr, /retired local-8/);
  assert.equal(run("check", "--all", "--require-workflow").status, 1);
  assert.equal(readFileSync(workflow, "utf8"), before);
  for (const bad of [
    [],
    ["default", "default"],
    ["unknown"],
    ["../cost"],
    ["default", null],
  ]) {
    write("aptllm.hosted.json", JSON.stringify(bad));
    assert.equal(run("check", "--all").status, 1);
    assert.equal(run("setup", "--all", "--dry-run").status, 1);
  }
});

test("reporting is private until named, with a separate review for enabling pushes", (t) => {
  const { run, cwd, spec, write } = stagedProject(t);
  const path = ".github/workflows/aptllm-report.yml";
  const read = () => readFileSync(join(cwd, path), "utf8");
  const setup = (...args) => run("setup", "--all", ...args);
  assert.equal(run("setup", "--no-badge").status, 0);
  const manual = read();
  assert.doesNotMatch(manual, /PUBLIC_CHALLENGE|  push:/);
  assert.match(setup("--public", "default").stderr, /--enable-push/);
  assert.equal(read(), manual);
  const args = ["--enable-push", "--public", "default"];
  const preview = setup(...args, "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /\+  push:/);
  assert.match(preview.stdout, /\+          APTLLM_PUBLIC_CHALLENGE: "default"/);
  assert.equal(read(), manual);
  assert.equal(setup(...args).status, 0);
  const published = read();
  assert.equal(published, workflowContent(["default"], [spec], false, false, ["default"]));
  assert.equal(setup().status, 0);
  assert.equal(read(), published);
  assert.equal(setup("--private").status, 0);
  assert.doesNotMatch(read(), /PUBLIC_CHALLENGE/);
  assert.match(read(), /  push:/);
  write(path, published + "# custom\n");
  assert.equal(setup("--private").status, 1);
  assert.equal(read(), published + "# custom\n");
});

test("only explicitly reviewed names can be designated and new names stay private", (t) => {
  const { run, cwd, spec, write } = stagedProject(t);
  const setup = (...args) => run("setup", "--all", ...args);
  const path = ".github/workflows/aptllm-report.yml";
  const read = () => readFileSync(join(cwd, path), "utf8");
  for (const name of ["second", "third"]) {
    mkdirSync(join(cwd, "challenges", name), { recursive: true });
    write("challenges/" + name + "/aptllm.json", JSON.stringify(spec));
  }
  write("aptllm.hosted.json", '["default","second"]');
  assert.equal(setup("--public", "third").status, 1);
  assert.equal(setup("--public", "*").status, 1);
  assert.equal(setup("--public", "second", "--public", "second").status, 1);
  assert.equal(setup("--public", "second", "--private").status, 1);
  assert.equal(existsSync(join(cwd, path)), false);
  assert.equal(setup().status, 0);
  assert.doesNotMatch(read(), /PUBLIC_CHALLENGE/);
  assert.equal(setup("--public", "second").status, 0);
  const [evaluator, sender] = read().split("\n  report:");
  assert.doesNotMatch(evaluator, /PUBLIC_CHALLENGE|id-token:/);
  assert.match(sender, /APTLLM_CHALLENGE: "second"\n          APTLLM_PUBLIC_CHALLENGE: "second"/);
  assert.equal(sender.match(/PUBLIC_CHALLENGE/g).length, 1);
  assert.equal(run("check", "--hosted", "--require-workflow").status, 0);
  write("aptllm.hosted.json", '["default","second","third"]');
  assert.equal(setup().status, 1);
  assert.equal(setup("--public", "default", "--public", "second").status, 0);
  assert.equal(read().match(/PUBLIC_CHALLENGE/g).length, 2);
  assert.doesNotMatch(read(), /PUBLIC_CHALLENGE: "third"/);
  write(path, read().replace('PUBLIC_CHALLENGE: "second"', 'PUBLIC_CHALLENGE: "default"'));
  assert.equal(run("check", "--hosted", "--require-workflow").status, 1);
  assert.equal(setup("--private").status, 1);
});

test("catalog estimates deduplicate shared paths, count findings and respect exact import limits", (t) => {
  const { run, cwd, spec, write } = stagedProject(t);
  const shared = Array.from({ length: 5 }, (_, i) => "shared" + i);
  const other = shared.map(name => "other-" + name);
  for (const file of [...shared, ...other]) write(file, Buffer.alloc(900000));
  mkdirSync(join(cwd, "challenges", "second"), { recursive: true });
  const manifest = (inputs) => JSON.stringify({ ...spec, inputs: [...spec.inputs, ...inputs] });
  write("aptllm.json", manifest(shared));
  write("challenges/second/aptllm.json", manifest(other));
  const select = (...names) => write("aptllm.hosted.json", JSON.stringify(names));
  const check = () => run("check", "--hosted", "--require-workflow");
  select("default", "second");
  const path = ".github/workflows/aptllm-report.yml";
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  write(path, workflowContent(["default", "second"], [spec,spec], false, true));
  const local = run("check", "--all");
  assert.equal(local.status, 0, local.stderr);
  assert.equal(JSON.parse(local.stdout).length, 2);
  assert.match(local.stderr, /Hosted import warning.*8388608/);
  for (const result of [check(), run("setup", "--all", "--dry-run")]) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /other-shared4.*8388608.*aptllm.hosted.json/);
  }
  for (const name of ["default", "second"]) {
    select(name);
    assert.equal(run("check", "--hosted").status, 0);
  }
  select("default", "second");
  write("challenges/second/aptllm.json", manifest(shared));
  assert.equal(check().status, 0);
  const findings = "challenges/default/findings/";
  mkdirSync(join(cwd, findings), { recursive: true });
  const finding = (i) => findings + String(i).padStart(36, "0") + ".json";
  const files = ["aptllm.hosted.json", "aptllm.json", "challenges/second/aptllm.json", ...spec.inputs, ...shared];
  const used = files.reduce((n, path) => n + readFileSync(join(cwd, path)).length, 0);
  for (let i = 0; i < 3; i++) write(finding(i), "{}".padEnd(1048576));
  const last = 8388608 - used - 3 * 1048576;
  write(finding(3), "{}".padEnd(last));
  assert.equal(check().status, 0);
  write(finding(3), "{}".padEnd(last + 1));
  assert.match(check().stderr, /8388609/);
  write(finding(3), "{}");
  for (let i = 4; i < 256 - files.length; i++) write(finding(i), "{}");
  assert.equal(check().status, 0);
  write(finding(256 - files.length), "{}");
  assert.match(check().stderr, /257.*256/);
});

test("the public guide uses the generator's separate reporting step verbatim", () => {
  const docs = readFileSync(new URL("./README.md", import.meta.url), "utf8").replaceAll("\r\n", "\n");
  const guide = docs.split("## Publish from GitHub\n")[1].split("\n## ")[0];
  const block = guide.match(/```yaml\n([\s\S]*?)```/)[1];
  const workflow = workflowContent(["search"], [{ evaluate: ["node"] }], false, false, ["search"]);
  assert.equal(block, workflow.slice(workflow.indexOf("      - name: Report search")));
  assert.match(guide, /delayed reports and reruns/);
  assert.match(guide, /Withdraw results/);
});

test("the local invitation gives one baseline, language-specific advice and optional team access", t => {
  const { cwd, run } = stagedProject(t);
  const result = run("setup");
  assert.equal(result.status, 0, result.stderr);
  const text = readFileSync(join(cwd, ".github/aptllm/default.md"), "utf8");
  assert.equal(text.match(/aptllm --challenge default baseline/g).length, 1);
  assert.match(text, /aptllm-cli#install/);
  assert.doesNotMatch(text, /inline\(never\)|#\[cold\]/);
  assert.match(text, /<details>\s*<summary>Optional workspace/);
  assert(text.indexOf("failing test") < text.indexOf("aptllm_discover"));
  assert.equal(run("setup").status, 0);
});

test("a multi-challenge maintainer can add an offline invitation without replacing CI", t => {
  const {cwd, run, write, spec} = stagedProject(t);
  mkdirSync(join(cwd,"challenges/second"),{recursive:true});
  write("challenges/second/aptllm.json",JSON.stringify(spec));
  const workflow = ".github/workflows/aptllm-report.yml";
  assert.equal(run("setup","--all").status,0);
  const current = readFileSync(join(cwd,workflow),"utf8") + "# custom\n";
  write(workflow,current);
  write("README.md","Existing\n");
  const invite = (...flags) => run("--challenge","second","setup","--invite-only",...flags);
  assert.equal(invite("--dry-run").status,0);
  assert.equal(readFileSync(join(cwd,"README.md"),"utf8"),"Existing\n");
  assert.equal(invite().status,0);
  assert.equal(invite().status,0);
  assert.equal(readFileSync(join(cwd,workflow),"utf8"),current);
  const readme=readFileSync(join(cwd,"README.md"),"utf8");
  assert.equal(readme.match(/second\.svg/g).length,1);
  assert(!readme.includes("default"));
  assert.match(readFileSync(join(cwd,".github/aptllm/second.md"),"utf8"),/--challenge second baseline/);
  for (const flags of [["--no-badge"],["--manifest-only"],["--all"]])
    assert.equal(invite(...flags).status,1);
});

test("custom reporters get a manual review path without treating local checks as publishing proof", (t) => {
  const { run, cwd, write } = stagedProject(t);
  const path = ".github/workflows/aptllm-report.yml";
  const check = (...args) => run("check", "--all", ...args);
  assert.match(check("--hosted").stderr, /Choose either --all.*--hosted/);
  assert.match(check("--require-workflow").stderr, /No .*aptllm-report.yml.*setup --all --dry-run/);
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  const custom = "name: Custom measurements\non: workflow_dispatch\n";
  write(path, custom);
  const strict = check("--require-workflow");
  assert.equal(strict.status, 1);
  assert.match(strict.stderr, /generated workflows only.*custom.*manually/i);
  const local = check();
  assert.equal(local.status, 0);
  assert.equal(JSON.parse(local.stdout).length, 1);
  assert.equal(readFileSync(join(cwd, path), "utf8"), custom);
});

test("guides send contributors to actual validation gates and keep regression tests in review", t => {
  const { run, write, spec } = stagedProject(t);
  const guide = () => run("--challenge", "default", "guide");
  assert.match(guide().stdout, /aptllm --challenge default check --validate --reject FILE/);
  const plain = { ...spec };
  delete plain.validate;
  write("aptllm.json", JSON.stringify(plain));
  const local = guide();
  assert.equal(local.status, 0, local.stderr);
  assert.doesNotMatch(local.stdout, /--reject|--validate/);
  assert.match(local.stdout, /No validation command is declared/);
  assert.match(local.stdout, /regression tests.*pull request/i);
});

function delivery(responses) {
  const env = {
    GITHUB_SHA: "a".repeat(40),
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "2",
    APTLLM_CHALLENGE: "quality",
    APTLLM_BENCHMARK: "b".repeat(64),
    APTLLM_RESULT: '{"score":0}',
    APTLLM_PLATFORM_ORIGIN: "https://api.example",
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://identity.example/token",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "private-request",
  };
  let elapsed = 0;
  const waits = [],
    bodies = [],
    audiences = [];
  const clock = {
    now: () => elapsed,
    sleep: async (ms) => {
      waits.push(ms);
      elapsed += ms;
    },
  };
  const receipt = {
    benchmark: env.APTLLM_BENCHMARK,
    revision: env.GITHUB_SHA,
    score: 0,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
  };
  const request = async (url, init) => {
    assert.equal(init.redirect, "error");
    assert(init.signal instanceof AbortSignal);
    if (url.origin === "https://identity.example") {
      assert.equal(init.headers.Authorization, "Bearer private-request");
      audiences.push(url.searchParams.get("audience"));
      return Response.json({ value: "private-bearer" });
    }
    assert.equal(url.href, "https://api.example/v1/actions/results");
    assert.equal(init.headers.Authorization, "Bearer private-bearer");
    assert.equal(init.method, "POST");
    bodies.push(init.body);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (typeof next === "function")
      return next(receipt, (ms) => {
        elapsed += ms;
      });
    return next ?? Response.json(receipt);
  };
  return {
    run: () => submit(env, request, clock),
    waits,
    bodies,
    audiences,
    receipt,
    env,
  };
}

function rejected(status, code, after) {
  return Response.json(
    { code, error: "private-server-detail" },
    {
      status,
      headers: after === undefined ? {} : { "Retry-After": after },
    },
  );
}

test("delivery retries only with identical bytes, revision and identity audience", async () => {
  const d = delivery([
    rejected(409, "sync_pending", "3"),
    rejected(429, "rate_limited", "5"),
  ]);
  d.env.APTLLM_PUBLIC_CHALLENGE = "quality";
  assert.deepEqual(await d.run(), d.receipt);
  assert.deepEqual(d.waits, [3000, 5000]);
  assert.equal(d.bodies.length, 3);
  assert.equal(new Set(d.bodies).size, 1);
  assert.equal(JSON.parse(d.bodies[0]).publicPush, true);
  const hash = createHash("sha256").update(d.bodies[0]).digest("hex");
  assert.deepEqual(
    d.audiences,
    Array(3).fill("https://api.example/v1/actions/results?sha256=" + hash),
  );
});

test("delivery treats conflicts, capacity and malformed reports as final, including older hosts", async () => {
  for (const [status, code, hint] of [
    [409, "revision_mismatch", /revision/],
    [409, "benchmark_mismatch", /benchmark/],
    [409, "attempt_conflict", /attempt/],
    [409, "pr_head_unavailable", /head/],
    [409, "unsigned_revision", /signed/],
    [409, "sync_stopped", /access/],
    [409, undefined, /revision/],
    [409, "other", /revision/],
    [429, "report_capacity", /capacity/],
    [422, "invalid_measurement", /metrics/],
    [400, "invalid_report", /format/],
    [401, "invalid_identity", /identity/],
    [403, "wrong_workflow", /default branch/],
    [403, "sync_pending", /repository/],
  ]) {
    const d = delivery([rejected(status, code, "1")]);
    await assert.rejects(
      d.run(),
      (e) => hint.test(e.message) && !e.message.includes("private-"),
    );
    assert.equal(d.bodies.length, 1);
    assert.deepEqual(d.waits, []);
  }
  const legacy = delivery([rejected(429)]);
  await assert.rejects(legacy.run(), /capacity/);
  assert.deepEqual(legacy.waits, []);
});

test("delivery respects attempt, deadline and server delay limits", async () => {
  const d = delivery(
    Array.from({ length: 3 }, () => rejected(409, "sync_busy", "3")),
  );
  await assert.rejects(d.run(), /sync/);
  assert.deepEqual(d.waits, [3000, 3000]);
  assert.equal(d.bodies.length, 3);
  for (const after of [undefined, "120", "invalid", "-5", "0.1"]) {
    const stalled = delivery([rejected(409, "sync_pending", after)]);
    await assert.rejects(stalled.run(), /sync/);
    assert.deepEqual(stalled.waits, []);
  }
  const slow = delivery([
    (_, advance) => {
      advance(62500);
      return rejected(503, undefined, "4");
    },
  ]);
  await assert.rejects(slow.run(), /unavailable/);
  assert.deepEqual(slow.waits, []);
});

test("delivery can recover from a lost acknowledgment and temporary gateway failures", async () => {
  const reset = new TypeError("private-network-detail", {
    cause: { code: "ECONNRESET" },
  });
  const d = delivery([reset, new Response("private-html", { status: 502 })]);
  assert.deepEqual(await d.run(), d.receipt);
  assert.equal(d.waits.length, 2);
  assert.equal(new Set(d.bodies).size, 1);
  const unknown = delivery([new TypeError("private-network-detail")]);
  await assert.rejects(unknown.run(), (e) => !e.message.includes("private-"));
  assert.deepEqual(unknown.waits, []);
});

test("delivery requires a matching receipt and preserves an ineligible score", async () => {
  for (const patch of [
    { benchmark: "a".repeat(64) },
    { revision: "c".repeat(40) },
    { run: "321" },
    { attempt: "1" },
    { score: undefined },
    { score: "private-server-detail" },
  ]) {
    const d = delivery([(r) => Response.json({ ...r, ...patch })]);
    await assert.rejects(d.run(), /receipt/);
    assert.deepEqual(d.waits, []);
  }
  const d = delivery([(r) => Response.json({ ...r, score: null })]);
  assert.equal((await d.run()).score, null);
});

test("delivery rejects oversized receipts and mismatched pull request heads", async () => {
  const extra = delivery([
    (r) => Response.json({ ...r, padding: "a".repeat(262144) }),
  ]);
  await assert.rejects(extra.run(), /receipt/);
  const pr = delivery([
    (r) =>
      Response.json({ ...r, pullRequest: { number: 1, head: "e".repeat(40) } }),
  ]);
  pr.env.APTLLM_PR_NUMBER = "1";
  pr.env.APTLLM_PR_HEAD = "d".repeat(40);
  await assert.rejects(pr.run(), /receipt/);
  assert.deepEqual(pr.waits, []);
});

test("delivery applies a timeout to both requests and stops at identity errors", async () => {
  for (const status of [401, 403, 503]) {
    const d = delivery([]);
    let calls = 0;
    const wait = [];
    const send = async (url, { signal }) => {
      assert.equal(url.origin, "https://identity.example");
      assert(signal instanceof AbortSignal);
      calls++;
      return rejected(status, undefined, "3");
    };
    await assert.rejects(
      submit(d.env, send, {
        now: () => 0,
        sleep: async (ms) => {
          wait.push(ms);
        },
      }),
      (e) => /identity/.test(e.message) && !e.message.includes("private-"),
    );
    assert.equal(calls, status === 503 ? 3 : 1);
    assert.deepEqual(wait, status === 503 ? [3000, 3000] : []);
  }
});

test("updating a generated workflow changes only the two reviewed pins", (t) => {
  const { run, cwd, write, spec } = stagedProject(t);
  const before = "cc618ebb5e8263656eace9076e7e0b882a9be758";
  const path = ".github/workflows/aptllm-report.yml";
  const read = () => readFileSync(join(cwd, path), "utf8");
  const upgrade = (...args) => run("setup", "--all", "--update-pins", ...args);
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  assert.equal(upgrade().status, 1);
  assert.equal(existsSync(join(cwd, path)), false);
  for (const [manual, selected, end] of [
    [true, [], "\n"], [false, [], "\r\n"], [false, ["default"], "\n"],
  ]) {
    const next = workflowContent(["default"], [spec], manual, false, selected).replaceAll("\n", end);
    const original = next.replaceAll(validationPin, before);
    write(path, original);
    const check = run("check", "--all", "--require-workflow");
    assert.equal(check.status, 0, check.stderr);
    assert.match(check.stderr, /--update-pins/);
    const preview = upgrade("--dry-run");
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, new RegExp(validationPin));
    assert.match(preview.stdout, new RegExp(before));
    assert.equal(read(), original);
    assert.equal(upgrade().status, 0);
    assert.equal(read(), next);
    assert.equal(upgrade().status, 0);
    assert.equal(read(), next);
  }
});

test("pin updates leave names, triggers and selection intact and refuse custom steps", (t) => {
  const { run, cwd, write, spec } = stagedProject(t);
  const previous = "cc618ebb5e8263656eace9076e7e0b882a9be758";
  const path = ".github/workflows/aptllm-report.yml";
  const read = () => readFileSync(join(cwd, path), "utf8");
  const upgrade = (...args) => run("setup", "--all", "--update-pins", ...args);
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  const generated = workflowContent(["default"], [spec], true).replaceAll(validationPin, previous);
  write(path, generated);
  for (const flags of [["--enable-push"], ["--private"], ["--public", "default"]]) {
    assert.equal(upgrade(...flags).status, 1);
    assert.equal(read(), generated);
  }
  assert.equal(run("setup", "--all", "--enable-push").status, 1);
  assert.equal(read(), generated);
  for (const custom of [
    generated.replace("contents: read", "contents: write"),
    generated.replace(previous, validationPin),
    generated.replaceAll(previous, "d".repeat(40)),
    generated.replace("workflow_dispatch:", "workflow_dispatch:\n  schedule:"),
    generated.replace("\n", "\r\n"),
    generated + "# project notes\n",
  ]) {
    write(path, custom);
    assert.equal(upgrade().status, 1);
    assert.equal(read(), custom);
  }
  write(path, generated);
  mkdirSync(join(cwd, "challenges/new"), { recursive: true });
  write("challenges/new/aptllm.json", JSON.stringify(spec));
  for (const hosted of [false, true]) {
    if (hosted) write("aptllm.hosted.json", '["default"]');
    write(path, generated);
    const paired = generated.replaceAll(previous, validationPin);
    const updated = upgrade();
    assert.equal(updated.status, 0, updated.stderr);
    assert.match(updated.stdout, /--reconcile --dry-run/);
    assert.equal(read(), paired);
    assert.equal(run("check", "--all", "--require-workflow").status, 1);
  }
});

test("invitations protect all benchmarks, including local-only and shared inputs", t => {
  const {cwd, run, spec, write} = stagedProject(t);
  mkdirSync(join(cwd, "challenges/second"), {recursive:true});
  write("challenges/second/aptllm.json", JSON.stringify(spec));
  write("README.md", "Benchmark data\n");
  write("shared.json", JSON.stringify(["README.md"]));
  const invite = (...args) => run("--challenge", "second", "setup", "--invite-only", ...args);
  const workflow = ".github/workflows/aptllm-report.yml";
  assert.equal(run("setup", "--all", "--enable-push", "--public", "default").status, 0);
  const read = path => readFileSync(join(cwd, path), "utf8");
  const old = read(workflow);
  const check = () => {
    const result = run("check", "--all", "--require-workflow");
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  write("aptllm.json", JSON.stringify({...spec, inputs:[...spec.inputs, "README.md"]}));
  const before = check();
  for (const flags of [["--dry-run"], []]) {
    const result = invite(...flags);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /README.md.*default/);
    assert.match(result.stderr, /aptllm --challenge second guide/);
    assert.equal(existsSync(join(cwd, ".github/aptllm")), false);
    assert.equal(read("README.md"), "Benchmark data\n");
    assert.equal(read(workflow), old);
    assert.equal(check(), before);
  }
  const guide = run("--challenge", "second", "guide");
  assert.equal(guide.status, 0, guide.stderr);
  assert.match(guide.stdout, /--challenge second baseline/);
  write("aptllm.hosted.json", '["second"]');
  for (const change of [
    {inputs: {shared: "shared.json", extra: spec.inputs}},
    {inputs: {shared: "shared.json", extra: ["score.mjs"]}},
    {solution: "README.md"},
    {evaluate: {command: spec.evaluate, editable: ["readme.MD"]}},
    {inputs: [".github/aptllm/second.svg"]},
    {inputs: [".github/aptllm/second.md"]},
    {proposalInputs: ["README.md"]},
  ]) {
    write("aptllm.json", JSON.stringify({...spec, ...change}));
    const result = invite();
    assert.equal(result.status, 1);
    assert.match(result.stderr, /default/);
    assert.equal(existsSync(join(cwd, ".github/aptllm")), false);
    assert.equal(read("README.md"), "Benchmark data\n");
  }
  write("shared.json", "not a list");
  write("aptllm.json", JSON.stringify({...spec, inputs: {shared: "shared.json"}}));
  assert.match(invite().stderr, /default/);
  write("aptllm.json", JSON.stringify(spec));
  assert.equal(invite().status, 0);
  assert.equal(invite().status, 0);
});

test("invitations preserve confirmation files across the whole repository", t => {
  const {cwd, run, write, spec} = stagedProject(t);
  const held = path => ({...spec, confirmation: {flag: "--confirm", inputs: [path]}});
  mkdirSync(join(cwd, "challenges/second"), {recursive:true});
  write("README.md", "Held out\r\n");
  write("aptllm.hosted.json", '["second"]');
  const second = "challenges/second/aptllm.json";
  const invite = (...args) => run("--challenge", "second", "setup", "--invite-only", ...args);
  for (const [owner, path] of [
    ["second", "README.md"], ["default", "readme.MD"],
    ["second", ".github/aptllm/second.md"], ["default", ".github/aptllm/second.svg"],
  ]) {
    write("aptllm.json", JSON.stringify(owner === "default" ? held(path) : spec));
    write(second, JSON.stringify(owner === "second" ? held(path) : spec));
    for (const flags of [["--dry-run"], []]) {
      const result = invite(...flags);
      assert.equal(result.status, 1);
      assert.match(result.stderr, new RegExp("is benchmark data for " + owner));
      assert.match(result.stderr, /No files changed.*aptllm --challenge second guide/);
      assert.equal(existsSync(join(cwd, ".github")), false);
      assert.equal(readFileSync(join(cwd, "README.md"), "utf8"), "Held out\r\n");
    }
    assert.equal(run("--challenge", "second", "guide").status, 0);
  }
  // No need to fetch a different challenge's private test set for an invitation.
  write("aptllm.json", JSON.stringify(held("unavailable.txt")));
  const result = invite();
  assert.equal(result.status, 0, result.stderr);
});

test("setup checks confirmation inputs before creating manifests or changing CI", t => {
  const {cwd, run, write, spec} = stagedProject(t);
  const protect = inputs => write("aptllm.json", JSON.stringify({
    ...spec, confirmation: {flag: "--confirmation", inputs},
  }));
  const path = ".github/workflows/aptllm-report.yml";
  const manifest = "challenges/new/aptllm.json";
  protect([manifest, path]);
  const add = run("--challenge", "new", "setup", "cost.txt", "score.mjs", "min", "--manifest-only");
  assert.equal(add.status, 1);
  assert.match(add.stderr, /aptllm.json is benchmark data for default/);
  assert.equal(existsSync(join(cwd, manifest)), false);
  assert.match(run("setup", "--all", "--dry-run").stderr, /aptllm-report.yml is benchmark data/);
  assert.equal(run("setup", "--all").status, 1);
  assert.equal(existsSync(join(cwd, path)), false);
  mkdirSync(join(cwd, ".github/workflows"), {recursive:true});
  const old = workflowContent(["default"], [spec], true, false)
    .replaceAll(validationPin, "cc618ebb5e8263656eace9076e7e0b882a9be758");
  write(path, old);
  assert.match(run("setup", "--all", "--update-pins").stderr, /aptllm-report.yml is benchmark data/);
  assert.equal(readFileSync(join(cwd, path), "utf8"), old);
});

test("an unreadable confirmation path list stops setup before any changes", t => {
  const {cwd, run, write, spec} = stagedProject(t);
  for (const inputs of ["README.md", ["private/../secret.txt"], [null]]) {
    write("aptllm.json", JSON.stringify({...spec, confirmation:{flag:"--confirm", inputs}}));
    const result = run("setup", "--invite-only");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /confirmation inputs.*default.*No files changed/);
    assert.doesNotMatch(result.stderr, /secret.txt/);
    assert.equal(existsSync(join(cwd, ".github")), false);
    assert.equal(existsSync(join(cwd, "README.md")), false);
  }
});

test("setup protects new manifests and workflow changes before writing any output", t => {
  const {cwd, run, write, spec} = stagedProject(t);
  const path = ".github/workflows/aptllm-report.yml";
  const manifest = "challenges/new/aptllm.json";
  const setup = (...flags) => run("setup", "--all", ...flags);
  write("aptllm.json", JSON.stringify({...spec, inputs:[...spec.inputs,manifest]}));
  const add = run("--challenge","new","setup","cost.txt","score.mjs","min","--manifest-only");
  assert.equal(add.status, 1);
  assert.match(add.stderr, /default/);
  assert.equal(existsSync(join(cwd, manifest)), false);
  write("aptllm.json", JSON.stringify(spec));
  mkdirSync(join(cwd, "challenges/local"), {recursive:true});
  write("challenges/local/aptllm.json", JSON.stringify({...spec, inputs:[path]}));
  write("aptllm.hosted.json", '["default"]');
  assert.match(setup("--dry-run").stderr, /aptllm-report.yml.*local/);
  assert.equal(setup().status, 1);
  assert.equal(existsSync(join(cwd, path)), false);
  assert.equal(run("setup").status, 1);
  assert.equal(existsSync(join(cwd, "README.md")), false);
  mkdirSync(join(cwd, ".github/workflows"), {recursive:true});
  const current = workflowContent(["default"], [spec], true, true);
  write(path, current);
  assert.equal(setup().status, 0); // No proposed writes.
  assert.equal(setup("--enable-push").status, 1);
  const old = current.replaceAll(validationPin, "cc618ebb5e8263656eace9076e7e0b882a9be758");
  write(path, old);
  assert.equal(setup("--update-pins").status, 1);
  assert.equal(readFileSync(join(cwd, path), "utf8"), old);
});

test("publication previews name every challenge that will stop sending public updates", t => {
  const {cwd, run, write, spec} = stagedProject(t);
  mkdirSync(join(cwd, "challenges/second"), {recursive:true});
  write("challenges/second/aptllm.json", JSON.stringify(spec));
  const setup = (...args) => run("setup", "--all", ...args);
  assert.equal(setup("--enable-push","--public","default","--public","second").status,0);
  const preview = (...args) => setup(...args,"--dry-run").stdout;
  assert.match(preview("--public","second"), /Public updates stop for default\./);
  assert.match(preview("--private"), /Public updates stop for default, second\./);
  assert.doesNotMatch(preview("--public","default","--public","second"), /Public updates stop/);
  assert.equal(run("check","--all","--require-workflow").status,0);
});

for (const visibility of ["private", "designated"]) {
  test("hosted workflow inputs match the selection in both directions for " + visibility + " jobs", t => {
    const { cwd, run, write, env } = stagedProject(t);
    const file = ".github/workflows/aptllm-report.yml";
    const read = () => readFileSync(join(cwd, file), "utf8");
    const check = (...flags) => run("check", "--all", ...flags);
    const reconcile = (...flags) => run("setup", "--all", "--reconcile", ...flags);
    const names = visibility === "private" ? ["--private"] : ["--enable-push", "--public", "default"];
    write("aptllm.hosted.json", '["default"]');
    assert.equal(run("setup", "--all", ...names).status, 0);
    const initial = read();
    assert.equal(check("--require-workflow").status, 0);
    rmSync(join(cwd, "aptllm.hosted.json"));
    env.INPUT_HOSTED = "true";
    env.GITHUB_OUTPUT = join(cwd, "out");
    assert.equal(run("action").status, 1);
    assert(!existsSync(env.GITHUB_OUTPUT));
    const advice = check();
    assert.equal(advice.status, 0);
    assert.equal(JSON.parse(advice.stdout).length, 1);
    assert.match(advice.stderr, /default.*aptllm\.hosted\.json.*--reconcile/);
    const strict = check("--require-workflow");
    assert.equal(strict.status, 1);
    assert.match(strict.stderr, /default.*aptllm\.hosted\.json.*--reconcile/);
    assert.equal(check("--report-only","default","--require-workflow").status, 1);
    const preview = reconcile("--dry-run");
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /^- +hosted: "true"/m);
    assert.equal(read(), initial);
    assert.equal(reconcile().status, 0);
    assert.equal(read(), initial.replace('          hosted: "true"\n', ""));
    assert.equal(check("--require-workflow").status, 0);
    delete env.INPUT_HOSTED;
    assert.equal(run("action").status, 0);
    assert.match(readFileSync(env.GITHUB_OUTPUT, "utf8"), /score=7/);
    write("aptllm.hosted.json", '["default"]');
    for (const flag of ["--all", "--hosted"]) {
      const result = run("check", flag, "--require-workflow");
      assert.equal(result.status, 1);
      assert.match(result.stderr, /default.*hosted.*--reconcile/i);
    }
    assert.equal(reconcile().status, 0);
    assert.equal(read(), initial);
    assert.equal(check("--require-workflow").status, 0);
  });
}

test("pin-only updates leave a newly added challenge for a separate scope preview", t => {
  const { cwd, run, write, spec } = stagedProject(t);
  const path = ".github/workflows/aptllm-report.yml";
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  mkdirSync(join(cwd, "challenges/two"), { recursive: true });
  const added = JSON.stringify({ ...spec, evaluate: ["bun", "score.mjs"] });
  write("challenges/two/aptllm.json", added);
  const oldPin = "cc618ebb5e8263656eace9076e7e0b882a9be758";
  const setup = (...args) => run("setup", "--all", ...args);
  for (const [manual, selected] of [[true, []], [false, ["default"]]]) {
    const paired = workflowContent(["default"], [spec], manual, false, selected).replaceAll("\n","\r\n");
    const original = paired.replaceAll(validationPin, oldPin);
    write(path, original);
    const read = () => readFileSync(join(cwd, path), "utf8");
    const publish = (...args) => setup("--enable-push", "--public", "two", ...args);
    assert.match(publish("--dry-run").stderr, /--update-pins/);
    const preview = setup("--update-pins", "--dry-run");
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /Challenges: default\n/);
    assert.match(preview.stdout, /--reconcile --dry-run/);
    assert.doesNotMatch(preview.stdout, /Measure two|Report two|Public updates stop/);
    assert.equal(read(), original);
    assert.equal(setup("--update-pins").status, 0);
    assert.equal(read(), paired);
    assert.equal(run("check", "--all", "--require-workflow").status, 1);
    const scope = setup("--reconcile", "--dry-run");
    assert.equal(scope.status, 0, scope.stderr);
    assert.match(scope.stdout, /Measure two/);
    assert.match(scope.stdout, /setup-bun/);
    assert.doesNotMatch(scope.stdout, /Public updates stop/);
    const next = publish("--dry-run");
    assert.equal(next.status, 0, next.stderr);
    if (!manual) assert.match(next.stdout, /Public updates stop for default\./);
    assert.equal(read(), paired);
    assert.equal(publish().status, 0);
    assert.deepEqual(read().match(/APTLLM_PUBLIC_CHALLENGE: ".+"/g), ['APTLLM_PUBLIC_CHALLENGE: "two"']);
    assert.equal(readFileSync(join(cwd, "challenges/two/aptllm.json"), "utf8"), added);
    assert.equal(run("check", "--all", "--require-workflow").status, 0);
  }
});

test("the report job budgets for all 32 senders and summarizes pending names", async () => {
  const names = Array.from({length: 32}, (_,i) => "trial-" + i);
  const yaml = workflowContent(names, [{ evaluate: ["node"] }], false, true, [names.at(-1)]);
  const [measure, report] = yaml.split("\n  report:\n");
  assert(!measure.includes("id-token: write"));
  const budget = Number(report.match(/^    timeout-minutes: (\d+)$/m)[1]) * 60;
  let elapsed = 0;
  for (const name of names) {
    const d = delivery([rejected(503, undefined, "10")]);
    d.env.APTLLM_CHALLENGE = name;
    if (name === names.at(-1)) d.env.APTLLM_PUBLIC_CHALLENGE = name;
    await d.run();
    assert.deepEqual(d.waits, [10000]);
    assert.equal(d.bodies.length, 2);
    assert.equal(JSON.parse(d.bodies[1]).publicPush, name === names.at(-1) ? true : undefined);
    elapsed += d.waits[0]/1000;
  }
  assert.equal(elapsed, 320);
  assert(budget > elapsed, "retry sleeps alone exceed the job timeout");
  assert.match(report, /GITHUB_STEP_SUMMARY/);
  assert.match(report, /pending/i);
  assert(!report.includes("needs.evaluate.outputs.result32"));
  assert.equal(report.match(/APTLLM_PUBLIC_CHALLENGE/g).length, 1);
});

test("pin preview highlights only changed refs even across many unchanged lines", t => {
  const {cwd, run, spec, write} = stagedProject(t);
  const path = ".github/workflows/aptllm-report.yml";
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  const old = "cc618ebb5e8263656eace9076e7e0b882a9be758";
  const next = workflowContent(["default"], [spec], true);
  write(path, next.replaceAll(validationPin, old));
  const result = run("setup", "--all", "--update-pins", "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  const changed = result.stdout.split("\n").filter(line => /^[+-] /.test(line));
  assert.equal(changed.length, 4);
  assert(changed.every(line => line.endsWith(line[0] === "+" ? validationPin : old)));
});

test("reconciliation preserves manual triggers and refuses custom or ambiguous edits", t => {
  const { cwd, write, spec, run } = stagedProject(t);
  const path = ".github/workflows/aptllm-report.yml";
  const reconcile = (...flags) => run("setup", "--all", "--reconcile", ...flags);
  const read = () => readFileSync(join(cwd, path), "utf8");
  assert.equal(reconcile().status, 1);
  assert(!existsSync(join(cwd, path)));
  mkdirSync(join(cwd, ".github/workflows"), {recursive:true});
  mkdirSync(join(cwd, "challenges/two"), {recursive:true});
  write("challenges/two/aptllm.json", JSON.stringify(spec));
  const initial = workflowContent(["default"], [spec], true);
  for (const custom of [initial + "# customized\n", initial.replace("contents: read", "contents: write"),
    initial.replace("\n","\r\n"), initial.replace("workflow_dispatch:", "workflow_dispatch:\n  push:")]) {
    write(path, custom);
    assert.equal(reconcile().status, 1);
    assert.equal(read(), custom);
  }
  write(path, initial);
  for (const flag of ["--enable-push", "--private", "--update-pins", "--public=two"]) {
    assert.equal(reconcile(flag).status, 1);
    assert.equal(read(), initial);
  }
  assert.equal(reconcile().status, 0);
  assert.equal(read(), workflowContent(["default","two"], [spec,spec], true));
  assert.doesNotMatch(read(), /APTLLM_PUBLIC_CHALLENGE|^  push:/m);
  assert.match(reconcile("--dry-run").stdout, /No workflow changes/);
  write(path, workflowContent(["default","two"], [spec,spec], false, false, ["default","two"]));
  write("aptllm.hosted.json", '["two"]');
  assert.match(reconcile("--dry-run").stdout, /Public updates stop for default\./);
  assert.equal(reconcile().status, 0);
  assert.equal(read(), workflowContent(["two"], [spec], false, true, ["two"]));
});

test("the delivery budget covers setup, every sender and summary with failed or skipped steps", () => {
  for (const size of [2, 8, 32]) {
    const names = Array.from({length: size}, (_, i) => "task-" + i);
    const report = workflowContent(names, [{evaluate:["node"]}]).split("\n  report:\n")[1];
    const minutes = Number(report.match(/^    timeout-minutes: (\d+)/m)[1]);
    const setup = [...report.matchAll(/^        timeout-minutes: (\d+)/gm)].map(m => Number(m[1]));
    assert.equal(setup.length, 2);
    const senders = [...report.matchAll(/run: timeout --kill-after=(\d+)s (\d+)s node kit\/aptllm-report\.ts/g)];
    assert.equal(senders.length, size);
    assert(senders.every(m => Number(m[2]) > 65));
    const bound = setup.reduce((sum, n) => sum + n * 60, 0) +
      senders.reduce((sum, m) => sum + Number(m[1]) + Number(m[2]), 0);
    assert(minutes * 60 >= bound + 60);
    assert(minutes <= 45);
    const summary = report.split("      - name: Check report delivery\n")[1];
    assert.match(summary, /if: \$\{\{ !cancelled\(\) \}\}/);
    assert.doesNotMatch(summary, /APTLLM_RESULT|needs\.evaluate\.outputs|ACTIONS_ID_TOKEN|Authorization/);
    for (const [i, name] of names.entries()) {
      assert.equal(report.split("        id: r" + i + "\n").length, 2);
      assert(summary.includes("**" + name + "** — ${{ steps.r" + i + ".outcome == 'success' && 'confirmed' || 'pending' }}"));
    }
  }
  assert.throws(() => workflowContent(["ok","$(date)"], [{evaluate:["node"]}]));
});

test("a challenge brief describes a bounded tuning task without copying commands or reading the network", t => {
  const { cwd, spec, write, run, ok } = stagedProject(t);
  mkdirSync(join(cwd,"challenges/workers"),{recursive:true});
  const manifest = "challenges/workers/aptllm.json";
  write("point.json","[3]");
  const c = {...spec,solution:"point.json",bounds:[[1,4,1]],propose:["private-tool","private-argument"],
    confirmation:{flag:"--confirm",guards:[{metric:"time",direction:"min"}]},validate:["not-installed","private-gate"]};
  const plan = () => ok("--challenge","workers","guide","--json");
  write(manifest,JSON.stringify(c));
  const advice = plan();
  assert.equal(advice.mode,"tuning");
  assert.equal(advice.benchmark,ok("--challenge","workers","check").benchmark);
  assert.deepEqual(advice.editable,["point.json"]);
  assert.equal(advice.timeoutMs,5000);
  assert.equal(advice.validation,"declared");
  assert.equal(advice.confirmation.flag,"--confirm");
  assert.deepEqual(advice.confirmation.guards,["time"]);
  assert.deepEqual(advice.runners, {bun:"use-cli",rust:"use-cli"});
  assert.match(advice.prerequisites,/mandatory validation/i);
  const message=run("--challenge","workers","guide");
  assert.match(message.stdout,/numeric policy/i);
  assert.match(message.stdout,/confirmation/i);
  assert.doesNotMatch(message.stdout,/Reproduce the problem with a failing test|Start with a failing test/);
  assert.doesNotMatch(message.stdout + JSON.stringify(advice),/private-tool|private-argument|private-gate/);
  assert.equal(existsSync(join(cwd,".aptllm")),false);
  assert.match(message.stdout,/mandatory validation/i);
  assert.doesNotMatch(message.stdout,/paired search/);
  delete c.validate;
  write(manifest,JSON.stringify(c));
  assert.deepEqual(plan().runners,{bun:"paired",rust:"paired"});
  assert.match(run("--challenge","workers","guide").stdout,/paired search/);
  c.seeds=[1,2];
  c.criteria=[{name:"count",direction:"min",weight:1}];
  write(manifest,JSON.stringify(c));
  assert.deepEqual(plan().runners,{bun:"use-cli",rust:"use-cli"});
  delete c.seeds;
  delete c.criteria;
  c.evaluate={command:spec.evaluate};
  write(manifest,JSON.stringify(c));
  assert.deepEqual(plan().runners,{bun:"use-cli",rust:"use-cli"});
  c.evaluate=spec.evaluate;
  c.confirmation.flag="--unsupported";
  write(manifest,JSON.stringify(c));
  assert.notEqual(plan().runners.bun,"paired");
  assert.equal(plan().runners.rust,"use-cli");
});

test("project proposers cannot hide mandatory validation behind development-only guidance", (t) => {
  const {spec,save,run,ok} = stagedProject(t);
  spec.propose = ["proposal-should-never-start"];
  save();
  const brief = ok("guide", "--json");
  assert.equal(brief.validation, "declared");
  assert.deepEqual(brief.runners, {bun:"use-cli",rust:"use-cli"});
  const guide = run("guide").stdout;
  assert.match(guide, /mandatory validation/i);
  assert.match(guide, /check --validate/);
  assert.doesNotMatch(guide, /development only|proposal-should-never-start/);
  delete spec.validate;
  save();
  assert.deepEqual(ok("guide","--json").runners, {bun:"development",rust:"use-cli"});
});

test("an accepted score is an optional local check under the exact measured rules", t=>{
  const {write,spec,save,ok,run} = stagedProject(t);
  const args = limit => ["--challenge","default","baseline","--expect-benchmark",ok("check").benchmark,"--guard-score",limit];
  const pin = args("7");
  assert.deepEqual(ok(...pin).scoreGuard, {scope:"development",limit:7,comparison:"<=",passed:true});
  write("cost.txt","6");
  assert.equal(ok(...pin).scoreGuard.passed,true);
  write("cost.txt","8");
  const regression = run(...pin);
  assert.equal(regression.status,1);
  assert.match(regression.stderr,/score guard failed/i);
  assert.equal(JSON.parse(regression.stdout).score,8);
  assert.equal(JSON.parse(regression.stdout).scoreGuard.passed,false);
  assert.equal(ok("baseline").scoreGuard,undefined);
  write("cost.txt","2");
  const invalid = run(...pin);
  assert.equal(invalid.status,1);
  assert.match(invalid.stderr,/Validation failed/);
  assert.equal(invalid.stdout,"");
  spec.direction="max";
  save();
  assert.match(run(...pin).stderr,/benchmark changed/i);
  write("cost.txt","7");
  assert.deepEqual(ok(...args("7e0")).scoreGuard, {scope:"development",limit:7,comparison:">=",passed:true});
  assert.equal(run(...args("7.001")).status,1);
  assert.equal(ok(...args("-1")).scoreGuard.passed,true);
  assert.equal(ok(...args("0")).scoreGuard.passed,true);
  for(const invalid of ["1.2x","NaN","1e309","", "Infinity","0x10","1e-9999","--help"]) {
    assert.notEqual(run(...args(invalid)).status,0);
  }
  assert.notEqual(run(...args("1"),"--guard-score","2").status,0);
  assert.notEqual(run("baseline","--guard-score","7").status,0);
  assert.notEqual(run("--challenge","default","baseline","--guard-score","7").status,0);
  assert.notEqual(run("--challenge","default","check","--guard-score","7").status,0);
});

test("a reviewed guide keeps the expected benchmark in every next step and the agent request", t => {
  const { run, ok } = stagedProject(t);
  const hash = ok("check").benchmark;
  const prefix = "aptllm --challenge default --expect-benchmark " + hash;
  const guide = run("--challenge", "default", "guide", "--expect-benchmark=" + hash);
  assert.equal(guide.status, 0, guide.stderr);
  for (const step of ["check`", "check --validate`", "check --validate --reject FILE",
                      "baseline", "compare --base HEAD --repeat 3 --progress --dry-run"]) {
    assert.ok(guide.stdout.includes(prefix + " " + step), step);
  }
  assert.doesNotMatch(guide.stdout, /aptllm --challenge default (?!--expect-benchmark )/);
  const handoff = guide.stdout.split("\n").find(line => line.startsWith("> Read "));
  assert.ok(handoff.includes(prefix));
  assert.match(handoff, /stop if the benchmark changes/i);
  const discovery = run("guide");
  assert.equal(discovery.status, 0, discovery.stderr);
  assert.ok(guide.stdout.includes("Matched benchmark fingerprint · `" + hash + "`"));
  assert.equal(discovery.stdout, run("--challenge", "default", "guide").stdout);
  assert.ok(!discovery.stdout.includes(hash));
  assert.doesNotMatch(discovery.stdout, /--expect-benchmark/);
  assert.deepEqual(ok(...prefix.split(" ").slice(1), "guide", "--json"), ok("guide", "--json"));
});

test("a pinned contributor command stops before executing changed rules", t=>{
  const { cwd, write, run, ok }=stagedProject(t);
  const hash=ok("check").benchmark;
  const pin=["--challenge","default","--expect-benchmark",hash];
  assert.equal(ok(...pin,"baseline").score,7);
  assert.equal(ok(...pin,"compare","--base","HEAD","--dry-run").identical,true);
  assert.equal(ok(...pin,"guide","--json").benchmark,hash);
  const marker=join(cwd,"ran");
  write("test.mjs",'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(marker)+',"ran");');
  for(const args of [["check"],["check","--validate"],["check","--validate","--reject","cost.txt"],["baseline"],["guide"],["guide","--json"],["compare","--base","HEAD"]]){
    const p=run(...pin,...args);
    assert.notEqual(p.status,0);
    assert.match(p.stderr,/benchmark changed/i);
  }
  assert.equal(existsSync(marker),false);
  for(const args of [["check","--all"],["action"],["setup"],["compare","--base","HEAD","--base-evaluator","score.mjs=score.mjs"]]){
    assert.notEqual(run(...pin,...args).status,0);
  }
  assert.notEqual(run("baseline","--all","--expect-benchmark",hash).status,0);
  assert.notEqual(run(...pin,"baseline","--expect-benchmark",hash).status,0);
  assert.notEqual(run("baseline","--challenge","default","--expect-benchmark","not-a-pin").status,0);
});

test("try and setup keep selected editable files out of the fixed input set", (t) => {
  const { cwd, write, run, ok, commit } = stagedProject(t);
  mkdirSync(join(cwd, "src"));
  write("src/extra value.txt", "3");
  write("src/fixed.txt", "2");
  write("src/limit.txt", "11");
  write("score.mjs", `import {readFileSync as read} from "node:fs";
    const n = name => Number(read(name));
    console.log(JSON.stringify({score:n("cost.txt")+n("src/extra value.txt")+n("src/fixed.txt")+n("src/limit.txt")}));`);
  write("test.mjs", `import {readFileSync as read} from "node:fs";
    if (Number(read("src/extra value.txt"))<2) {
      console.log('{"rejected":true}'); process.exitCode=1;
    }`);
  write("control.txt", "0");
  commit();
  const scope = ["--challenge","package"];
  const inputs = ["cost.txt","min","test.mjs","score.mjs","--command",'["node","score.mjs"]',
    "--editable","./src/limit.txt","--include","src","--editable","src/extra value.txt",
    "--validate",'["node","test.mjs"]'];
  const trial = ok(...scope,"try",...inputs);
  assert.equal(trial.provisional,true);
  assert.equal(trial.score,23);
  assert.equal(trial.validation,"passed");
  const manifest = join(cwd,"challenges/package/aptllm.json");
  const preview = run(...scope,"setup",...inputs,"--dry-run");
  assert.equal(preview.status,0,preview.stderr);
  assert.match(preview.stdout,/"editable"/);
  assert.match(preview.stdout,/src\/extra value\.txt/);
  assert.equal(existsSync(manifest),false);
  const applied = run(...scope,"setup",...inputs);
  assert.equal(applied.status,0,applied.stderr);
  const plan = JSON.parse(readFileSync(manifest));
  assert.deepEqual(plan.inputs,["test.mjs","score.mjs","src/fixed.txt"]);
  assert.deepEqual(plan.evaluate,{ command:["node","score.mjs"],editable:["src/limit.txt","src/extra value.txt"] });
  assert.equal(plan.timeoutMs,30000);
  const pin = ["--expect-benchmark",trial.benchmark];
  const checked = ok(...scope,"check",...pin,"--reject-for","src/extra value.txt","control.txt");
  assert.equal(checked.rejected,1);
  assert.deepEqual(checked.editable,[plan.solution,...plan.evaluate.editable]);
  assert.equal(ok(...scope,"baseline",...pin).score,trial.score);
  assert.equal(run(...scope,"setup",...inputs).status,0);
  assert.match(readFileSync(join(cwd,".github/aptllm/package.md"),"utf8"),/src\/limit\.txt/);
  commit();
  write("src/extra value.txt","2");
  const result = ok(...scope,"compare",...pin,"--base","HEAD");
  assert.equal(result.identical,false);
  assert.equal(result.counts.improved,1);
  assert.equal(result.pairs[0].delta,-1);
  write("src/fixed.txt","0");
  assert.notEqual(run(...scope,"baseline",...pin).status,0);
});

test("automatic evaluator profiles preserve commands and compiler timeouts with extra editables", t => {
  const { cwd, write, run, ok }=stagedProject(t);
  write("part.txt","9");
  write("benchmark.rs","fn main(){}");
  const args=["--challenge","pair","setup","cost.txt","benchmark.rs","min","--manifest-only"];
  const made=run(...args,"--editable","part.txt");
  assert.equal(made.status,0,made.stderr);
  const manifest=JSON.parse(readFileSync(join(cwd,"challenges/pair/aptllm.json")));
  assert.equal(manifest.timeoutMs,120000);
  assert.deepEqual(manifest.inputs,["benchmark.rs"]);
  assert.deepEqual(manifest.evaluate.editable,["part.txt"]);
  assert.equal(manifest.evaluate.command[0],"bash");
  assert.match(manifest.evaluate.command[2],/rustc/);
  const trial=ok("try","cost.txt","score.mjs","min","--editable","part.txt");
  assert.equal(trial.score,7);
  assert.equal(trial.provisional,true);
  assert.match(run("try","--help").stdout,/--editable/);
  assert.match(run("setup","--help").stdout,/--editable/);
});

test("secondary editables never replace a fixed input, existing manifest or reserved setup output", t => {
  const { cwd, write, run }=stagedProject(t);
  write("part.txt","9");
  write("README.md","Keep this chapter.\n");
  const before=readFileSync(join(cwd,"aptllm.json"));
  const common=["--challenge","pair","setup","cost.txt","score.mjs","min"];
  for (const invalid of [
    ["--editable","cost.txt"],
    ["--editable","score.mjs"],
    ["test.mjs","--editable","test.mjs"],
    ["--editable","part.txt","--editable","./part.txt"],
    ["--editable","missing.txt"],
    ["--editable","../outside"],
    ["--editable","./README.md"],
    ["--editable","part.txt","--editable","Part.txt"],
    [...Array.from({length:16},(_,i)=>["--editable","part"+i+".txt"]).flat()],
  ]) {
    const r=run(...common,...invalid);
    assert.notEqual(r.status,0,invalid.join(" "));
    assert.equal(existsSync(join(cwd,"challenges/pair/aptllm.json")),false);
    assert.equal(existsSync(join(cwd,".github")),false);
    assert.equal(readFileSync(join(cwd,"README.md"),"utf8"),"Keep this chapter.\n");
  }
  for (const flags of [[],["--invite-only"],["--all"]])
    assert.notEqual(run("setup",...flags,"--editable","part.txt").status,0);
  assert.notEqual(run("setup","cost.txt","score.mjs","min","--editable","part.txt").status,0);
  assert.notEqual(run("try","cost.txt","score.mjs","min","--editable","score.mjs").status,0);
  assert.deepEqual(readFileSync(join(cwd,"aptllm.json")),before);
});

test("an existing command previews its exact invitation with or without the optional workflow", t=>{
  const { cwd, run }=stagedProject(t);
  const args=["--challenge","new","setup","cost.txt","min","test.mjs","score.mjs",
    "--command",'["node","score.mjs"]',"--validate",'["node","test.mjs"]'];
  const preview=run(...args,"--dry-run");
  assert.equal(preview.status,0,preview.stderr);
  assert.match(preview.stdout,/Proposed challenges\/new\/aptllm.json/);
  assert.match(preview.stdout,/Proposed .github\/workflows\/aptllm-report.yml/);
  assert.match(preview.stdout,/\[!\[AptLLM · new\]\(\.github\/aptllm\/new.svg\)\]\(\.github\/aptllm\/new.md\)/);
  assert.match(preview.stdout,/check --validate/);
  const local=run(...args,"--no-workflow","--dry-run");
  assert.equal(local.status,0,local.stderr);
  assert.doesNotMatch(local.stdout,/aptllm-report.yml|enable-push/);
  assert.match(local.stdout,/\.github\/aptllm\/new.md/);
  assert.equal(existsSync(join(cwd,".github")),false);
  assert.equal(existsSync(join(cwd,"challenges/new/aptllm.json")),false);
  assert.equal(run(...args,"--no-workflow","--manifest-only").status,1);
  const written=run(...args,"--no-workflow");
  assert.equal(written.status,0,written.stderr);
  const link=readFileSync(join(cwd,"README.md"),"utf8").trim();
  assert(local.stdout.includes(link));
  assert.equal(existsSync(join(cwd,".github/workflows/aptllm-report.yml")),false);
  assert.match(run(...args,"--no-workflow").stdout,/Already configured/);
});

function varyingMeasurements(t) {
  const p = stagedProject(t);
  // Use the call order for deterministic variation, independent of the clock.
  const marker = JSON.stringify(join(p.cwd, "calls"));
  p.write("score.mjs", [
    "import fs from 'node:fs';",
    "const path = " + marker + ";",
    "fs.appendFileSync(path, 'x');",
    "const bytes = fs.statSync(path).size % 2 ? 8 : 7;",
    "console.log(JSON.stringify({metrics:{bytes,loss:12-bytes},cases:{one:bytes,two:2,three:12-bytes}}));",
  ].join("\n"));
  p.spec.criteria = [
    { name: "bytes", direction: "min", weight: 1 },
    { name: "loss", direction: "min", weight: 0 },
  ];
  p.save();
  p.commit();
  return p;
}

test("unchanged files report variation in scores, criteria and cases without inferring a change", (t) => {
  const { run, ok, write } = varyingMeasurements(t);
  const args = ["compare", "--base", "HEAD", "--repeat", "2", "--cases"];
  const r = ok(...args);
  assert.equal(r.identical, true);
  assert.deepEqual(r.counts, { improved: 0, tied: 0, regressed: 0, invalid: 0, varied: 2 });
  assert.equal(r.summary.valid, 2);
  assert.deepEqual(r.pairs.map(p => p.delta), [-1, 1]);
  assert.deepEqual(r.regressedCriteria, []);
  for (const p of r.pairs) {
    assert.equal(p.verdict, "varied");
    assert.deepEqual(p.criteria.map(c => c.verdict), ["varied", "varied"]);
    assert.deepEqual(p.cases, { varied: 2, unchanged: 1 });
  }
  const md = run(...args, "--markdown");
  assert.equal(md.status, 0, md.stderr);
  assert.match(md.stdout, /Repeatability/);
  assert.match(md.stdout, /2 varied · 0 tied · 0 invalid/);
  assert.match(md.stdout, /cases · 2 varied · 1 unchanged/);
  assert.doesNotMatch(md.stdout + md.stderr, /improv|regress|private|calls/i);
  write("cost.txt", "8");
  const changed = ok(...args);
  assert.equal(changed.identical, false);
  assert.equal(changed.counts.improved, 1);
  assert.equal(changed.counts.regressed, 1);
  assert.equal(changed.counts.varied, undefined);
  assert.deepEqual(changed.pairs[0].cases, { improved: 1, unchanged: 1, regressed: 1 });
  assert.deepEqual(changed.regressedCriteria, [{pair: 1, names: ["loss"]}]);
});

test("repeatability preserves ties, validation failures and strict regression guards", (t) => {
  const plain = stagedProject(t);
  const args = ["compare", "--base", "HEAD"];
  const tie = plain.ok(...args);
  assert.equal(tie.identical, true);
  assert.equal(tie.counts.tied, 1);
  assert.equal(tie.counts.varied, 0);
  plain.write("cost.txt", "1");
  plain.commit();
  const invalid = plain.run(...args);
  assert.equal(invalid.status, 1);
  const report = JSON.parse(invalid.stdout);
  assert.equal(report.identical, true);
  assert.equal(report.counts.invalid, 1);
  assert.equal(report.counts.varied, 0);
  assert.equal(report.summary.valid, 0);
  assert.equal(report.validation, "failed");
  const guard = varyingMeasurements(t);
  guard.spec.status = "guard";
  guard.save();
  const failure = guard.run(...args, "--repeat", "2");
  assert.equal(failure.status, 1);
  const data = JSON.parse(failure.stdout);
  assert.equal(data.identical, true);
  assert.equal(data.counts.held, 0);
  assert.equal(data.counts.regressed, 2);
  assert.deepEqual(data.pairs.map(pair => pair.verdict), ["regressed", "regressed"]);
  assert.equal(data.counts.improved, 0);
  assert.deepEqual(data.regressedCriteria, [{pair: 1, names: ["loss"]}, {pair: 2, names: ["bytes"]}]);
});

function confirmationProject(t) {
  const project = stagedProject(t);
  const { spec, write, save, commit } = project;
  spec.confirmation = {
    flag: "--confirmation",
    inputs: ["holdout.txt"],
    guards: [
      { metric: "quality", direction: "max", tolerance: 1 },
      { metric: "cost", direction: "min" },
    ],
  };
  write("holdout.txt", "10");
  write("test.mjs", `import fs from "node:fs";
    if (fs.existsSync("holdout.txt")) throw Error("confirmation data reached validation");
    if (Number(fs.readFileSync("cost.txt")) < 3) process.exit(1);
    fs.writeFileSync("cost.txt", "999");`);
  write("score.mjs", `import fs from "node:fs";
    const value = Number(fs.readFileSync("cost.txt"));
    if (value < 3 || value === 999) throw Error("invalid value measured");
    const confirm = process.argv[2] === "--confirmation";
    if (confirm !== fs.existsSync("holdout.txt")) throw Error("unexpected fixture scope");
    const score = confirm ? value + Number(fs.readFileSync("holdout.txt")) : value;
    console.log(JSON.stringify({ score, metrics: { quality: value, cost: value === 5 ? 8 : 7, other: 12345 }, cases: { x: score } }));`);
  save();
  commit();
  return { ...project, compare: ["compare", "--base", "HEAD", "--confirm"] };
}

test("confirmation stages only selected inputs and can be pinned separately from development", (t) => {
  const { ok, write, run, compare } = confirmationProject(t);
  write("cost.txt", "6");
  const development = ok("compare","--base","HEAD");
  assert.equal(development.pairs[0].working.score, 6);
  assert.equal(development.confirmation, undefined);
  const dry = ok(...compare,"--dry-run");
  const { fingerprint } = dry.confirmation;
  assert.match(fingerprint, /^[0-9a-f]{64}$/);
  assert.notEqual(fingerprint, development.benchmark);
  assert.equal(dry.benchmark, development.benchmark);
  assert.equal(dry.confirmation.state, "pending");
  assert.equal(dry.confirmation.flag, "--confirmation");
  assert.equal(dry.confirmation.inputCount, 1);
  assert.equal(dry.pairs, undefined);
  const args = ["--challenge", "default", "--expect-benchmark", development.benchmark, ...compare, "--expect-confirmation", fingerprint];
  const report = ok(...args,"--repeat","2","--cases");
  assert.equal(report.confirmation.state, "passed");
  assert.equal(report.confirmation.fingerprint, fingerprint);
  assert.equal(report.validation, "passed");
  assert.equal(report.counts.improved, 2);
  for (const pair of report.pairs) {
    assert.equal(pair.working.score, 16);
    assert.equal(pair.base.score, 17);
    assert.deepEqual(pair.guards, [
      {metric:"quality",direction:"max",tolerance:1,base:7,working:6,passed:true},
      {metric:"cost",direction:"min",tolerance:0,base:7,working:7,passed:true},
    ]);
    assert.equal(pair.cases.improved, 1);
  }
  assert.doesNotMatch(JSON.stringify(report), /holdout\.txt|12345/);
  const note = run(...args,"--markdown");
  assert.equal(note.status,0);
  assert.match(note.stdout,/confirmation.*passed/i);
  assert.ok(note.stdout.includes(fingerprint));
  assert.doesNotMatch(note.stdout,/holdout\.txt|12345/);
  const guide = run("--challenge","default","--expect-benchmark",development.benchmark,"guide");
  assert.ok(guide.stdout.includes("--expect-benchmark " + development.benchmark + " compare --base HEAD --confirm"));
  const wrong = run(...compare,"--expect-confirmation", "0".repeat(64));
  assert.equal(wrong.status,1);
  assert.equal(wrong.stdout,"");
  assert.match(wrong.stderr,/confirmation changed/i);
  assert.equal(run("compare","--base","HEAD","--expect-confirmation",fingerprint).status,1);
});

test("confirmation withholds gains on guard failures, ties, invalid solutions and regressions", (t) => {
  const { write, run, compare }=confirmationProject(t);
  write("cost.txt","5");
  const guard = run(...compare);
  assert.equal(guard.status,1);
  const receipt = JSON.parse(guard.stdout);
  assert.equal(receipt.confirmation.state,"regression");
  assert.equal(receipt.counts.improved,0);
  assert.equal(receipt.counts.regressed,1);
  assert.equal(receipt.pairs[0].delta,-2);
  assert.deepEqual(receipt.pairs[0].guards.map(g=>g.passed),[false,false]);
  const note = run(...compare,"--markdown");
  assert.equal(note.status,1);
  assert.match(note.stdout,/regression/i);
  assert.match(note.stdout,/quality.*cost/);
  for (const [value, state] of [["8","regression"],["7\n","tie"],["1","invalid"]]) {
    write("cost.txt", value);
    const result=run(...compare);
    assert.equal(result.status,1);
    const report=JSON.parse(result.stdout);
    assert.equal(report.confirmation.state,state);
    if (state==="invalid") {
      assert.equal(report.validation,"failed");
      assert.equal(report.pairs[0].working.score,null);
    }
  }
});

test("confirmation refuses rule drift and a separate base evaluator before execution", (t) => {
  const { write, spec, save, commit, run, ok, compare }=confirmationProject(t);
  const first=ok(...compare,"--dry-run");
  write("holdout.txt","9");
  assert.equal(ok("check").benchmark,first.benchmark);
  const drift = run(...compare,"--dry-run");
  assert.equal(drift.status,1);
  assert.match(drift.stderr,/confirmation.*base/i);
  commit();
  const other=ok(...compare,"--dry-run");
  assert.notEqual(first.confirmation.fingerprint,other.confirmation.fingerprint);
  spec.confirmation.guards[0].tolerance = 2;
  save();
  assert.equal(run(...compare).status,1);
  commit();
  assert.notEqual(ok(...compare,"--dry-run").confirmation.fingerprint,other.confirmation.fingerprint);
  assert.equal(run(...compare,"--base-evaluator","score.mjs=test.mjs").status,1);
  write("score.mjs","throw Error('never run this')");
  assert.match(run(...compare).stderr,/confirmation.*base/i);
});

test("confirmation validates the declared flag, files and metrics before running tools", (t) => {
  const { spec, write, save, run, compare }=confirmationProject(t);
  write("score.mjs","throw Error('never executed')");
  const rule={flag:"--confirm"}, g={metric:"hits",direction:"max"};
  for (const value of [undefined, null, {}, {flag:"--other"}, {...rule, inputs:null},
    {...rule, inputs:["cost.txt"]}, {...rule,inputs:["TEST.mjs"]},
    {...rule,inputs:["valid","valid/data"]}, {...rule,inputs:["../invalid"]},
    {...rule,guards:[g,g]}, {...rule,guards:[{...g,tolerance:-1}]}, {...rule,guards:null},
    {...rule,guards:[{...g,direction:"wrong"}]}, {...rule,unexpected:true}]) {
    spec.confirmation=value;
    save();
    const r=run(...compare,"--dry-run");
    assert.equal(r.status,1);
    assert.match(r.stderr,/confirmation/i);
    assert.equal(r.stdout,"");
  }
});

test("confirmation requires finite guard values and accepts composite scores with extra guard metrics", (t) => {
  const { write, spec, save, commit, run, ok, compare }=confirmationProject(t);
  spec.confirmation = {flag:"--confirm", guards:[{metric:"count", direction:"max"}]};
  write("score.mjs",'console.log(JSON.stringify({score:2,metrics:{count:null}}))');
  save();
  commit();
  write("cost.txt","6");
  const missing = run(...compare);
  assert.equal(missing.status,1);
  assert.match(missing.stderr,/guard metric.*count/i);
  assert.equal(missing.stdout,"");
  write("cost.txt","7");
  spec.criteria = [{name:"bytes",direction:"min",weight:1}];
  write("score.mjs", 'import fs from "node:fs";const bytes=Number(fs.readFileSync("cost.txt"));console.log(JSON.stringify({metrics:{bytes,...(process.argv.includes("--confirm")?{count:10}:{})}}))');
  save();
  commit();
  write("cost.txt","6");
  assert.equal(ok(...compare).confirmation.state,"passed");
  assert.equal(ok("compare","--base","HEAD").pairs[0].verdict,"improved");
});

test("confirmation distinguishes a development win from a held-out regression", (t) => {
  const { write, spec, save, commit, ok, run, compare }=confirmationProject(t);
  spec.confirmation={flag:"--confirm"};
  write("score.mjs",'import fs from "node:fs";const n=Number(fs.readFileSync("cost.txt"));console.log(JSON.stringify({score:process.argv.includes("--confirm")?9-n:n}))');
  save();
  commit();
  write("cost.txt","6");
  const primary=ok("compare","--base","HEAD");
  assert.equal(primary.counts.improved,1);
  assert.equal(primary.scope,"development");
  assert.match(run("compare","--base","HEAD","--markdown").stdout,/development only/i);
  const check=run(...compare);
  assert.equal(check.status,1);
  const held=JSON.parse(check.stdout);
  assert.equal(held.scope,"confirmation");
  assert.equal(held.counts.improved,0);
  assert.equal(held.confirmation.state,"regression");
  assert.equal(held.pairs[0].working.score,3);
  assert.equal(held.pairs[0].base.score,2);
});

test("confirmation marks guard floors as held and refuses a stale open status", (t) => {
  const { write, spec, save, commit, ok, run, compare }=confirmationProject(t);
  const open=ok(...compare,"--dry-run");
  spec.status="guard";
  save(); commit();
  const floor=ok(...compare,"--dry-run");
  assert.notEqual(floor.confirmation.fingerprint,open.confirmation.fingerprint);
  assert.equal(floor.benchmark,open.benchmark);
  assert.equal(run(...compare,"--expect-confirmation",open.confirmation.fingerprint).status,1);
  assert.equal(ok(...compare).confirmation.state,"held");
  write("cost.txt","6");
  const better=ok(...compare);
  assert.equal(better.counts.improved,0);
  assert.equal(better.counts.held,1);
  write("cost.txt","5");
  assert.equal(run(...compare).status,1);
});

test("confirmation refuses invalid and duplicate pins without exposing evaluator stderr", (t) => {
  const { write, commit, ok, run, compare }=confirmationProject(t);
  write("score.mjs","throw Error('private held-out diagnostic')");
  commit();
  const fingerprint=ok(...compare,"--dry-run").confirmation.fingerprint;
  for (const rest of [["--expect-confirmation","X"],["--expect-confirmation",fingerprint,"--expect-confirmation",fingerprint],[]]) {
    const bad=run(...compare,...rest);
    assert.equal(bad.status,1);
    assert.equal(bad.stdout,"");
    assert.match(bad.stderr,/confirmation/i);
    assert.doesNotMatch(bad.stderr,/private held-out diagnostic/);
  }
});

test("confirmation handles multi-file profiles, empty guards, and a selected scalar report", (t) => {
  const { write, spec, save, commit, ok, run, compare }=confirmationProject(t);
  spec.confirmation={flag:"--confirm"};
  spec.evaluate={command:["node","score.mjs"], editable:["part.txt"],result:{pointer:"/value",unit:"bytes",scale:2}};
  write("part.txt","10");
  write("score.mjs",'import fs from "node:fs";if(!process.argv.includes("--confirm"))throw Error("missing flag");console.log(JSON.stringify({value:Number(fs.readFileSync("part.txt"))}))');
  save();
  commit();
  write("part.txt","5");
  const output=ok(...compare);
  assert.deepEqual(output.pairs[0].guards,[]);
  assert.equal(output.pairs[0].base.score,20);
  assert.equal(output.pairs[0].working.score,10);
  assert.equal(output.confirmation.state,"passed");
  spec.confirmation.inputs=["part.txt"];save();
  assert.match(run(...compare,"--dry-run").stderr,/confirmation/);
});

function refusedPlan(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /Comparison plan changed.+--dry-run/);
  assert.doesNotMatch(result.stderr, /Pair .* start /);
}

test("reviewed comparison replays the selected edit, resolved commit, rules and measurements", (t) => {
  const { cwd, write, ok, run, compare } = confirmationProject(t);
  write("cost.txt", "6");
  const preview = ok(...compare, "--cases", "--repeat", "2", "--dry-run");
  const { plan } = preview;
  assert.match(plan.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(plan.argv, [
    "aptllm", "--challenge", "default", "--expect-benchmark", preview.benchmark,
    "compare", "--base", preview.base, "--repeat", "2", "--cases", "--confirm",
    "--expect-confirmation", preview.confirmation.fingerprint, "--expect-plan", plan.fingerprint,
  ]);
  assert.equal(plan.command, plan.argv.join(" "));
  assert.doesNotMatch(JSON.stringify(plan), /holdout|score\.mjs|test\.mjs/);
  const exact = plan.argv.slice(1);
  const guarded = ["--expect-plan", plan.fingerprint, "--progress"];
  assert.deepEqual(ok(...exact, "--dry-run").plan, plan);
  const result = ok(...exact, "--json", "--progress");
  assert.equal(result.planFingerprint, plan.fingerprint);
  assert.equal(result.workingSha256, preview.workingSha256);
  assert.equal(result.confirmation.state, "passed");
  assert.equal(result.pairs.length, 2);
  assert.equal(result.pairs[0].cases.improved, 1);
  const review = run(...exact, "--markdown");
  assert.equal(review.status, 0, review.stderr);
  assert.ok(review.stdout.includes(plan.fingerprint));
  for (const changed of [
    [...compare, "--repeat", "2"],
    [...compare, "--cases"],
    ["compare", "--base", "HEAD", "--repeat", "2", "--cases"],
  ]) refusedPlan(run(...changed, ...guarded));
  write("cost.txt", "5");
  refusedPlan(run(...exact, "--progress"));
  write("cost.txt", "6");
  execFileSync("git", ["-c", "user.name=Tester", "-c", "user.email=test@example.org",
    "commit", "--allow-empty", "-qm", "move HEAD"], {cwd});
  refusedPlan(run(...compare, "--repeat", "2", "--cases", ...guarded));
  assert.equal(ok(...exact, "--dry-run").base, preview.base);
});

test("reviewed comparison binds secondary files, staged modes, manifest and fixed inputs", (t) => {
  const { cwd, spec, write, save, commit, ok, run } = stagedProject(t);
  spec.evaluate = {command: ["node", "score.mjs"], editable: ["part.txt"]};
  const marker = join(cwd, "started");
  write("test.mjs", `import fs from "node:fs";fs.writeFileSync(${JSON.stringify(marker)}, "started");`);
  write("part.txt", "a");
  save();
  commit();
  write("cost.txt", "6");
  const args = ["compare", "--base", "HEAD"];
  const { plan } = ok(...args, "--dry-run");
  const guarded = [...args, "--expect-plan", plan.fingerprint, "--progress"];
  write("part.txt", "b");
  refusedPlan(run(...guarded));
  write("part.txt", "a");
  if (process.platform !== "win32") {
    for (const file of ["cost.txt", "part.txt", "test.mjs"]) {
      chmodSync(join(cwd, file), 0o755);
      refusedPlan(run(...guarded));
      chmodSync(join(cwd, file), 0o644);
    }
  }
  assert.equal(ok(...guarded, "--dry-run").plan.fingerprint, plan.fingerprint);
  spec.timeoutMs++;
  save();
  refusedPlan(run(...guarded));
  spec.timeoutMs--;
  save();
  write("score.mjs", "throw Error('never start this')");
  refusedPlan(run(...guarded));
  assert.ok(!existsSync(marker));
});

test("reviewed comparison preserves a custom manifest and alternate base evaluator with spaces", (t) => {
  const { cwd, spec, write, ok, run } = stagedProject(t);
  mkdirSync(join(cwd, "my checks", "rate"), {recursive:true});
  write("my checks/rate/aptllm.json", JSON.stringify(spec));
  write("earlier scorer.mjs", 'console.log(JSON.stringify({score:17}))');
  write("cost.txt", "6");
  const preview = ok("--challenge", "rate", "--challenges-dir", "my checks/",
    "compare", "--base", "HEAD", "--base-evaluator", "score.mjs=earlier scorer.mjs",
    "--progress", "--dry-run");
  const { plan } = preview;
  assert.ok(plan.argv.includes("--progress"));
  assert.ok(!plan.argv.includes("--expect-benchmark"));
  assert.ok(plan.command.includes('"--challenges-dir=my checks"'));
  assert.ok(plan.command.includes('"--base-evaluator=score.mjs=earlier scorer.mjs"'));
  const exact = plan.argv.slice(1);
  assert.deepEqual(ok(...exact, "--dry-run").plan, plan);
  const replay = ok(...exact);
  assert.equal(replay.planFingerprint, plan.fingerprint);
  assert.equal(replay.pairs[0].base.score, 17);
  assert.equal(replay.pairs[0].working.score, 6);
  write("earlier scorer.mjs", 'console.log(JSON.stringify({score:19}))');
  refusedPlan(run(...exact));
});

test("reviewed comparison needs one complete lowercase plan digest", (t) => {
  const { run, ok } = stagedProject(t);
  const args = ["compare", "--base", "HEAD", "--progress"];
  const { fingerprint } = ok(...args, "--dry-run").plan;
  for (const extra of [
    ["--expect-plan="], ["--expect-plan", "f".repeat(63)], ["--expect-plan", "A".repeat(64)],
    ["--expect-plan", fingerprint, "--expect-plan", fingerprint], ["--expect-plan"],
  ]) {
    const invalid = run(...args, ...extra);
    assert.equal(invalid.status, 1);
    assert.equal(invalid.stdout, "");
    assert.match(invalid.stderr, /--expect-plan/);
    assert.doesNotMatch(invalid.stderr, /Pair .* start /);
  }
  refusedPlan(run(...args, "--expect-plan", "0".repeat(64), "--dry-run"));
  assert.match(run("compare", "--help").stdout, /plan\.command/);
});

test("the authoring schema documents local confirmation inputs and guard rules", (t) => {
  const { ok } = stagedProject(t);
  const schema = ok("schema");
  assert.ok(!schema.required.includes("confirmation"));
  const step = schema.properties.confirmation;
  assert.ok(step, "confirmation is missing from aptllm schema");
  assert.equal(step.additionalProperties, false);
  assert.deepEqual(step.required, ["flag"]);
  const { flag, inputs, guards } = step.properties;
  assert.deepEqual(flag.enum, ["--confirm", "--confirmation"]);
  assert.match(flag.description, /once.*evaluate/i);
  assert.equal(inputs.maxItems, 16);
  assert.equal(inputs.uniqueItems, true);
  assert.equal(inputs.items.pattern, schema.properties.solution.pattern);
  assert.equal(guards.items.additionalProperties, false);
  assert.deepEqual(guards.items.required, ["metric", "direction"]);
  assert.deepEqual(guards.items.properties.direction.enum, ["min", "max"]);
  assert.equal(guards.items.properties.tolerance.minimum, 0);
  assert.equal(guards.items.properties.tolerance.default, 0);
  assert.match(step.description, /--confirm/);
});

test("a contribution guide previews the same three pairs that the user reviews and runs", t => {
  const { cwd, run, ok, write } = stagedProject(t);
  const fingerprint = ok("check").benchmark;
  const prefix = ["--challenge", "default", "--expect-benchmark", fingerprint];
  const pinned = run(...prefix, "guide");
  assert.equal(pinned.status, 0, pinned.stderr);
  const created = run("setup", "--invite-only");
  assert.equal(created.status, 0, created.stderr);
  const invitation = readFileSync(join(cwd, ".github/aptllm/default.md"), "utf8");
  for (const [text, scope] of [[pinned.stdout, prefix], [invitation, prefix.slice(0, 2)]]) {
    const lines = text.split("\n").filter(x => x.startsWith("aptllm ") && x.includes(" compare "));
    assert.deepEqual(lines, ["aptllm " + scope.join(" ") + " compare --base HEAD --repeat 3 --progress --dry-run"]);
    assert.match(text, /plan\.argv/);
    assert.match(text, /plan\.command/);
    assert.match(text, /--expect-plan/);
    assert.match(text.split("\n").find(x=>x.startsWith("> Read ")), /plan\.argv/);
  }
  write("cost.txt", "6");
  const line = pinned.stdout.split("\n").find(x=>x.startsWith("aptllm ") && x.includes(" compare "));
  const preview = ok(...line.split(" ").slice(1));
  assert.equal(preview.dryRun, true);
  assert.equal(preview.validation, "pending");
  assert.ok(preview.plan.argv.includes(preview.base));
  assert.equal(preview.plan.argv[preview.plan.argv.indexOf("--repeat") + 1], "3");
  const exact = preview.plan.argv.slice(1);
  const actual = ok(...exact);
  assert.equal(actual.planFingerprint, preview.plan.fingerprint);
  assert.equal(actual.counts.improved, 3);
  write("cost.txt", "5");
  refusedPlan(run(...exact));
});

function gridProject(t) {
  const p = stagedProject(t);
  const {cwd,spec,write,commit} = p;
  mkdirSync(join(cwd,"challenges/duration"), {recursive:true});
  const save = () => write("challenges/duration/aptllm.json", JSON.stringify(spec));
  const add = (dir, source, policy) => {
    mkdirSync(join(cwd,dir,"challenges/tuning"), {recursive:true});
    write(join(dir,"strategy.js"),source);
    write(join(dir,"challenges/tuning/policy.json"),policy);
  };
  delete spec.validate;
  Object.assign(spec,{bounds:[[1,10,1]], confirmation:{flag:"--confirm"},
    propose:["no-private-program","private-proposal"],proposalInputs:["propose.mjs"]});
  write("cost.txt","[7]");
  write("propose.mjs","throw Error('Never run this');");
  save();
  commit();
  const args=["--challenge","duration","solvers"];
  return {...p,save,add,args};
}

test("solver discovery matches the committed adapter digest without exposing code, points or policy", t => {
  const {cwd,add,write,commit,run,ok,args} = gridProject(t);
  const pin=ok("--challenge","duration","check").benchmark;
  assert.match(run("--challenge","duration","guide","--expect-benchmark",pin).stdout,
    new RegExp("aptllm --challenge duration --expect-benchmark "+pin+" solvers"));
  const empty=ok(...args);
  assert.deepEqual(empty.solvers,[]);
  assert.match(empty.next,/--strategy DIR/);
  const source="  throw Error('private-solver-body');\n";
  const policy='[1, "sensitive-policy"]\n';
  const digest=createHash("sha256").update(JSON.stringify([source.trim(), JSON.parse(policy)])).digest("hex");
  add("solvers/sweep",source,policy);
  assert.deepEqual(ok(...args).solvers,[],"Untracked methods must stay out of discovery");
  commit();
  const result=ok(...args,"--expect-benchmark",pin);
  assert.equal(result.benchmark,pin);
  assert.equal(result.challenge,"duration");
  assert.equal(result.reference,"project-proposer");
  assert.equal(result.dimensions,1);
  assert.equal(result.confirmation,"declared");
  assert.equal(result.solvers.length,1);
  const [solver]=result.solvers;
  assert.equal(solver.digest,digest);
  assert.equal(solver.directory,"solvers/sweep");
  assert.equal(solver.revision,execFileSync("git",["rev-parse","HEAD"],{cwd,encoding:"utf8"}).trim());
  assert.equal(result.revision,solver.revision);
  assert.equal(solver.layout,"subdirectory");
  assert.match(result.next,/review/i);
  assert.doesNotMatch(JSON.stringify(result),/private-|sensitive-|no-private|cwd|cost\.txt|propose\.mjs|\[7\]/);
  assert.equal(existsSync(join(cwd,".aptllm")),false);
  write("solvers/sweep/strategy.js",source+"// working edit");
  const drift=run(...args);
  assert.notEqual(drift.status,0);
  assert.match(drift.stderr,/solver files|working tree/i);
  assert.equal(drift.stdout,"");
  assert.equal(execFileSync("git",["diff","--name-only"],{cwd,encoding:"utf8"}).trim(),"solvers/sweep/strategy.js");
});

test("solver discovery supports independent checkouts, catches method drift and never loads a strategy", t => {
  const {args,run,ok,spec,save,commit}=gridProject(t);
  delete spec.propose;
  delete spec.proposalInputs;
  delete spec.confirmation;
  save();
  commit();
  const other=stagedProject(t);
  mkdirSync(join(other.cwd,"challenges/tuning"),{recursive:true});
  other.write("strategy.js","throw Error('not-for-execution')");
  const policy="challenges/tuning/policy.json";
  other.write(policy,'{"setting":"sensitive-policy"}');
  other.commit();
  const request=[...args,"--strategy",other.cwd];
  const result=ok(...request);
  assert.equal(result.reference,"choose-another-solver");
  assert.equal(result.confirmation,"undeclared");
  assert.equal(result.solvers[0].layout,"checkout-root");
  assert.notEqual(result.solvers[0].revision,result.revision);
  const pin=result.solvers[0].digest;
  assert.match(pin,/^[a-f0-9]{64}$/);
  assert.deepEqual(ok(...request,"--expect-solver",pin),result);
  assert.doesNotMatch(JSON.stringify(result),/not-for-execution|sensitive-policy|aptllm validation/);
  other.write(policy,"[2]");
  other.commit();
  const stale=run(...request,"--expect-solver",pin);
  assert.equal(stale.status,1);
  assert.equal(stale.stdout,"");
  assert.match(stale.stderr,/solver changed/i);
  assert.notEqual(ok(...request).solvers[0].digest,pin);
  for (const args of [["--expect-solver",pin],["--strategy",""],["--strategy",other.cwd,"--strategy",other.cwd],
    ["--strategy",other.cwd,"--expect-solver","1234"],["--run"],["--publish"],["other"]])
    assert.equal(run("--challenge","duration","solvers",...args).status,1);
  assert.match(run("solvers","--help").stdout,/without running/i);
});

test("solver discovery stops before inspecting unrelated checkouts or stale challenge inputs", t => {
  const {args,ok,run,spec,commit,write,save,cwd}=gridProject(t);
  const pin=ok("--challenge","duration","check").benchmark;
  const stale=run(...args,"--strategy","missing-private-path","--expect-benchmark",pin.replace(/^./,s=>s==="f"?"e":"f"));
  assert.equal(stale.status,1);
  assert.match(stale.stderr,/benchmark changed/i);
  assert.doesNotMatch(stale.stderr,/missing-private-path/);
  spec.validate=["private-validation"];
  save();
  const blocked=run(...args,"--strategy","missing-private-path");
  assert.equal(blocked.status,1);
  assert.match(blocked.stderr,/mandatory validation/i);
  assert.doesNotMatch(blocked.stderr,/missing-private-path|private-validation/);
  delete spec.validate;
  spec.status="guard";
  save();
  assert.match(run(...args).stderr,/use the CLI|guard/i);
  delete spec.status;
  spec.bounds=[[1,6,1]];
  save();
  assert.match(run(...args).stderr,/grid/i);
  spec.bounds=[[1,10,1]];
  spec.confirmation.inputs=["holdout.txt"];
  write("holdout.txt","reserved");
  save();
  commit();
  for (const [path,edit] of [["cost.txt","[6]"],["score.mjs","changed"],["propose.mjs","changed"],
    ["challenges/duration/aptllm.json", JSON.stringify({...spec, timeoutMs:5100})]]) {
    write(path,edit);
    const result=run(...args);
    assert.equal(result.status,1);
    assert.match(result.stderr,/commit|checkout/i);
    assert.equal(result.stdout,"");
    commit();
  }
  // Discovery can check a committed path without opening held-out examples.
  renameSync(join(cwd,"holdout.txt"),join(cwd,"reserved.txt"));
  assert.equal(ok(...args).confirmation,"declared");
  commit();
  assert.match(run(...args).stderr,/commit|checkout/i);
});

test("solver discovery refuses malformed or ambiguous packages without printing their contents",t=>{
  const {add,write,commit,args,run,cwd}=gridProject(t);
  const failure=(pattern=/solver files/i)=>{
    const res=run(...args);
    assert.equal(res.status,1);
    assert.match(res.stderr,pattern);
    assert.doesNotMatch(res.stderr,/sensitive|aptllm validation/);
    assert.equal(res.stdout,"");
  };
  add("solvers/grid","// sensitive","{sensitive}");
  commit();
  failure();
  write("solvers/grid/challenges/tuning/policy.json","[2]");
  write("solvers/grid/strategy.js"," ");
  commit();
  failure();
  write("solvers/grid/strategy.js","x".repeat(262145));
  commit();
  failure();
  write("solvers/grid/strategy.js","x");
  add("solvers/copy","x\n","[ 2 ]");
  commit();
  failure(/duplicate solver/i);
  assert.equal(existsSync(join(cwd,".aptllm")),false);
});

test("solver discovery ignores docs and requires matching runner support for the search path",t=>{
  const {args,ok,run,spec,save,add,commit,write,cwd}=gridProject(t);
  mkdirSync(join(cwd,"solvers/docs"),{recursive:true});
  write("solvers/docs/README.md","Not an algorithm");
  add("solvers/main","// implementation","[1]");
  commit();
  const listing=ok(...args);
  assert.equal(listing.inspection,"static");
  assert.equal(listing.solvers.length,1);
  const selected=ok(...args,"--strategy","solvers/main");
  assert.equal(selected.solvers[0].digest,listing.solvers[0].digest);
  assert.equal(selected.solvers[0].layout,"subdirectory");
  const guide=()=>ok("--challenge","duration","guide","--json");
  assert.deepEqual(guide().solverDiscovery,{directory:"solvers",dimensions:1});
  spec.confirmation.flag="unrecognized";
  save();
  assert.equal(guide().solverDiscovery,undefined);
  assert.equal(guide().runners.bun,"use-cli");
  assert.doesNotMatch(run("--challenge","duration","guide").stdout,/duration solvers/);
  assert.equal(run(...args).status,1);
});

test("solver discovery refuses a redirected policy even when the contents match", {skip:process.platform==="win32"},t=>{
  const {args,add,commit,run,cwd,write}=gridProject(t);
  add("solvers/main","// source","[1]");
  commit();
  const target=join(cwd,"solvers/main/challenges/tuning/policy.json");
  renameSync(target,target+".saved");
  symlinkSync(target+".saved",target);
  assert.match(run(...args).stderr,/solver files/i);
  write("other.json","[1]");
  commit();
  assert.match(run(...args).stderr,/solver files/i);
});

test("solver files cannot double as holdouts, editable files or scoring inputs",t=>{
  const {args,run,spec,save,commit,add}=gridProject(t);
  const dir="solvers/main";
  add(dir,"// private", "[1]");
  spec.confirmation.inputs=[dir+"/challenges/tuning/policy.json"];
  save();
  commit();
  const refuse=()=>{
    for (const request of [args,[...args,"--strategy",dir]]) {
      const result=run(...request);
      assert.equal(result.status,1);
      assert.match(result.stderr,/separate.*solver|solver.*separate/i);
      assert.equal(result.stdout,"");
    }
  };
  refuse();
  delete spec.confirmation.inputs;
  spec.inputs.push(dir+"/strategy.js");
  save();
  commit();
  refuse();
  spec.inputs.pop();
  spec.solution=dir+"/challenges/tuning/policy.json";
  save();
  commit();
  refuse();
});

test("solver discovery distinguishes unavailable Git history from changed inputs without logging paths", t => {
  const {cwd, args, run} = gridProject(t);
  const dir = join(cwd, "private solver");
  mkdirSync(dir);
  execFileSync("git", ["init", "-q"], {cwd:dir, stdio:"pipe"});
  const check = run(...args, "--strategy", dir);
  assert.equal(check.status, 1);
  assert.equal(check.stdout, "");
  assert.match(check.stderr, /Git.*commit/);
  assert.doesNotMatch(check.stderr, /private solver|fatal:|HEAD\^/i);
});

test("guard failures override aggregate improvements and ties before counting development and confirmation", t => {
  const {run, spec, write, save, commit} = stagedProject(t);
  spec.status = "guard";
  spec.criteria = [
    {name:"work", direction:"min", weight:1},
    {name:"bytes", direction:"min", weight:0},
  ];
  spec.confirmation = {flag:"--confirm"};
  write("score.mjs", `import fs from "node:fs";
    const n = Number(fs.readFileSync("cost.txt"));
    console.log(JSON.stringify({metrics:{work:n === 7 || n === 6 ? 3 : 2, bytes:n === 7 ? 7 : 8}}));`);
  save();
  commit();
  for (const change of ["5", "6"]) {
    write("cost.txt", change);
    for (const confirmed of [false, true]) {
      const args = ["compare", "--base", "HEAD", ...(confirmed ? ["--confirm"] : [])];
      const result = run(...args);
      assert.equal(result.status, 1, result.stderr);
      const r = JSON.parse(result.stdout);
      assert.equal(r.pairs[0].verdict, "regressed");
      assert.equal(r.pairs[0].delta, change === "5" ? -1 : 0);
      assert.deepEqual(r.counts, {improved:0, held:0, tied:0, regressed:1, invalid:0});
      assert.deepEqual(r.regressedCriteria, [{pair:1, names:["bytes"]}]);
      assert.equal(r.confirmation?.state, confirmed ? "regression" : undefined);
      const md = run(...args, "--markdown");
      assert.equal(md.status, 1);
      assert.match(md.stdout, /0 held · 0 tied · 1 regressed · 0 invalid/);
      assert.match(md.stdout, /\| 1 \| 3 \| [23] \| (?:-1|0) \| regressed \|/);
    }
  }
});

test("repeatability keeps every failed confirmation guard in the Markdown totals", t => {
  const {cwd, spec, write, save, commit, run} = stagedProject(t);
  spec.confirmation = {flag:"--confirmation", guards:[{metric:"memory",direction:"min"}]};
  // One guard failure, one varying score and one tie. The second pair runs working first.
  const marker = JSON.stringify(join(cwd, "calls"));
  write("score.mjs", [
    'import fs from "node:fs";',
    "const file = " + marker + ";",
    'fs.appendFileSync(file, "x");',
    "const i = (fs.statSync(file).size - 1) % 6;",
    "console.log(JSON.stringify({score:i === 2 ? 2 : 3, metrics:{memory:i === 1 ? 2 : 1}}));",
  ].join("\n"));
  save();
  commit();
  const args = ["compare","--base","HEAD","--confirm","--repeat","3"];
  const result = run(...args);
  assert.equal(result.status, 1, result.stderr);
  const r = JSON.parse(result.stdout);
  assert.equal(r.identical, true);
  assert.equal(r.confirmation.state, "regression");
  assert.deepEqual(r.pairs.map(pair => pair.verdict), ["regressed", "varied", "tied"]);
  assert.deepEqual(r.counts, {improved:0, varied:1, tied:1, regressed:1, invalid:0});
  const md = run(...args,"--markdown");
  assert.equal(md.status, 1);
  assert.match(md.stdout, /1 varied · 1 tied · 1 regressed · 0 invalid/);
  assert.match(md.stdout, /Failed confirmation guards in pair 1.*memory/);
});

test("reserved confirmation flags stop static and executable commands before validation or scoring", t => {
  const {cwd, spec, write, save, run, ok} = stagedProject(t);
  const command = spec.evaluate;
  const marker = join(cwd, "started");
  write("test.mjs", 'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(marker)+', "x")');
  const flags = ["--confirm","--confirmation"];
  for (const [index, flag] of flags.entries()) {
    for (const arg of [...flags,"--confirm=1","--confirmation=false"]) {
      const argv = [...command, arg, "private-parameter"];
      spec.evaluate = index ? {command:argv} : argv;
      spec.confirmation = {flag};
      save();
      const result = run("check");
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, /confirmation.*evaluate/i);
      assert.doesNotMatch(result.stderr, /private-parameter/);
    }
    for (const args of [["check","--all"], ["guide","--json"], ["baseline"],
                        ["compare","--base","HEAD"], ["compare","--base","HEAD","--confirm"]]) {
      const invalid = run(...args);
      assert.equal(invalid.status, 1);
      assert.match(invalid.stderr, /confirmation.*evaluate/i);
      assert.equal(invalid.stdout, "");
      assert(!existsSync(marker));
    }
  }
  spec.evaluate = [...command, "--confirm-size"];
  save();
  ok("check");
  delete spec.confirmation;
  spec.evaluate = [...command, "--confirm"];
  save();
  ok("check");
});

test("mixed guard repeats count a passing floor, tie, secondary loss and invalid score once each", t => {
  const {cwd, spec, write, save, commit, run} = stagedProject(t);
  spec.direction = "max";
  spec.status = "guard";
  spec.criteria = [
    {name:"work", direction:"max", weight:1, min:1},
    {name:"accuracy", direction:"max", weight:0},
  ];
  spec.confirmation = {flag:"--confirm"};
  const marker = JSON.stringify(join(cwd, "calls"));
  write("score.mjs", [
    'import fs from "node:fs";',
    "const file = " + marker + ";",
    'fs.appendFileSync(file, "x");',
    "const index = (fs.statSync(file).size - 1) % 8;",
    "const [work,accuracy] = [[2,7],[3,7],[2,7],[2,7],[2,7],[3,6],[0,6],[2,7]][index];",
    "console.log(JSON.stringify({metrics:{work,accuracy}}));",
  ].join("\n"));
  save();
  commit();
  write("cost.txt", "6");
  const args = ["compare","--base","HEAD","--confirm","--repeat","4"];
  const result = run(...args);
  assert.equal(result.status, 1, result.stderr);
  const r = JSON.parse(result.stdout);
  assert.equal(r.confirmation.state, "invalid");
  assert.equal(r.summary.excluded, 1);
  assert.deepEqual(r.pairs.map(pair => pair.verdict), ["held", "tied", "regressed", "invalid"]);
  assert.deepEqual(r.counts, {improved:0, held:1, tied:1, regressed:1, invalid:1});
  const md = run(...args,"--markdown");
  assert.equal(md.status, 1);
  assert.match(md.stdout, /1 held · 1 tied · 1 regressed · 1 invalid/);
});

test("misspelled confirmation rules stop checks, measurements and setup without exposing private details", t => {
  const {cwd, spec, write, save, commit, run} = stagedProject(t);
  const marker = join(cwd, "ran");
  write("test.mjs", 'import fs from "node:fs";fs.writeFileSync('+JSON.stringify(marker)+',"ran")');
  const guard = {metric:"memory", direction:"min"};
  spec.confirmation = {flag:"--confirm", guard:[guard]};
  save();
  commit();
  for (const request of [
    ["check"], ["check","--all"], ["check","--validate"], ["baseline"],
    ["compare","--base","HEAD"], ["compare","--base","HEAD","--confirm"],
    ["setup","--invite-only"], ["setup","--all","--dry-run"], ["guide"],
  ]) {
    const result = run(...request);
    assert.equal(result.status,1,request.join(" "));
    assert.match(result.stderr,/confirmation.*guards/);
    assert.equal(result.stdout,"");
    assert.equal(existsSync(marker),false);
    assert.equal(existsSync(join(cwd,".github")),false);
  }
  const diagnosis=run("guide","--json");
  assert.equal(diagnosis.status,0,diagnosis.stderr);
  const brief=JSON.parse(diagnosis.stdout);
  assert.match(brief.confirmationError,/confirmation.*guards/);
  assert.equal(brief.confirmation,null);
  assert.equal(brief.solverDiscovery,undefined);
  for (const fields of [
    {input:["private.txt"]}, {guards:null}, {guards:[guard,guard]},
    {guards:[{...guard, tolerance:null}]}, {guards:[{...guard, private_typo:1}]},
    {inputs:["unknown","UNKNOWN"]}, {inputs:["aptllm.json"]},
    {inputs:["test.mjs/child"]}, {inputs:["COST.TXT"]},
  ]) {
    spec.confirmation={flag:"--confirmation",...fields};
    save();
    const check=run("check");
    assert.equal(check.status,1);
    assert.match(check.stderr,/confirmation/);
    assert.doesNotMatch(check.stderr,/private/);
  }
  spec.confirmation={flag:"--confirm",inputs:["not-on-this-machine.txt"],guards:[guard]};
  save();
  const check=run("check");
  assert.equal(check.status,0,check.stderr);
  assert.equal(existsSync(marker),false);
});

test("unknown challenge fields cannot silently remove a required gate", (t) => {
  const { cwd, env, spec, write, save, run, ok } = stagedProject(t);
  const validate = spec.validate;
  delete spec.validate;
  write("test.mjs", "process.exit(1)");
  write("score.mjs", 'console.log(JSON.stringify({score:1}))');
  env.GITHUB_OUTPUT = join(cwd, "result");
  for (const key of ["validation", "valdiate", "guard", "confirmaton", "Criteria"]) {
    spec[key] = validate;
    save();
    for (const args of [["baseline"], ["action"], ["check"], ["compare","--base","HEAD","--dry-run"]]) {
      const result = run(...args);
      assert.equal(result.status, 1, key + " " + args[0] + " " + result.stdout);
      assert.match(result.stderr, /unknown.*field.*validate/i);
      assert.equal(result.stdout, "");
      assert.ok(!existsSync(env.GITHUB_OUTPUT));
    }
    delete spec[key];
  }
  spec.validate = validate;
  spec["x-team"] = {tag:"local"};
  spec.metadata = {owner:"local"};
  spec.$schema = "./aptllm.schema.json";
  save();
  assert.match(run("baseline").stderr, /Validation failed/);
  write("test.mjs","process.exit(0)");
  assert.equal(ok("baseline").validation, "passed");
  const schema = ok("schema");
  assert.equal(schema.additionalProperties, false);
  assert.ok(schema.properties.bounds);
  assert.ok(schema.patternProperties["^x-"]);
});

test("review previews one bounded decision and emits a local receipt only after both gates", t => {
  const {ok,write,run,cwd} = confirmationProject(t);
  write("cost.txt","6");
  const preview = ok("review","--base","HEAD","--dry-run","--require-validation");
  assert.equal(preview.dryRun,true);
  assert.deepEqual(preview.budget,{developmentPairs:3,confirmationPairs:1,maxMeasurements:8,maxValidations:8});
  const args = preview.plan.argv.slice(1);
  assert.ok(args.includes("--expect-benchmark") && args.includes("--expect-plan"));
  assert.ok(args.includes("--require-validation"));
  assert.equal(args[args.indexOf("--base")+1],preview.base);
  assert.equal(preview.plan.command,preview.plan.argv.join(" "));
  const got = ok(...args);
  assert.equal(got.outcome,"improved");
  assert.equal(got.validation,"passed");
  assert.equal(got.planFingerprint,preview.plan.fingerprint);
  assert.equal(got.development.pairs.length,3);
  assert.equal(got.development.pairs[0].gain,1);
  assert.equal(got.confirmation.state,"passed");
  assert.equal(got.confirmation.pairs[0].base,17);
  assert.equal(got.confirmation.pairs[0].working,16);
  assert.equal(got.confirmation.pairs[0].guards.length,2);
  assert.match(got.markdown,/Local review/);
  assert.ok(got.markdown.includes(preview.plan.fingerprint));
  for(const privateText of [cwd,"score.mjs","holdout.txt","12345","test.mjs"])
    assert.equal(JSON.stringify(got).includes(privateText),false);
  assert.match(run("guide").stdout,/review --base HEAD --dry-run/);
});

function reviewBundle(source, native = false) {
  const { challenge, benchmark, base, baseSha256, workingSha256, confirmationFingerprint } = source;
  const required = source.validation === "pending";
  const argv = [
    "aptllm", "--challenge", challenge, "--expect-benchmark", benchmark,
    "review", "--base", base, ...(required ? ["--require-validation"] : []),
    "--expect-confirmation", confirmationFingerprint, "--dry-run",
  ];
  return {
    state: "passed", benchmark,
    ...(native ? {settings: {revision: base, challenge}} : {revision: base, digest: workingSha256}),
    replayEvaluations: 4, replayValidations: required ? 4 : 0,
    validation: required ? "passed" : "undeclared",
    preview: {challenge, benchmark, base, baseSha256, workingSha256, confirmationFingerprint, argv, command: argv.join(" ")},
  };
}

test("review bundle checks the exact edit before preview and returns the ordinary pinned plan", t => {
  const { ok, run, write, cwd } = confirmationProject(t);
  const file = "new review.json";
  write("cost.txt", "6");
  const flags = ["--min-gain", "0.25", "--repeat", "2"];
  const manual = ok("review", "--base", "HEAD", "--require-validation", "--dry-run", ...flags);
  const bundle = reviewBundle(manual);
  bundle.description = "private note from the author";
  write(file, JSON.stringify(bundle));
  const args = ["review", "--bundle", file, "--dry-run", ...flags];
  const preview = ok(...args);
  assert.deepEqual(preview, { ...manual, bundle: { inputs: "matched" } });
  assert.equal(preview.validation, "pending");
  assert.ok(!JSON.stringify(preview).includes(file));
  assert.ok(!JSON.stringify(preview).includes("private note"));
  assert.ok(!JSON.stringify(preview).includes(cwd));
  assert.deepEqual(ok(...args, "--challenge", manual.challenge, "--base", "HEAD",
    "--expect-benchmark", manual.benchmark, "--expect-confirmation", manual.confirmationFingerprint), preview);
  write("cost.txt", "6 ");
  // A manual preview can describe this other edit. A bundle preview must refuse it.
  assert.notEqual(ok(...bundle.preview.argv.slice(1)).workingSha256, manual.workingSha256);
  const changed = run(...args);
  assert.equal(changed.status, 1);
  assert.equal(changed.stdout, "");
  assert.match(changed.stderr, /edit.*bundle|bundle.*edit/i);
  assert.match(run(...preview.plan.argv.slice(1)).stderr, /plan changed/i);
  write("cost.txt", "6");
  write(file, "moved");
  const result = ok(...preview.plan.argv.slice(1));
  assert.equal(result.outcome, "improved");
  assert.equal(result.planFingerprint, manual.plan.fingerprint);
  assert.ok(!JSON.stringify(result).includes(file));
  assert.match(run("review", "--help").stdout, /--bundle.*--dry-run/);
});

test("review bundle uses local rules and never upgrades a missing validator", t => {
  const { ok, run, write, spec, save, commit, cwd } = confirmationProject(t);
  delete spec.validate;
  save();
  commit();
  write("cost.txt", "6");
  const manual = ok("review", "--base", "HEAD", "--dry-run");
  const native = reviewBundle(manual, true);
  const file = "native review.json";
  write(file, JSON.stringify(native));
  const args = ["review", "--bundle=" + join(cwd, file), "--dry-run"];
  const preview = ok(...args);
  assert.deepEqual(preview, { ...manual, bundle: { inputs: "matched" } });
  assert.equal(preview.budget.maxValidations, 0);
  assert.equal(preview.validation, "undeclared");
  assert.match(run(...args, "--require-validation").stderr, /validate/i);
  write(file, JSON.stringify(reviewBundle({...manual, validation: "pending"}, true)));
  assert.match(run(...args).stderr, /validat/i);
});

test("review bundle refuses contradictory pins, claims and commands without measuring", t => {
  const { ok, run, write, commit, cwd } = confirmationProject(t);
  const marker = join(cwd, "started");
  write("test.mjs", 'import fs from "node:fs";fs.writeFileSync(' + JSON.stringify(marker) + ',"started");');
  commit();
  write("cost.txt", "6");
  const manual = ok("review", "--base", "HEAD", "--require-validation", "--dry-run");
  const file = "private-review.json";
  const args = ["review", "--bundle", file, "--dry-run"];
  const pin = "a".repeat(64);
  const refused = (extra = []) => {
    const answer = run(...args, ...extra);
    assert.equal(answer.status, 1);
    assert.equal(answer.stdout, "");
    assert.doesNotMatch(answer.stderr, /private-review|private-warning/);
    assert.equal(existsSync(marker), false);
  };
  for (const change of [
    b => { b.state = "no-gain"; },
    b => { b.replayEvaluations = 3; },
    b => { b.replayValidations = 0; },
    b => { b.validation = "undeclared"; },
    b => { b.benchmark = pin; },
    b => { b.revision = "HEAD"; },
    b => { b.preview.baseSha256 = pin; },
    b => { b.preview.workingSha256 = b.digest = pin; },
    b => { b.preview.challenge = "bad name"; },
    b => { b.preview.argv.push("--expect-plan", pin); },
    b => { b.preview.command += " private-warning"; },
    b => { b.preview.confirmationFingerprint = [pin]; },
    b => { delete b.preview; },
  ]) {
    const item = reviewBundle(manual);
    change(item);
    write(file, JSON.stringify(item));
    refused();
  }
  for (const edit of [{benchmark: pin}, {confirmationFingerprint: pin}, {base: "b".repeat(40)}, {validation:"undeclared"}]) {
    write(file, JSON.stringify(reviewBundle({...manual, ...edit})));
    refused();
  }
  write(file, JSON.stringify(reviewBundle(manual)));
  for (const extra of [
    ["--challenge", "another"], ["--expect-confirmation", pin],
    ["--challenge", "default", "--expect-benchmark", pin], ["--bundle", file],
    ["--reproduce", [pin,pin,pin].join(".")], ["--expect-plan", pin],
  ]) refused(extra);
  for (const flags of [[], ["--expect-plan", manual.plan.fingerprint]]) {
    const r = run("review", "--bundle", file, ...flags);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--dry-run/);
    assert.equal(r.stdout, "");
    assert.equal(existsSync(marker), false);
  }
  assert.equal(ok(...args).bundle.inputs, "matched");
  assert.equal(existsSync(marker), false);
});

test("review bundle reads only bounded regular UTF-8 files and keeps diagnostics private", t => {
  const { ok, run, write, cwd } = confirmationProject(t);
  write("cost.txt", "6");
  const data = JSON.stringify(reviewBundle(ok("review", "--base", "HEAD", "--dry-run")));
  const file = "private-warning.json";
  const refused = () => {
    const r = run("review", "--bundle", file, "--dry-run");
    assert.equal(r.status, 1);
    assert.match(r.stderr, /review bundle/i);
    assert.doesNotMatch(r.stderr, /private-warning|Native stack|SyntaxError/);
    assert.equal(r.stdout, "");
  };
  refused();
  for (const raw of ["", "private-warning", "null", "[]", "{}", data + " ".repeat(262144),
    Buffer.concat([Buffer.from('{"private-warning":"'), Buffer.from([255]), Buffer.from('",'+data.slice(1))])]) {
    write(file, raw);
    refused();
  }
  renameSync(join(cwd, file), join(cwd, "invalid"));
  if (process.platform !== "win32") {
    write("other", data);
    symlinkSync("other", join(cwd, file));
    refused();
    renameSync(join(cwd, file), join(cwd, "redirected"));
  }
  mkdirSync(join(cwd, file));
  refused();
});

test("review withholds confirmation on ties, validation failures, losses and insufficient gains", t => {
  const {spec,ok,write,save,commit,run} = confirmationProject(t);
  spec.confirmation={flag:"--confirm"};
  write("score.mjs", 'import fs from "node:fs";if(process.argv.includes("--confirm"))throw Error("must not confirm");const n=Number(fs.readFileSync("cost.txt"));console.log(JSON.stringify({score:n===8?7:n}))');
  save();
  commit();
  for (const [value,reason] of [["8","tied"],["9","regressed"],["2","invalid"],["6","below-minimum"]]) {
    write("cost.txt",value);
    const {plan} = ok("review","--base","HEAD","--dry-run","--repeat","1","--min-gain","2");
    const result = run(...plan.argv.slice(1));
    assert.equal(result.status,1);
    const receipt = JSON.parse(result.stdout);
    assert.equal(receipt.confirmation.state,"skipped");
    assert.equal(receipt.outcome,"blocked");
    assert.equal(receipt.development.pairs[0].reason,reason);
    assert.match(receipt.markdown,/Confirmation skipped/i);
  }
});

test("review blocks a failed held-out guard even when the primary gain survives", t => {
  const {ok,write,run} = confirmationProject(t);
  write("cost.txt","5");
  const {plan}=ok("review","--base","HEAD","--dry-run","--repeat","1");
  const result=run(...plan.argv.slice(1));
  assert.equal(result.status,1);
  const receipt=JSON.parse(result.stdout);
  assert.equal(receipt.outcome,"blocked");
  assert.equal(receipt.confirmation.state,"blocked");
  assert.equal(receipt.confirmation.pairs[0].reason,"guard");
  assert.match(receipt.markdown,/quality/);
  assert.match(receipt.markdown,/cost/);
});

test("review rejects a secondary tradeoff before spending confirmation and supports maximizing", t => {
  const {ok,spec,write,save,commit,run} = confirmationProject(t);
  spec.confirmation={flag:"--confirm"};
  spec.direction="max";
  spec.criteria=[{name:"hits",direction:"max",weight:1},{name:"bytes",direction:"min",weight:0}];
  write("score.mjs",'import fs from "node:fs"; const hits=Number(fs.readFileSync("cost.txt"));console.log(JSON.stringify({metrics:{hits,bytes:hits===9?2:1}}))');
  save();
  commit();
  write("cost.txt","9");
  const blocked=run(...ok("review","--base","HEAD","--dry-run","--repeat","1").plan.argv.slice(1));
  assert.equal(blocked.status,1);
  const result=JSON.parse(blocked.stdout);
  assert.equal(result.development.pairs[0].reason,"criterion");
  assert.match(result.markdown,/bytes/);
  assert.equal(result.confirmation.state,"skipped");
  write("cost.txt","8");
  assert.equal(ok(...ok("review","--base","HEAD","--dry-run","--repeat","1","--min-gain","1").plan.argv.slice(1)).outcome,"improved");
});

test("review refuses stale or weakened plans and unsupported challenges before execution", t => {
  const {ok,run,write,spec,save,commit} = confirmationProject(t);
  assert.match(run("review","--base","HEAD","--dry-run").stderr,/unchanged|identical/i);
  write("cost.txt","6");
  const {plan}=ok("review","--base","HEAD","--dry-run","--repeat","2","--require-validation");
  const args=plan.argv.slice(1);
  assert.match(run("review","--base","HEAD").stderr,/--dry-run/);
  assert.match(run(...args,"--dry-run").stderr,/--dry-run/);
  assert.match(run(...args,"--min-gain","1").stderr,/once/);
  for (const changed of [args.filter(x=>x!=="--require-validation"),args.map(v=>v==="2"?"1":v),args.map((v,i)=>args[i-1]==="--min-gain"?"1":v)]) {
    const refused=run(...changed);
    assert.equal(refused.status,1);
    assert.match(refused.stderr,/plan changed/i);
    assert.equal(refused.stdout,"");
  }
  for (const invalid of [["--repeat","0"],["--repeat","2","--repeat","3"],["--min-gain","-1"],["--min-gain","1e999"],["--min-gain","1e-999"],["--expect-plan","short"],["--base-evaluator","x=y"]])
    assert.equal(run("review","--base","HEAD","--dry-run",...invalid).status,1);
  write("cost.txt","5");
  assert.match(run(...args).stderr,/plan changed/i);
  write("holdout.txt","11");
  assert.match(run(...args).stderr,/fixed inputs/i);
  delete spec.validate;
  save();
  commit();
  write("cost.txt","6");
  assert.match(run("review","--base","HEAD","--dry-run","--require-validation").stderr,/validate/i);
  assert.equal(ok("review","--base","HEAD","--dry-run").budget.maxValidations,0);
  spec.status="guard";
  save();
  commit();
  write("cost.txt","5");
  assert.match(run("review","--base","HEAD","--dry-run").stderr,/guard/i);
  delete spec.confirmation;
  save();
  assert.match(run("review","--base","HEAD","--dry-run").stderr,/confirmation/i);
});

test("review stops if the chosen edit changes between development and confirmation", t => {
  const {ok,run,write,commit,cwd} = confirmationProject(t);
  write("score.mjs",'import fs from "node:fs";if(process.argv.includes("--confirmation"))throw Error("unexpected confirmation");fs.writeFileSync('+JSON.stringify(join(cwd,"cost.txt"))+',"4");console.log(JSON.stringify({score:Number(fs.readFileSync("cost.txt"))}))');
  commit();
  write("cost.txt","6");
  const {plan}=ok("review","--base","HEAD","--dry-run","--repeat","1");
  const refused=run(...plan.argv.slice(1));
  assert.equal(refused.status,1);
  assert.match(refused.stderr,/plan changed/i);
  assert.equal(refused.stdout,"");
});

test("review reproduction carries one exact, preview-only instruction for the next reviewer", (t) => {
  const { ok, run, write, cwd } = confirmationProject(t);
  write("cost.txt", "6");
  const first = ok(
    "review",
    "--base",
    "HEAD",
    "--repeat",
    "1",
    "--min-gain",
    "1",
    "--require-validation",
    "--dry-run",
  );
  const receipt = ok(...first.plan.argv.slice(1));
  assert.ok(
    receipt.reproduce?.argv,
    "emit a reproducible preview in the receipt",
  );
  assert.equal(receipt.reproduce.command, receipt.reproduce.argv.join(" "));
  assert.ok(receipt.markdown.includes(receipt.reproduce.command));
  assert.match(receipt.resultFingerprint, /^[a-f0-9]{64}$/);
  assert.equal(receipt.reproduce.argv[0], "aptllm");
  assert(receipt.reproduce.argv.includes("--dry-run"));
  assert(!receipt.reproduce.argv.includes("--expect-plan"));
  assert(
    receipt.reproduce.argv.includes(
      [receipt.planFingerprint, receipt.developmentFingerprint, receipt.resultFingerprint].join("."),
    ),
  );
  assert(!receipt.markdown.includes(cwd));
  const preview = ok(...receipt.reproduce.argv.slice(1));
  assert.equal(preview.reproduction.state, "pending");
  assert.equal(preview.reproduction.expectedResult, receipt.resultFingerprint);
  assert.equal(preview.reproduction.originalPlan, receipt.planFingerprint);
  assert.deepEqual(preview.budget, first.budget);
  assert.deepEqual(preview.policy, first.policy);
  assert.notEqual(preview.plan.fingerprint, first.plan.fingerprint);
  const repeated = ok(...preview.plan.argv.slice(1));
  assert.equal(repeated.reproduction.state, "matched");
  assert.equal(repeated.resultFingerprint, receipt.resultFingerprint);
  assert.equal(repeated.outcome, "improved");
  assert.equal(repeated.planFingerprint, preview.plan.fingerprint);
  assert.equal(repeated.reproduce.command, receipt.reproduce.command);
  assert.match(repeated.markdown, /Matched the recorded measurements/);
  const args = preview.plan.argv.slice(1);
  const pair = args.indexOf("--reproduce");
  for (const updated of [
    args.toSpliced(pair, 2),
    args.map((s, i) => (i === pair + 1 ? s.slice(0, 65) + "0".repeat(64) + s.slice(129) : s)),
    args.map((s, i) => (i === pair + 1 ? s.slice(0, 130) + "0".repeat(64) : s)),
    args.filter((s) => s !== "--require-validation"),
  ]) {
    const r = run(...updated);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /plan changed/i);
    assert.equal(r.stdout, "");
  }
  write("cost.txt", "5");
  const drift = run(...receipt.reproduce.argv.slice(1));
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /plan changed/i);
  assert.equal(drift.stdout, "");
});

test("review reproduction distinguishes a changed guard value even with an identical decision and gain", (t) => {
  const { ok, write, run, cwd, commit } = confirmationProject(t);
  const probe = join(cwd, "side.txt");
  write("side.txt", "6");
  write(
    "score.mjs",
    'import fs from "node:fs";const cost=Number(fs.readFileSync("cost.txt"));const quality=Number(fs.readFileSync(' +
      JSON.stringify(probe) +
      "));console.log(JSON.stringify({score:cost,metrics:{cost,quality}}))",
  );
  commit();
  write("cost.txt", "6");
  const preview = ok("review", "--base", "HEAD", "--repeat", "1", "--dry-run");
  const got = ok(...preview.plan.argv.slice(1));
  assert.ok(got.reproduce);
  write("side.txt", "7");
  const other = ok(...got.reproduce.argv.slice(1));
  const diff = run(...other.plan.argv.slice(1));
  assert.equal(diff.status, 1);
  const result = JSON.parse(diff.stdout);
  assert.equal(result.confirmation.state, "passed");
  assert.equal(result.reproduction.state, "different");
  assert.notEqual(result.resultFingerprint, got.resultFingerprint);
  assert.equal(result.outcome, "blocked");
  assert.match(result.markdown, /differ/i);
  assert.match(diff.stderr, /differ/i);
  assert.equal(result.reproduce, undefined);
});

test("review reproduction of a negative result cannot promote it", (t) => {
  const { ok, run, write } = confirmationProject(t);
  write("cost.txt", "9");
  const plan = ok(
    "review",
    "--base",
    "HEAD",
    "--repeat",
    "1",
    "--dry-run",
  ).plan;
  const receipt = JSON.parse(run(...plan.argv.slice(1)).stdout);
  assert.ok(receipt.reproduce);
  const repeat = ok(...receipt.reproduce.argv.slice(1));
  const result = run(...repeat.plan.argv.slice(1));
  assert.equal(result.status, 1);
  const second = JSON.parse(result.stdout);
  assert.equal(second.reproduction.state, "matched");
  assert.equal(second.outcome, "blocked");
  assert.equal(second.confirmation.state, "skipped");
  for (const invalid of [
    "",
    "x",
    "0".repeat(64),
    "0".repeat(64) + ".x",
    "a".repeat(64) + "." + "B".repeat(64),
  ]) {
    const declined = run(
      "review",
      "--base",
      "HEAD",
      "--dry-run",
      "--reproduce=" + invalid,
    );
    assert.equal(declined.status, 1);
    assert.match(declined.stderr, /--reproduce/);
    assert.equal(declined.stdout, "");
  }
});


test("review reproduction skips confirmation when even a zero-weight measurement changes on development", (t) => {
  const { ok, run, write, spec, save, commit, cwd } = confirmationProject(t);
  spec.confirmation = { flag: "--confirm" };
  spec.criteria = [
    { name: "cost", direction: "min", weight: 1 },
    { name: "size", direction: "min", weight: 0 },
  ];
  write("size.txt", "10");
  write("score.mjs", 'import fs from "node:fs";const cost=Number(fs.readFileSync("cost.txt")), size=Number(fs.readFileSync(' +
    JSON.stringify(join(cwd,"size.txt")) + '));if(process.argv.includes("--confirm")&&size!==10)throw Error("unexpected confirmation");console.log(JSON.stringify({metrics:{cost,size}}))');
  save();
  commit();
  write("cost.txt", "6");
  const preview = ok("review", "--base", "HEAD", "--repeat", "1", "--dry-run");
  const receipt = ok(...preview.plan.argv.slice(1));
  write("size.txt", "12");
  const next = ok(...receipt.reproduce.argv.slice(1));
  const rerun = run(...next.plan.argv.slice(1));
  assert.equal(rerun.status, 1);
  assert.doesNotMatch(rerun.stderr,/unexpected confirmation/);
  const result = JSON.parse(rerun.stdout);
  assert.equal(result.outcome,"blocked");
  assert.equal(result.development.state,"passed");
  assert.equal(result.confirmation.state,"skipped");
  assert.equal(result.reproduction.state,"different");
  assert.match(result.markdown,/development measurements differ/i);
  assert.equal(result.reproduce,undefined);
  assert(!result.markdown.includes(cwd));
});


test("review checks a separate confirmation fingerprint before any measurement and preserves it for the reviewer", (t) => {
  const { ok, run, write } = confirmationProject(t);
  write("cost.txt", "6");
  const args = ["review", "--base", "HEAD", "--repeat", "1", "--dry-run"];
  const first = ok(...args);
  const pin = first.confirmation.fingerprint;
  const declared = ok(...args, "--expect-confirmation", pin);
  assert.equal(declared.plan.fingerprint, first.plan.fingerprint);
  function pinned(argv) {
    assert.equal(argv.filter((v) => v === "--expect-confirmation").length, 1);
    assert.equal(argv[argv.indexOf("--expect-confirmation") + 1], pin);
  }
  pinned(declared.plan.argv);
  const measured = ok(...declared.plan.argv.slice(1));
  pinned(measured.reproduce.argv);

  for (const value of ["", "a".repeat(63), "0".repeat(64)]) {
    const result = run(...args, "--expect-confirmation=" + value);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /expect-confirmation|confirmation changed/i);
  }

  const mismatch = run(
    ...declared.plan.argv.slice(1).map((v) => (v === pin ? "0".repeat(64) : v)),
  );
  assert.equal(mismatch.status, 1);
  assert.equal(mismatch.stdout, "");
  assert.match(mismatch.stderr, /confirmation changed/i);
});

test("confirmation setup previews exactly the written rules, then keeps the holdout out of development", (t) => {
  const { cwd, run, ok, write, commit } = stagedProject(t);
  mkdirSync(join(cwd, "data"));
  write("data/dev.txt", "1");
  write("data/hold out.txt", "10");
  write(
    "test.mjs",
    'import fs from "node:fs";if(fs.existsSync("data/hold out.txt"))throw Error("holdout reached validation");if(Number(fs.readFileSync("cost.txt"))<3)process.exit(1)',
  );
  write(
    "score.mjs",
    'import fs from "node:fs";const hold=process.argv.includes("--confirmation");if(fs.existsSync("data/hold out.txt")!==hold)throw Error("wrong inputs");const score=Number(fs.readFileSync("cost.txt"))+Number(fs.readFileSync(hold?"data/hold out.txt":"data/dev.txt"));console.log(JSON.stringify({score,metrics:{accuracy:1,bytes:score}}))',
  );
  commit();
  const named = ["--challenge", "tune"];
  const args = [
    "cost.txt",
    "min",
    "score.mjs",
    "test.mjs",
    "--command",
    '["node","score.mjs"]',
    "--validate",
    '["node","test.mjs"]',
    "--include",
    "data",
    "--holdout",
    "./data/hold out.txt",
    "--confirm-flag=--confirmation",
    "--confirm-guard",
    "accuracy:max:0.05",
    "--confirm-guard",
    "bytes:min",
  ];
  const setup = [...named, "setup", ...args, "--manifest-only"];
  const file = join(cwd, "challenges/tune/aptllm.json");
  const preview = run(...setup, "--dry-run");
  assert.equal(preview.status, 0, preview.stderr);
  assert(!existsSync(file));
  const confirmation = preview.stdout.match(
    /^Confirmation ([a-f0-9]{64})$/m,
  )?.[1];
  assert(confirmation);
  const trial = ok(...named, "try", ...args);
  assert.equal(trial.score, 8);
  assert.equal(trial.provisional, true);
  assert(!existsSync(file));
  const made = run(...setup);
  assert.equal(made.status, 0, made.stderr);
  const bytes = readFileSync(file, "utf8");
  assert(
    preview.stdout.includes("Proposed challenges/tune/aptllm.json\n" + bytes),
  );
  const spec = JSON.parse(bytes);
  assert.deepEqual(spec.inputs, ["score.mjs", "test.mjs", "data/dev.txt"]);
  assert.deepEqual(spec.confirmation, {
    flag: "--confirmation",
    inputs: ["data/hold out.txt"],
    guards: [
      { metric: "accuracy", direction: "max", tolerance: 0.05 },
      { metric: "bytes", direction: "min", tolerance: 0 },
    ],
  });
  assert.equal(ok(...named, "baseline").score, 8);
  commit();
  write("cost.txt", "6");
  const plan = ok(
    ...named,
    "review",
    "--base",
    "HEAD",
    "--repeat",
    "1",
    "--require-validation",
    "--expect-confirmation",
    confirmation,
    "--dry-run",
  ).plan;
  const result = ok(...plan.argv.slice(1));
  assert.equal(result.outcome, "improved");
  assert.equal(result.development.pairs[0].working, 7);
  assert.equal(result.confirmation.pairs[0].working, 16);
  assert.equal(result.confirmation.pairs[0].guards.length, 2);
  write("data/hold out.txt", "20");
  assert.equal(ok(...named, "check").benchmark, result.benchmark);
  assert.match(run(...plan.argv.slice(1)).stderr, /confirmation changed/i);
});

test("confirmation setup accepts a built-in split, supports shorthand and preserves owner files", (t) => {
  const { cwd, run, write } = stagedProject(t);
  write("private.txt", "separate");
  const build = (name, ...args) =>
    run(
      "--challenge",
      name,
      "setup",
      "cost.txt",
      "score.mjs",
      "min",
      "--manifest-only",
      ...args,
    );
  const read = (name) =>
    JSON.parse(
      readFileSync(join(cwd, "challenges", name, "aptllm.json"), "utf8"),
    );
  assert.equal(build("a", "--holdout", "private.txt").status, 0);
  assert.deepEqual(read("a").confirmation, {
    flag: "--confirm",
    inputs: ["private.txt"],
    guards: [],
  });
  assert.equal(build("a", "--confirm-flag=--confirm").status, 1);
  assert.deepEqual(read("a").confirmation.inputs, ["private.txt"]);
  assert.equal(build("b", "--confirm-flag=--confirmation").status, 0);
  assert.deepEqual(read("b").confirmation, {
    flag: "--confirmation",
    inputs: [],
    guards: [],
  });
  assert.equal(build("c", "--confirm-guard", "bytes:min").status, 0);
  assert.equal(read("c").confirmation.flag, "--confirm");
  assert.equal(build("d").status, 0);
  assert(!Object.hasOwn(read("d"), "confirmation"));
  for (const cmd of ["setup", "try"]) {
    const help = run(cmd, "--help");
    for (const flag of ["--holdout", "--confirm-flag", "--confirm-guard"])
      assert(help.stdout.includes(flag));
  }
});

test("confirmation setup rejects ambiguous boundaries and malformed guards before writing", (t) => {
  const { cwd, write, run } = stagedProject(t);
  write("held.txt", "held");
  const setup = [
    "--challenge",
    "test",
    "setup",
    "cost.txt",
    "min",
    "score.mjs",
    "--manifest-only",
  ];
  const argv = ["--command", '["node","score.mjs"]'];
  for (const extra of [
    ["--holdout", "held.txt", "--command", '["node","score.mjs","--confirm"]'],
    ...[
      ["--holdout", "cost.txt"],
      ["--holdout", "SCORE.mjs"],
      ["--holdout", "held.txt", "--holdout", "held.txt"],
      ["--holdout", "not-here.txt"],
      ["--holdout", "../parent.txt"],
      ["--holdout", "credentials/report"],
      ["--holdout", "challenges/test/aptllm.json"],
      ["--holdout", "held.txt", "--editable", "held.txt"],
      ["--confirm-flag=--holdout"],
      ["--confirm-flag=--confirm", "--confirm-flag=--confirmation"],
      ["--confirm-guard", "x:max", "--confirm-guard", "x:min"],
      ["--confirm-guard", ""],
      ...[
        "1bad:max",
        "max:x",
        "x:max:",
        "x:min:1:2",
        "x:min:-0.1",
        "x:min:1e500",
        "x:min:1e-600",
        "x:max:NaN",
        "x > y:max",
      ].map((s) => ["--confirm-guard", s]),
      Array.from({ length: 17 }, (_, i) => ["--holdout", i + ".txt"]).flat(),
    ].map((a) => [...argv, ...a]),
  ]) {
    const result = run(...setup, ...extra);
    assert.equal(result.status, 1, JSON.stringify(extra));
    assert.equal(result.stdout, "");
    assert(!existsSync(join(cwd, "challenges/test/aptllm.json")));
  }
  for (const mode of ["--invite-only", "--all"]) {
    assert.equal(run("setup", mode, "--holdout", "held.txt").status, 1);
  }
});

test("guide offers alternative dry runs with the actual bounds and no project execution", (t) => {
  const { ok, run, spec, save, write, cwd } = confirmationProject(t);
  write("cost.txt", "6");
  const brief = ok("guide", "--json");
  const { compare, review, confirm } = brief.previews;
  assert.deepEqual(Object.keys(brief.previews).sort(), [
    "compare",
    "confirm",
    "review",
  ]);
  for (const option of [compare, review, confirm]) {
    const argv = option.argv;
    assert.deepEqual(argv.slice(0, 5), [
      "aptllm",
      "--challenge",
      "default",
      "--expect-benchmark",
      brief.benchmark,
    ]);
    assert(argv.includes("--dry-run"));
    assert(!argv.includes("--expect-plan"));
    assert(!argv.includes("--validate"));
    assert.deepEqual(argv.slice(6, 8), ["--base", "HEAD"]);
    assert.equal(option.budget.maxMeasurements, option.budget.maxValidations);
    const preview = ok(...argv.slice(1));
    assert(preview.dryRun);
    assert.equal(preview.benchmark, brief.benchmark);
    assert(preview.plan.argv.includes("--expect-plan"));
    assert.deepEqual(preview.budget, option.budget);
    if (option === review) {
      assert.equal(option.budget.maxMeasurements, 8);
      assert(preview.policy.requireValidation);
    } else {
      assert.equal(option.budget.maxMeasurements, option === confirm ? 2 : 6);
      assert.equal(!!preview.confirmation, option === confirm);
      assert.equal(preview.budget.developmentPairs, option === confirm ? 0 : 3);
      assert.equal(preview.budget.confirmationPairs, option === confirm ? 1 : 0);
    }
  }
  assert.doesNotMatch(
    JSON.stringify(brief.previews),
    /score\.mjs|test\.mjs|holdout\.txt|quality/,
  );
  assert.equal(existsSync(join(cwd, ".aptllm")), false);
  const marker = join(cwd, "started");
  write(
    "test.mjs",
    'import {writeFileSync} from "node:fs";writeFileSync(' +
      JSON.stringify(marker) +
      ',"unexpected");',
  );
  const stale = run(...review.argv.slice(1));
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /benchmark/i);
  assert.equal(existsSync(marker), false);
  spec.confirmation = {
    flag: "--confirm",
    inputs: ["not-on-this-machine.txt"],
  };
  save();
  assert(ok("guide", "--json").previews.review);
  spec.status = "guard";
  save();
  assert.deepEqual(Object.keys(ok("guide", "--json").previews).sort(), [
    "compare",
    "confirm",
  ]);
  delete spec.status;
  delete spec.validate;
  save();
  const noGate = ok("guide", "--json").previews;
  assert(!noGate.review.argv.includes("--require-validation"));
  for (const option of Object.values(noGate))
    assert.equal(option.budget.maxValidations, 0);
  delete spec.confirmation;
  save();
  assert.deepEqual(Object.keys(ok("guide", "--json").previews), ["compare"]);
  spec.confirmation = { flag: "--unsupported" };
  save();
  const invalid = ok("guide", "--json");
  assert(invalid.confirmationError);
  assert.deepEqual(invalid.previews, {});
});

test("top-level help starts with inspection and explains final review and replay", (t) => {
  const { run } = stagedProject(t);
  const help = run("--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^AptLLM/);
  assert.match(
    help.stdout,
    /aptllm list[\s\S]*aptllm .*guide[\s\S]*aptllm .*baseline/,
  );
  assert.match(help.stdout, /--reproduce/);
  assert.match(help.stdout, /review --base REV --dry-run/);
  assert.match(help.stdout, /--expect-benchmark SHA256.*review/);
  assert.match(run("guide", "--help").stdout, /previews/);
});
