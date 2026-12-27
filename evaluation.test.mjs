import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvaluator } from "./bin/supervise.mjs";
import { summarize } from "./bin/measurements.mjs";
import { workflowContent } from "./bin/workflow.mjs";

test("manual template is the pinned generator output", () => {
  assert.equal(
    readFileSync(new URL("./kit/aptllm-report.yml", import.meta.url), "utf8").replaceAll("\r\n", "\n"),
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

test(
  "timeout stops the worker as well as its waiting parent",
  async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "aptllm-timeout-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const script =
      "require('node:fs').writeFileSync('started','1');setTimeout(()=>require('node:fs').writeFileSync('late','1'),2500)";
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
    await new Promise((done) => setTimeout(done, 2650));
    assert(!existsSync(join(cwd, "late")));
  },
);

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
