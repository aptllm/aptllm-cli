# AptLLM CLI and GitHub Action

**Find out whether a change is worth merging.** Compare your edit with a Git commit, check that the improvement holds up on separate inputs and give a reviewer the commands to repeat the decision. Local use needs no account.

[Install the CLI](#install) with Node.js 24+ and npm. Work in a trusted checkout with your project's toolchain and no secrets.

- **Join a project.** Run `aptllm list` at the repository root. Pick a name and run `aptllm --challenge NAME guide` to see what you can edit. These commands run no project code.
- **Compare one edit.** Run `aptllm --challenge NAME compare --base HEAD --repeat 3 --progress --dry-run`. Inspect the budget and files, run the project's tests and use the returned `plan.command` once. Both sides use the working evaluator. HEAD supplies the committed solution. Unstaged edits count.
- **Make a decision.** For an open challenge with a separate confirmation step, [review the selected edit](#review-one-selected-edit) before asking someone else to [repeat the decision](#reproduce-a-review-in-another-checkout). Use a combined review or separate comparisons. Reserve confirmation for one change.
- **Bring your own benchmark.** Start with [a test](#start-with-a-test) and [preview setup](#preview-a-benchmark-you-already-run) before writing files.

Matching solution hashes mean the measured bytes are identical. Check `changedModes` for executable flag changes. Review scores, warnings, hashes and changed inputs before including them in a pull request.

[Validate an existing challenge PR](https://github.com/aptllm/aptllm-cli/blob/main/REVIEW.md) from a clean checkout, including when an agent cannot write to the original repository.

[Publish from GitHub](#publish-from-github) · [Keep measurements private](#optional-github-reporting)

## Challenge format

Version 0.15.0 uses `aptllm.json` at the repository root or `challenges/NAME/aptllm.json`. Select a named challenge with `--challenge NAME`. If you used a preview build, review the manifest paths, workflow references and `.github/aptllm-*` helpers before switching.

## Install

From a fresh directory with curl, shasum, npm and Node.js 24 or later, run

```sh
release=https://github.com/aptllm/aptllm-cli/releases/download/v0.15.0 &&
curl -fsSLO "$release/aptllm-cli-0.15.0.tgz" &&
curl -fsSLO "$release/SHA256SUMS" &&
shasum -a 256 -c SHA256SUMS &&
npm install -g --ignore-scripts ./aptllm-cli-0.15.0.tgz &&
aptllm --version
```

Confirm the printed version matches the release you chose. If you see an older version, use `command -v aptllm` to check which installation your shell finds first.

## Start with a test

Before chasing a score, write a failing test for the production path. [Declare a validation command](#validation-before-measurement), confirm that it catches a wrong result and a shortcut, then compare the smallest fix. Use a regression guard when preserving behavior is the goal.

## Use an existing project layout

Keep source, test fixtures and measurement tools where they already live. Put a single `aptllm.json` at the root, or put only the manifests in `challenges/NAME/aptllm.json` for multiple objectives. All file paths are relative to the repository root, even for named challenges. A manifest works with any language whose evaluator can run a command and print JSON.

For example, a route planner could keep its editable policy in a package, the scoring program in a shared tools directory and a fixed set of trips in a data directory.

```json
{
  "title": "Reduce delivery distance",
  "metric": "Total kilometers",
  "direction": "min",
  "solution": "packages/planner/policy.toml",
  "inputs": ["tools/distance.py", "data/trips.csv"],
  "evaluate": ["python3", "-I", "tools/distance.py", "data/trips.csv"],
  "timeoutMs": 30000
}
```

Run `aptllm check --all` before executing anything. After reviewing the code, use `aptllm baseline --all` locally or in any CI system. Both return JSON. Neither needs GitHub credentials. Select one challenge with `aptllm --challenge NAME baseline`. Use `aptllm schema` for editor integration. The CLI also checks paths, file sizes and scoring rules that JSON Schema cannot fully express.

To create the example from the command line, preview this command, then remove `--dry-run` to write just the manifest.

```sh
aptllm setup packages/planner/policy.toml min tools/distance.py data/trips.csv \
  --title 'Reduce delivery distance' --metric 'Total kilometers' \
  --command '["python3","-I","tools/distance.py","data/trips.csv"]' \
  --manifest-only --dry-run
```

`--command` accepts an executable and literal arguments as a JSON array. It replaces extension detection. List each required file explicitly, including the evaluator. Use a tool's own package or working-directory option when needed. The evaluator runs at the root of a temporary copy of the selected files and should print a result like `{"score":123.5}` to stdout. Send diagnostics to stderr. Install dependencies separately. This is trusted code execution.

For a Git project, repeat `--include PATH` to expand selected tracked directories or files during `try` or `setup`. The CLI uses current working file contents, skips the selected editable files, and appends sorted, deduplicated paths after explicit inputs. Preview the list and sizes before writing. Files added later require a new review. Plain input lists work without Git.

The array form measures one editable text file up to 256 KiB against up to 64 fixed files of at most 1 MiB each. The manifest and fixed files together must fit in 8 MiB. Paths use letters, digits, underscores, spaces, dots, slashes and hyphens. Symlinks and traversal are rejected. A project that needs a full checkout should retain its native verification alongside this focused benchmark.

## Multiple editable files and large datasets

Use `--editable PATH` once per additional file a contributor can change. Keep the first solution path and up to 15 additional files in the same order for `try` and `setup`. List the evaluator, tests and other fixed inputs separately. A path cannot be both fixed and editable.

```sh
aptllm try packages/planner/policy.toml tools/distance.py min data/trips.csv --editable packages/planner/constraints.toml
aptllm setup packages/planner/policy.toml tools/distance.py min data/trips.csv --editable packages/planner/constraints.toml --dry-run
```

This example assumes the program reads the inputs from the repository root. Use `--command` to pass literal arguments to an existing program. Review the preview before dropping `--dry-run`. If you already have a manifest, review changes to its `evaluate.editable` list directly. Changing the set of editable files changes the benchmark. Use the [validation checks](#validation-before-measurement) to verify each one.

Use an object for `evaluate` when a package needs its own working directory, several editable files, literal environment settings or a dataset outside Git. Start with a manifest in a local checkout. For example, this package reads a cached three-byte test fixture containing `abc`.

```json
{
  "title": "Reduce route cost",
  "metric": "Cost",
  "direction": "min",
  "solution": "packages/planner/policy.toml",
  "inputs": ["tools/distance.py", "packages/planner/requirements.lock"],
  "evaluate": {
    "command": ["python3", "-I", "../../tools/distance.py", "data/trips.bin"],
    "cwd": "packages/planner",
    "editable": ["packages/planner/constraints.toml"],
    "env": {"OMP_NUM_THREADS": "1"},
    "datasets": [{
      "path": "packages/planner/data/trips.bin",
      "bytes": 3,
      "sha256": "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    }]
  },
  "timeoutMs": 30000
}
```

Only `command` is required inside the object. All declared paths are repository-relative. The command arguments resolve from `cwd`, which defaults to the staged root. Include your dependency lockfiles in `inputs` and prepare a matching runtime separately. Use `env` for public, literal, uppercase settings. Toolchain, runtime, credential and loader settings are reserved. The CLI stages only declared files, preserving the owner execute flag. Timeouts and interruptions stop the evaluator process group on POSIX. On Windows the CLI uses [taskkill /T](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/taskkill) on a running evaluator and reports a failed tree cleanup. Evaluators must wait for their workers before exiting. Detached processes and workers left behind by a Windows parent that has already exited may outlive the run. Keep secrets out of the manifest. The benchmark covers the declared settings, editable paths, dataset identities and fixed inputs. It cannot attest to the installed runtime.

Prepare data separately using your project's existing source and license instructions. Store each object under its lowercase SHA-256 in an absolute cache directory outside the checkout. For the example fixture run

```sh
export APTLLM_DATA_DIR="$(mktemp -d)"
printf abc > "$APTLLM_DATA_DIR/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
aptllm check
aptllm baseline
# Edit policy.toml, constraints.toml or both.
aptllm compare --base HEAD --repeat 2
```

- Declare up to 15 extra editable text files, each up to 256 KiB. Compare reads the entire set from the base commit and the working tree. Every path must exist on both sides.
- Declare up to 16 dataset objects totaling 8 GiB. A new digest selects a new dataset version. Check streams and verifies each object without running the evaluator. Every evaluation verifies a fresh copy before starting. Budget temporary disk space for the full dataset.
- The CLI never fetches or uploads cached data. The evaluator is trusted local code with your user's privileges, including filesystem and network access. Use an isolated runner for untrusted changes.
- Use CLI 0.5.0 or later and confirm your host supports execution profiles before merging one into a connected branch. Generate reporting with `aptllm setup --all`. Prepare the runtime and set `APTLLM_DATA_DIR` in the evaluation job when using datasets. Keep all data preparation out of the reporting job. The single-file volunteer runner does not accept profiles.

## Review staged dependencies

The evaluator's file extension selects the command. Your solution can use a different language. For a standalone evaluator, make the following tools available locally and in your workflow's evaluation job.

| Evaluator | Command or compiler |
| --- | --- |
| Python `.py` | `python3` |
| JavaScript `.js`, `.mjs`, `.cjs` | `node` |
| TypeScript `.ts`, `.tsx`, `.mts` | `bun` |
| Bash `.sh` | `bash` |
| Ruby `.rb` | `ruby` |
| Java `.java` | `java` with source-file launch support |
| Swift `.swift` | `swift` |
| Go `.go` | `go run` |
| Rust `.rs` | Bash and `rustc` |
| C `.c` | Bash and `cc` with C17 support |
| C++ `.cc`, `.cxx`, `.cpp` | Bash and `c++` with C++17 support |

For a package build, a test harness or another language, use `--command` and declare the files it needs. Pin your dependencies and provide the same tools on every machine. Keep setup steps in the evaluation job. Run `aptllm check` to review the configuration, then run `aptllm baseline` in a trusted checkout to exercise the actual tools. A successful static check can still leave a missing compiler or dependency.

`try` and `setup` remove a leading `./` from positional file paths. Both generate the same title from the challenge name or use “Improve” and the solution path for the default challenge. Set `--title` to override it. A positional Python evaluator becomes `python3 ./FILE`. With `--command`, each argument is literal. Different paths or interpreter flags can change the fingerprint. List script files and local imports in the fixed inputs.

For standalone Rust evaluators the generated compiler command uses a literal edition in the root Cargo package or inherited workspace package. It falls back to 2021. Check the preview if a nested crate uses another edition. Cargo hints inspect simple literal member and exclusion lists. Review globs and custom targets manually. `excludedFromCargoWorkspace` marks benchmarks under explicitly excluded directories. Scanning never runs Cargo. Use `--include DIR` with `setup --dry-run` to review tracked files before staging. Keep the 64-input limit in mind.

Use fresh build directories for paired measurements. Keep any warm development build separate for each checkout. Rebuild both revisions in clean directories before reporting a gain and run the owning project's tests. A cached report cannot establish that the current code passes.

## Keep a challenge local

Run `aptllm --challenges-dir .strategy --challenge local-bench check` to read `.strategy/local-bench/aptllm.json`. Use the same flags with `baseline` or `compare --base HEAD --dry-run`. Paths inside the manifest remain relative to the repository root. Keep the directory ignored in Git. This option does not change Git settings, install workflows or enable hosted discovery. A local manifest missing from the base will appear in `changedInputs`.

## Preview a benchmark you already run

Run `aptllm scan .` to find existing checks. Choose a production file, a test that exits nonzero on an incorrect shortcut and an evaluator that prints JSON with a finite `score`. Keep their dependencies in the fixed inputs. From a trusted checkout substitute the actual files and commands.

```sh
aptllm --challenge latency setup src/kernel.py min tests/check.py bench.py \
  --command '["python3","-I","-B","bench.py"]' \
  --validate '["python3","-I","-B","tests/check.py"]' \
  --title "Reduce latency" --metric "Milliseconds" --dry-run
```

Review the proposed manifest, README link, validation steps and optional manual workflow together. Use `--no-workflow` for a local guide and badge without touching CI. If the README itself affects scoring, use `--manifest-only` and copy `aptllm --challenge latency guide` to a separate page. Preview first, then remove `--dry-run` only for the files you intend to write. Review `git diff` and new files before committing. The preview cannot prove that a command runs or that the benchmark rejects invalid changes.

### Reserve a final check

If the same evaluator can switch workloads, keep the final inputs separate from development. For example, a Python evaluator could read one file for development and a second file only when the CLI appends `--confirm`. In that mode it must print the score and any guard metrics, such as accuracy in `metrics.accuracy`. Test the switch yourself.

```sh
aptllm --challenge latency setup src/kernel.py min tests/check.py bench.py data/dev.csv \
  --command '["python3","-I","-B","bench.py"]' \
  --validate '["python3","-I","-B","tests/check.py"]' \
  --holdout data/final.csv --confirm-guard accuracy:max:0.01 \
  --metric "Milliseconds" --manifest-only --dry-run
```

- Repeat `--holdout PATH` for up to 16 files, at most 8 MiB combined. Leave them out of the ordinary input list. Folder expansion through `--include` skips the named files. Commit only data you have permission to share.
- For an evaluator that accepts `--confirmation`, add `--confirm-flag=--confirmation`. For a built-in split without extra files, use `--confirm-flag=--confirm`. Keep both switches out of the ordinary command.
- Repeat `--confirm-guard METRIC:DIRECTION[:TOLERANCE]` for secondary checks. Use `min` or `max`. Tolerance is an absolute loss in that metric's units and defaults to zero. Here a drop in accuracy greater than 0.01 blocks a gain in speed.

With these options, setup checks the local files and prints separate development and confirmation fingerprints. It runs no evaluator. Verify both, review the proposed manifest and remove `--dry-run` to write it. With `try` the same options reserve the split but run only development. Old clients may lack these options. Check `aptllm setup --help` first.

Staging keeps held-out files out of the development directory. It cannot isolate untrusted code or prove that two workloads differ. Run in a trusted, isolated environment, keep the final data out of search, and [review one selected edit](#review-one-selected-edit).

## Give an agent a local task

Run `aptllm --challenge NAME guide` to see the manifest, editable files, scoring direction and local commands for a configured challenge. Start with the static file check. Review the test and evaluator before running project code. Record a baseline before editing. The guide also includes a copyable agent request. It works with custom CI and manifest-only setup and leaves your repository, workflows and agent instructions untouched.

For a structured brief use `aptllm --challenge NAME guide --json`. It describes scope, timeout per command, validation, confirmation and runner compatibility. It omits evaluator and test arguments and file contents. File names, identifiers and metric labels can still be private. A task with mandatory validation uses CLI comparisons. Older workers can skip the gate even when they accept the manifest. Verify the working solution and an expected rejection before trusting a gain. For other tasks, compatibility describes the manifest shape. Review the [Runner prerequisites](https://github.com/aptllm/aptllm-runner#reproduce-a-benchmark) and verify the installed revision, data and toolchain before starting a search. Use the CLI for paired edits to working files.

The `previews` object gives an agent a choice of dry runs against HEAD. Use `compare` for three development pairs. Where supported, choose `review` for three pairs plus one conditional confirmation, or `confirm` if you already measured development. Each entry has `argv` and a `budget` with maximum measurement and validation counts. A declared validator is required in the suggested combined review. An invalid confirmation declaration leaves `previews` empty.

Pass the chosen `argv` as literal arguments without a shell. Previewing checks the current benchmark against the brief. Inspect the returned plan and verify the base, edit, confirmation fingerprint and budget with the owner. The brief does not check Git history or the availability of held-out files. A preview is not permission to run a measurement.

With an agreed fingerprint, use `aptllm --challenge NAME check --expect-benchmark SHA256`. Replace SHA256 with the full lowercase value. The same option on `guide`, `solvers`, `baseline`, `review` and `compare` stops before executing project commands if the working fingerprint differs. Check the commit separately. The fingerprint excludes the solution and does not cover every aspect of the environment or confirmation. A pinned comparison requires a common evaluator. Recheck correct behavior and all guards before crediting a gain.

To follow a report, run `aptllm --challenge NAME guide --expect-benchmark SHA256` with the fingerprint from that report. The text guide keeps it in the next commands and the request you can copy to an agent. If you use v0.13.0, repeat `--expect-benchmark SHA256` yourself on each command. For local discovery, use `guide --json` to inspect the fingerprint and compare it with a trusted reference before adopting it.

For three pairs, preview `aptllm --challenge NAME compare --base HEAD --repeat 3 --progress --dry-run`. Include `--expect-benchmark SHA256` for a report. Adjust the repeat count to your budget before previewing. Check the changed inputs and whether the solutions are identical. This preview reads local files and Git history. It does not check dataset availability or run tests. Run the project tests and [measure the reviewed plan](#run-the-comparison-you-reviewed).

By default both sides of `compare` use the working tree evaluator. If a refactor changes an internal signature, prefer testing through a stable public interface. If you need an adapter, create a separately named challenge and use the same adapter for both revisions. Include any conversion costs in the measurement and report the new fingerprint separately.

### Find a solver for a numeric challenge

Keep the evaluator fixed and try a different search method. Run `aptllm --challenge NAME guide` first. For an open, single-file numeric policy on a declared grid, the guide can point to committed strategies. The structured brief includes `solverDiscovery` with the directory and number of dimensions when the adapter fits.

```sh
aptllm --challenge NAME solvers
aptllm --challenge NAME solvers --strategy DIR
aptllm --challenge NAME --expect-benchmark SHA256 solvers --strategy DIR --expect-solver DIGEST
```

Use the first command to look under `solvers/` in the project. Use the second to check a particular directory, including one in another trusted Git checkout. Use the last to recheck both the benchmark and method. Replace NAME, DIR, SHA256 and DIGEST with the challenge, local directory, reviewed development fingerprint and reviewed solver digest. Check both full commit IDs separately. An unchanged digest can span revisions.

- Commit `strategy.js` and `challenges/tuning/policy.json` together in a solver directory. Keep each file within 256 KiB. For discovery, use a single directory name of up to 64 letters, digits, dots, underscores or hyphens, starting with a letter or digit. With more than 32 directories, choose one explicitly. Keep both files separate from the solution, scorer and held-out inputs.
- Review the JSON locally. It omits code, policy settings, absolute checkout paths and command arguments. Directory names, digests and revisions can still be sensitive. The method digest matches the Bun adapter's SHA-256 of the JSON array containing the trimmed strategy source and parsed policy. Formatting alone can leave it unchanged.
- This is a static check. It verifies committed files and grid shape without running a method, loading held-out examples or fetching anything. Review the proposal code, limits, runtime and worker support before running anything. Older workers require a checkout root and explicit bounds. For mandatory validation, use `check --validate` and CLI comparisons.

Compare two distinct methods with fresh histories, matching baselines and equal evaluation and time limits. Include failed attempts. Reserve confirmation for the selected candidate. Report its confirmed score separately from the time and evaluations spent finding it. See [the solver skill](https://github.com/aptllm/skills/tree/e27b470c06b3c14f65b8e7848a9a08cf7332a73b/skills/aptllm-solver) for the proposal format and review steps.

### Measure a signature change with two adapters

Available in CLI 0.9.0 and later. When one evaluator cannot call both signatures, review both adapters locally. Run `aptllm compare --help` to check support for `--base-evaluator`.

Use `--base-evaluator INPUT=PATH` to replace one declared fixed input for the base measurement. INPUT is its staged path. PATH is a trusted file relative to the repository root in your working tree. The CLI reads only the editable solution files from the Git revision. Both sides keep the current command, remaining inputs, scoring rules and limits. Preview first.

```sh
aptllm --challenge NAME compare --base HEAD --base-evaluator bench.rs=old-bench.rs --repeat 3 --progress --dry-run
```

Review both fingerprints and the adapter digest. With CLI 0.14.0 or later, [run this plan](#run-the-comparison-you-reviewed). On earlier versions, recheck the base and inputs and remove only `--dry-run` to measure.

The local JSON marks these measurements as `paired-independent`, with `baseBenchmark`, `workingBenchmark` and the adapter digest. `identical` describes only editable files. `changedInputs` compares the working contract to Git. Report both fingerprints and any conversion costs separately. Different evaluators can change the work measured, so the CLI omits deltas and verdicts and rejects `--cases`. Failed guards still fail the command. For a comparable score, use a common evaluator.

In CLI 0.6.1 and later, `compare` lists improved pairs with secondary regressions under `regressedCriteria`. Each entry includes a one-based pair number and the metric names to review, including zero-weight metrics. Check these tradeoffs before accepting an overall gain. Invalid pairs still fail the command.

## Selecting checks and reviewing workflow changes

Starting with CLI 0.10.0, repositories can keep the full local suite and choose up to 32 for hosted import. Commit a root `aptllm.hosted.json` containing an ordered JSON array of unique existing names, for example `["default","quality"]`. Use `default` only for a root manifest. Omit the file for the original import behavior. An invalid selection blocks import. **Confirm hosted support before connecting or pushing this file to a connected repository.** Older servers ignore the selection and may import every challenge or reject the entire suite. Local use requires no account.

Use `aptllm check --hosted --validate` to require passing gates on the selection and `aptllm baseline --hosted` for trusted measurements. `check --all` still inspects all local manifests. `setup --all --dry-run` previews a workflow for the selected names. Use `aptllm check --hosted --require-workflow` to check the selected manifests and both jobs in a generated workflow. With a custom reporter, omit `--require-workflow` and review the steps, permissions and pins manually. Generated steps with `hosted: "true"` recheck membership before execution. A stale step fails if its name or the whole selection is removed. Ordinary local baselines are independent of this list. Review every change to this file. Removing a name can remove its hosted listing after sync. Selection never grants public sharing or changes an installed workflow.

**If the selection changes**, run `aptllm check --all --require-workflow` before pushing. Builds with `--reconcile` also catch a hosted input left behind after deleting `aptllm.hosted.json`. The advisory check names the affected steps. Restore the selection if you still want a subset. If you intended to host every local challenge, review the entire list with `aptllm setup --all --reconcile --dry-run` before applying it. The Action still refuses a hosted step without a matching selection.

Hosted import has a repository-wide budget of 256 unique files and 8 MiB, including the selection, manifests, shared lists, fetched inputs and findings. Each fetched file must fit in 1 MiB. In builds with `--public`, `check --all` warns when the hosted selection exceeds this budget. Local checks still run. The setup preview, `check --hosted` and strict workflow checks enforce the estimate, counting each path once. If the estimate fails, reduce the selection or input size. Confirm your committed revision contains the same files. GitHub must return a complete recursive tree. A local check cannot verify that condition, repository permissions or workspace approval.

In builds with `--only` support, pass a comma-separated list of names to `aptllm check --only NAME1,NAME2` or `aptllm baseline --only NAME1,NAME2`. A project can document a standard set that runs without optional datasets. Selected datasets are always checked and `--all` remains strict.

When an editable file in one challenge is a fixed input in another, `check --all` warns on stderr. Compare each change separately or review `changedInputs` before attributing a score gain.

After a rename, `check --all` and `setup --all --dry-run` warn on stderr about stale or missing challenge names in generated repository workflows. Use `aptllm check --all --require-workflow` in CI to require the generated workflow and matching literal challenge lists in both jobs. This checks the generator's layout only. Custom workflows can keep using ordinary checks. Review local changes before updating the file. These options require CLI 0.6.0 or later.

In CLI 0.6.1 and later, use `aptllm check --all --report-only quality --require-workflow` when only `quality` should report. Pass multiple names separated by commas. Every manifest is still checked. Both generated jobs must cover exactly those names once. Omit `--require-workflow` for advisory checks. This command leaves workflows and public sharing settings unchanged.

## Reading repeated comparisons

**Measuring the same solution twice** checks repeatability. When the editable files and their executable flags match, `identical` is true. With one evaluator, an open challenge reports a nonzero difference as `varied`, a match as `tied` and a failed measurement as `invalid`. Check `counts.varied` and the signed deltas. Criteria follow the same rule. With `--cases` the totals are `varied` and `unchanged`. Regression guards still enforce the aggregate and every criterion. To measure a change you already committed, choose the revision before that change as your base.

Each comparable pair retains both measurements. The JSON `summary` describes valid pairs using the minimum, median, mean and maximum for each side and for the paired differences. Delta means working minus base, including when lower is better. Check `excluded`, guard failures, `changedInputs` and `regressedCriteria` before interpreting a change. A small delta alone cannot establish a reliable improvement. Separate evaluators have different fingerprints and receive no combined verdict or summary.

To prepare a pull request note locally, run `aptllm --challenge NAME compare --base HEAD --repeat 3 --markdown`. Use a parent revision for a committed change. This prints a Markdown table, guard and input warnings, secondary regressions and fingerprints. Nothing is uploaded. Review names, scores and hashes for sensitive information before copying them into a pull request. Include the toolchain, project checks and any confirmation results separately. JSON remains the default for automation.

### Run the comparison you reviewed

With CLI 0.14.0 or later, choose the base, repeat count and case settings first. Add `--dry-run` to inspect that comparison without running project code. Review the base commit, editable file hashes, benchmark, warnings and any changed inputs. In a trusted checkout, copy `plan.command` if present. For automation or paths without a copyable command, pass `plan.argv` as literal arguments with the executable first and the shell disabled.

The command resolves the base to a commit and includes `--expect-plan`. That fingerprint covers the challenge, manifest, staged files and executable modes, evaluator choices, repeat count and case reporting. If any of them change, the CLI stops before validation or scoring. Preview again and review the change. Progress, JSON and Markdown output can change without affecting the measurements. In the completed JSON, verify that `planFingerprint` matches `plan.fingerprint` from the preview.

The fingerprint checks local inputs. Review the project, dependencies, hardware and runtime separately. You can still run exploratory comparisons directly.

## Review one selected edit

Use this for an **open** challenge with separate confirmation. Choose the edit and the smallest useful gain before seeing the confirmation result. For uncommitted edits use HEAD. For a committed edit choose the earlier commit. In a checkout you trust, start with a preview.

```sh
aptllm --challenge NAME review --base HEAD --require-validation --dry-run
```

1. Check the resolved base, benchmark and solution hashes, confirmation rules, warnings and budget. If the project supplies pins, add `--expect-benchmark SHA256` for development and `--expect-confirmation SHA256` for the separate confirmation rules. Use the respective full fingerprints. The preview runs no project commands. Use `--repeat 1` through `--repeat 20` to choose the development budget and `--min-gain NUMBER` for a minimum absolute improvement in score units.
2. Run the returned `plan.command` once, or launch `plan.argv` directly without a shell. Save stdout and check the exit status. The default budget is three development pairs and at most one confirmation pair, up to eight measurements and eight validations. Project code runs with your permissions. Keep secrets out of the environment.
3. Check `outcome`, each pair, the guards and the diff. Every pair must strictly improve, meet the minimum gain and avoid losing on any declared criterion. A blocked development check skips confirmation. A blocked decision exits 1 with JSON. A stale plan or execution error can exit without a receipt. A preview is never an acceptance decision.

The plan binds both phases and the review policy. If the files change, inspect the change before previewing again. Remove `--require-validation` only when you have separate correctness checks and understand that a project without a validator will report `undeclared`. Use `compare` for exploration, repeatability and regression guards.

The `markdown` field gives a pull request summary from that same run. Inspect names, scores and hashes before sharing. Include the environment, project test results and failed attempts. Local evidence cannot certify correctness, independence or statistical significance. Keep confirmation data out of tuning and arrange an independent rerun.

### Check a Runner patch before measuring

For a Runner bundle with a `preview` in `review.json`, start in a trusted checkout of the base commit. Inspect `candidate.patch` and the project rules. Apply the patch yourself, then run

```sh
aptllm review --bundle ../bundle/review.json --dry-run
```

`bundle.inputs` is `matched` when the base commit, benchmark, confirmation rules and both solution hashes agree. A one-byte difference stops the preview. This checks the local inputs only. It cannot establish who created the bundle or confirm a score. The CLI never executes instructions from the file.

- Use a regular UTF-8 JSON file up to 256 KiB. Keep the bundle outside the checkout. For older bundles without a preview, inspect the original revision and use the manual instructions above.
- The preview keeps required validation in the plan. Add `--require-validation` to stop on an undeclared validator. If the author intended a check that is missing, fix the challenge first.
- Check the budget and run the project tests, including one that catches a shortcut. Use the returned `plan.command` or `plan.argv` once. It pins the checked edit and needs no bundle file. A later edit requires a new preview.

For results from an earlier CLI review, use `--reproduce` below.

### Reproduce a review in another checkout

Use the same CLI build and check out the exact edit. Inspect the code, toolchain and environment first. Copy the `reproduce.command` from the original JSON or its Markdown summary. This `--dry-run` preview checks the base, edit, benchmark, confirmation inputs and policy before any measurements. Treat the command and source as untrusted until reviewed.

Run the new `plan.command` once in an isolated checkout without secrets. Use `plan.argv` for automation. Keep the complete `--reproduce` argument. The run compares the development scores, declared metrics, seed results and validation status before it spends a confirmation pair. If those match and development passes, it also compares the confirmation scores and guards.

- `matched` means the recorded measurements match exactly. Read `outcome` separately. Repeating a blocked review still exits with status 1.
- `different` blocks the review with status 1. Inspect the pairs and environment. Use repeated `compare` runs on development inputs for noisy measurements. Never tune against confirmation data.
- A plan mismatch or execution error stops the command. Check the exit status and diagnostic before looking for a JSON report.

The fingerprints cover the review evidence. They do not authenticate the author, capture the machine or prove the evaluator is trustworthy.

## Confirm the selected change

Use development inputs to explore. When the project declares a separate `confirmation` step, reserve those inputs for one selected change. In a trusted checkout, replace NAME with the challenge name, SHA256 with the reviewed development fingerprint and REV with the base commit used during development.

```sh
aptllm --challenge NAME --expect-benchmark SHA256 compare --base REV --confirm --dry-run
```

Review the manifest, validation command, evaluator and held-out files. Check that the evaluator really switches inputs. Run the [reviewed confirmation plan](#run-the-comparison-you-reviewed) to keep the selected edit and rules together.

To compare several edits against the same rules, `--expect-confirmation` takes just the returned `confirmation.fingerprint`. That fingerprint covers the development benchmark, fixed executable modes, challenge status, timeout, confirmation flag, guard rules and additional inputs. Keep confirmation data separate from the search. Confirmation requires unchanged rules and fixed inputs at the base. A separate base evaluator is incompatible. Both sides use fresh directories for validation and evaluation. Only the confirmation evaluator receives the additional files.

For an open challenge, each pair must strictly improve and pass every guard. A tie, mixed evidence, a regression or an invalid pair exits unsuccessfully. A challenge marked `guard` can hold its floor without a gain. Inspect `confirmation.state`, `pairs[].guards`, validation, criteria and project tests before sharing. A normal comparison on these challenges says `scope: "development"`. Keep the two scores separate. Confirmation is local and does not update a badge or prove independent reproduction.

### Declare the project check

In `aptllm.json`, set `confirmation.flag` to `--confirm` or `--confirmation`. The CLI appends the flag once, only for the selected candidate and its reference during confirmation. Leave both spellings out of `evaluate`, including `--confirm=value` or `--confirmation=value`. With confirmation declared, `aptllm check` rejects these arguments before any measurement. Run `aptllm check` before starting a search. The only accepted confirmation fields are `flag`, `inputs` and `guards`. A misspelling such as `guard` can leave an older worker comparing scores without enforcing the intended limit. The static check validates these rules without opening the held-out files. On an invalid rule, `guide --json` includes `confirmationError` for tools that can help repair it. Write a project test that distinguishes the two data sources and rejects a shortcut. Optional `confirmation.inputs` lists up to 16 distinct files totaling at most 8 MiB. Each entry in `confirmation.guards` names a unique `metric`, a `direction` of `min` or `max` and an optional nonnegative `tolerance` in the metric's own units. Return a finite value for each guard under the top-level `metrics` object alongside the usual score, criteria or samples. A loss greater than the tolerance fails the pair even when the main score improves. A program that ignores the flag cannot establish a held-out result.

## Keep an accepted score

After a merge, remeasure the default branch in a comparable environment. Compare the PR, merge commit and next baseline. Account for any intervening commits. Keep the accepted score and full fingerprint from the reviewed result outside the measured inputs.

For a stable, deterministic metric, run the following in a trusted checkout. Replace NAME, SHA256 and NUMBER with those reviewed values.

```sh
aptllm --challenge NAME --expect-benchmark SHA256 baseline --guard-score NUMBER
```

This local check stops before execution if the scoring inputs changed. It runs declared validation, measures the working solution and exits unsuccessfully if the development score is worse than the limit. Ties pass. Read `scoreGuard.passed` in the JSON. A guard failure keeps the measured score available for diagnosis. Validation failure withholds the score. Ordinary baselines and existing GitHub workflows are unchanged.

Use the same toolchain, hardware and workload. Verify the commit separately. For noisy workloads, review repeated paired runs before setting a limit. Check secondary metrics and any held-out confirmation separately. A passing score alone cannot establish correctness, authorship or independent reproduction. Keep the limit in reviewed CI configuration if you choose to enforce it in CI.

## Upgrading from 0.5.0

For repeated benchmarks with per-metric limits, every seed and the aggregate must pass. These benchmarks get a new fingerprint. Establish a fresh baseline and confirm hosted support before enabling reports. Existing workflow files stay untouched. Preview the new Action and sender pins with `aptllm setup --all --dry-run` and review both pins together.

## Reviewing an older workflow

If your workflow runs a reporter from your project checkout, use `aptllm setup --all --dry-run` to preview a replacement. Review the selected challenges and triggers before applying changes. Keep the same reporting scope. Only the separate, pinned reporter needs `id-token: write`. Keep any dependency installation and project code in the evaluation job. Check both jobs with `aptllm check --all --require-workflow`. The check expects one measurement step per selected challenge and the same full commit for each Action and the reporter checkout. Simple private workflows can keep an older matching pair. Hosted selections, public designations and manifests with newer runtime requirements need the supported revision. Without `--require-workflow`, a mismatch produces a warning. A preview keeps the standard push schedule only on new multi-challenge workflows or an existing generated push schedule. A manual or customized schedule gets a manual preview. Review any custom conditions separately. Review permissions and job steps directly.

## Optional GitHub reporting

To make selected results public, first verify a private receipt, then follow [Publish from GitHub](#publish-from-github).

Run these commands at the repository root with CLI 0.6.0 or newer. Keep your existing tests and workflows.

```sh
aptllm scan .
aptllm list
aptllm setup --all --dry-run
aptllm setup --all
```

If there are no challenges yet, first run `aptllm --challenge quality setup solution.py evaluate.py max --manifest-only` with your own filenames and direction. Append any fixed inputs. Preview with `--dry-run`. This writes only the manifest and leaves your README and workflows alone.

1. Review each manifest, its evaluator and the runtimes it needs. Run `aptllm --challenge NAME check` and `aptllm --challenge NAME baseline` for each trusted challenge. Review changes in an isolated checkout without secrets.
2. Review the one generated file at `.github/workflows/aptllm-report.yml`. Add any required toolchain setup to the evaluation job. The workflow lists each approved challenge explicitly. When adding a challenge, review the updated preview. The CLI preserves a differing workflow.
3. Merge on the default branch. Before setting any variables, manually dispatch **AptLLM repository measurements** to test evaluation in GitHub Actions. Each challenge runs on the same hosted runner, so only include trusted code. The reporting job has a separate runner, checks out the pinned sender and uses GitHub identity. It never checks out your project.
4. In [AptLLM](https://app.aptllm.com/), select only your repository in the GitHub App, then connect it and confirm the expected revision and challenges. Once the host accepts reporting, set the repository Actions variable `APTLLM_PLATFORM_ORIGIN` to the API origin, for example `https://api.aptllm.com`. No personal access token or AptLLM secret is required. Dispatch again to verify the first report. New workflows generated by `setup --all` also run on default-branch pushes once configured. Single-challenge setup keeps manual dispatch. Existing triggers stay under your control. If the revision is still syncing, refresh repository status and rerun on the current revision.
5. Check the reported score and fingerprint in the workspace. Reporting does not publish workspace results. Workflow logs, job summaries and source in public GitHub repositories are public. Keep sensitive experiments in private environments.

### When reporting stalls

Check the revision, benchmark and run attempt in the workspace before rerunning. If a newer commit or pull request head has superseded the run, measure the new revision. Keep the old result tied to the code that produced it. For a benchmark mismatch, compare the fixed inputs and workflow pins. If report storage is full, contact support before sending more results. A recorded score outside the configured limits is a completed report.

The standalone sender in this source tree makes up to three attempts within 65 seconds per challenge for temporary connection or service failures, short rate limits and explicitly pending imports. It requests an identity for the same exact report on each attempt. It stops when a requested delay exceeds 15 seconds or would exhaust the budget. It does not retry an unknown conflict.

New multi-challenge workflows send reports in order. The reporting job reserves two minutes each for checkout and Node setup, up to 75 seconds per sender including process cleanup, and one minute for overhead and the summary. The combined sender time rounds up to whole minutes. The job limit ranges from 8 minutes for two challenges to 45 minutes for 32. Single-challenge workflows keep their five-minute limit.

Look for **AptLLM delivery** in the job summary. **Confirmed** means the sender received a matching receipt. Sharing still depends on approval and a designated push. **Pending** includes failed or skipped steps. Check the corresponding measurement, then look for a receipt before rerunning. A cancellation or runner interruption can prevent the summary from running. Existing workflows keep their time limits until you review an update.

### Update the Action and sender together

Check `aptllm setup --help` for `--update-pins` and `--reconcile`. If you added a manifest before upgrading, keep it in place. For a generated workflow, review these two changes separately in the same branch.

1. **Update the paired revisions.** Run `aptllm setup --all --update-pins --dry-run`. Check each measurement and the sender checkout, then run `aptllm setup --all --update-pins`. Only these references change. The existing challenge list, runtime, timeout, triggers, permissions, selection and public designations stay intact.
2. **Review the current catalog.** Run `aptllm setup --all --reconcile --dry-run`. Check added and retired steps, hosted inputs, runtime, reporting timeout and any public updates that would stop. Run `aptllm setup --all --reconcile` to apply. This preserves manual or push triggers. Newly included names report privately. Existing designations survive only for names still included. If you want different designations, preview the [complete list](#publish-from-github) instead.
3. **Verify before merging.** Run `aptllm check --all --require-workflow`, inspect the Git diff and test the workflow by manual dispatch. A pin update alone cannot fix a stale selection. Neither command changes workspace approval or withdraws earlier results.

For a customized workflow, keep your file. Compare it with `aptllm setup --all --dry-run` and update every measurement reference and the sender checkout to the same reviewed commit. Preserve the separation between evaluation and reporting permissions. Review the hosted inputs on each step, triggers, public names and job time limits before merging.

## Publish from GitHub

**Keep local, report privately or publish selected results.** A successful check or a green workflow does not establish that a result is public.

1. **Keep local.** Review the manifest, run `aptllm check --all` and measure a trusted baseline. A repository with a root manifest uses the name `default`. For a named manifest use its directory name. Run `aptllm --challenge NAME guide` for local contribution instructions.
2. **Report privately.** Complete [optional GitHub reporting](#optional-github-reporting). Check that the imported commit and fingerprint match the default branch and that the workspace received the Actions run. You can stop here. Manual dispatch does not publish a result.
3. **Approve a fingerprint.** As a workspace and repository admin, open the objective’s **Share CI results** preview for a public repository. Check the fields, confirm and enable sharing only for that benchmark. A changed fingerprint needs another approval.
4. **Designate the reporting step.** Choose exactly which names to share. Keep unrelated steps private. A repository variable called `APTLLM_PUBLIC_CHALLENGE` by itself has no effect. The generated workflow must explicitly set that variable on each intended **Report NAME** step. Keep the sender and evaluator pinned to the same reviewed revision in separate jobs. Never put an identity grant in the evaluation job.
5. **Verify outside your account.** On a matching default-branch push, compare the received run, attempt, commit and benchmark with `https://app.aptllm.com/projects/OWNER/REPO#reports` while signed out. [Open a repository report](https://app.aptllm.com/projects/aptllm/aptllm-runner#reports). Confirm that every unselected name stays private. The result is reported by the repository. Independent reproduction is a separate check.

**Which attempts can appear?** Approval applies to matching designated push reports received after approval, including delayed reports and reruns of earlier pushes. Prior receipts stay private. PRs and manual dispatches never qualify. If the imported revision is behind, wait for sync and check the latest default branch. A stale or paused connection can temporarily hide results.

**Stop sharing** with **Withdraw results** in the workspace. Then remove the marker from the workflow. Reapproval starts a new receipt window. Downloaded copies and cached images may remain.

### Invite contributors

Open the benchmark link from a live report to copy its README badge and contributor instructions when available. The badge follows the approved benchmark and shows the most recent visible score. After withdrawal, the origin stops serving the score. Cached images may persist.

For a local invitation in a repository with several challenges, check for `--invite-only` in setup help. Preview `aptllm --challenge NAME setup --invite-only --dry-run` and remove the last flag to add its guide and badge to the README. This leaves your existing CI, manifests and sharing unchanged.

If your README is part of a benchmark, run `aptllm --challenge NAME guide` and copy the Markdown to a contribution page outside the benchmark inputs. This works without writing a file. Use `--no-badge` when setting up a new challenge. Setup checks planned writes against every challenge, including local-only challenges, shared lists and `confirmation.inputs`. Review the preview first. On older versions that do not check confirmation files, use `guide` and keep the README, workflow and invitation files separate from held-out data.

### Preview the exact changes

Check `aptllm setup --help`. If it lists `--public`, preview the change below for a named challenge called `search`. Single-challenge setup starts with manual dispatch. Review the added push trigger and runtime cost before enabling it.

```sh
aptllm setup --all --enable-push --public search --dry-run
```

Repeat `--public NAME` for **every** intended name. The list replaces the previous designations. Other hosted challenges still run privately. Review the diff, remove `--dry-run` to update a matching generated file, and review the resulting Git change. `--private` clears every marker while preserving the existing trigger. Neither operation changes workspace approval. The CLI leaves custom and older workflows untouched.

For CLI 0.10.1 or a custom workflow, edit `.github/workflows/aptllm-report.yml` in your repository. In a manual generated file, add `push:` beside `workflow_dispatch:` only if you approve automatic measurement. Preserve the evaluation job’s default-branch guard. This is the first reporting step for `search` with the marker added. Keep the matching output indices for later steps.

```yaml
      - name: Report search
        if: ${{ !cancelled() && needs.evaluate.outputs.result0 != '' && needs.evaluate.outputs.pin0 != '' }}
        env:
          APTLLM_PLATFORM_ORIGIN: ${{ vars.APTLLM_PLATFORM_ORIGIN }}
          APTLLM_CHALLENGE: "search"
          APTLLM_PUBLIC_CHALLENGE: "search"
          APTLLM_BENCHMARK: ${{ needs.evaluate.outputs.pin0 }}
          APTLLM_RESULT: ${{ needs.evaluate.outputs.result0 }}
        run: node kit/aptllm-report.ts
```

## Measure a change

From your project root, run `aptllm scan .` to find installed challenges and other benchmark hints. The scan also returns up to eight opportunities with source paths, suggested metrics and correctness checks. The scan inspects benchmark candidates first, then ordinary source files, then dedicated tests. `opportunitiesLimited` means the scan reached a source inspection limit (256 files or 8 MiB) with candidates left or found more than eight suggestions. `limited` tracks separate limits on file discovery and benchmark hints. Review dependencies, hardware and API costs even when there is no warning. Scanning executes no repository code. The commands shown for each manifest run from that project’s root. Use `check` first and skip setup for existing challenges. Review the evaluator before executing it. For example, if `evaluate.py` reads `solution.py` and prints only JSON like `{"score":7}` with higher scores winning, run

```sh
aptllm try solution.py evaluate.py max
aptllm setup solution.py evaluate.py max --dry-run
aptllm setup solution.py evaluate.py max
aptllm list
aptllm check
aptllm baseline
```

`try` measures a proposed single-score challenge in a temporary directory. It does not install files, read an existing scoring configuration or submit results. Supply the direction explicitly. If the score looks right, repeat the arguments with `setup --dry-run` to preview the files without executing the evaluator. The installed baseline should have the same fingerprint. For existing manifests including weighted or repeated metrics, use `baseline` directly.

Use `min` for lower scores. Append required fixture paths after the direction. Setup writes a manifest, a manual workflow and contributor guidance. It uses the same pinned Action and sender as `setup --all`. The reporting job loads only the pinned sender and receives the benchmark fingerprint. Review the diff before committing. With an existing manifest, skip setup and use `aptllm --challenge NAME check` and `aptllm --challenge NAME baseline`. Compare scores with matching benchmark fingerprints and environments after editing just the solution.

## Compare an edit without a checkout

Review both versions of the solution and the current evaluator first. With your edit still uncommitted, run

```sh
aptllm --challenge NAME compare --base HEAD --repeat 3
```

Use a local commit ID instead of HEAD to compare against an older solution at the same path. Omit `--challenge NAME` for a single challenge. The command reads Git blobs directly and measures the working files including unstaged edits. It leaves the index, refs and checkout alone. No results are uploaded by the CLI.

Both sides use one snapshot of the **current** manifest and declared inputs. The base can predate the challenge. Review `changedInputs` before drawing conclusions. For independent PR review use a trusted evaluator and [review the change separately](https://github.com/aptllm/aptllm-cli/blob/main/REVIEW.md).

Use `--progress` for pair numbers, sides and elapsed times on stderr while redirecting the JSON result to a file. Each pair runs twice, once per solution, alternating which goes first across pairs. The default is one pair and the maximum is 20. JSON includes the resolved commit, solution SHA-256 digests, benchmark fingerprint, scores and per-criterion outcomes. Delta is working minus base. A negative delta improves a minimized metric. A failed scoring limit produces JSON with an invalid pair and exit status 1. Evaluator errors stop the comparison. Repeats help expose noise and do not establish statistical significance.

Scan and ordinary check are static. The --validate and --reject flags execute the declared test command. Try, baseline, compare and the Action execute repository code in a temporary directory with the declared files. This is **not a sandbox**. Only run trusted revisions on runners without secrets or sensitive access. Hosted reporting is optional. Connect your repository in the [open beta](https://app.aptllm.com/) to get started.

## Measure in an existing workflow

The standalone Action is optional. The generated workflow uses the pinned Action for evaluation and can report separately when configured. For an existing repository, add a measurement job like this one. Pin the release commit SHA before adopting it in a long-lived workflow.

```yaml
name: Benchmark
on: workflow_dispatch
permissions:
  contents: read
jobs:
  measure:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      # Install any additional evaluator tools here.
      - uses: aptllm/aptllm-cli@702e478ecb94dbe5c007c91efce08ef37ce7edd9
        id: trial
        with:
          challenge: default
```

Use `default` for root aptllm.json or the directory name under challenges for a named manifest. Successful steps expose `score`, `benchmark` and `result` (JSON). Scalar, weighted and repeated results use the platform scoring rules. Treat outputs as data. Pass them via environment variables and keep identity permissions in a separate reporting job.

## Try it without an account

From this checkout, use a temporary directory to score a file with Node.js.

```sh
cli="$PWD/bin/aptllm.mjs"
work=$(mktemp -d)
cd "$work"
echo 7 > solution.txt
echo 'console.log(JSON.stringify({score:Number(require("node:fs").readFileSync("solution.txt","utf8"))}))' > evaluate.cjs
node "$cli" try solution.txt evaluate.cjs max
```

A successful run returns 7. Change the number and repeat to see the effect. Review real evaluators before running them. For implementation details see the readable command in [bin/aptllm.mjs](bin/aptllm.mjs) and the workflow helpers in `kit/`. The vendored Zod 4.6.7 module is bundled with Bun 1.4.4 for offline installation. Run `node smoke.mjs` to test the installed package and Action.

## License

AptLLM code is available under either the [MIT License](LICENSE-MIT) or [Apache License 2.0](LICENSE-APACHE), at your option. Bundled Zod code retains its [MIT notice](ZOD-LICENSE).

## Scan scope

In a Git checkout, `aptllm scan .` uses Git to list tracked and unignored files for benchmark suggestions. Use `aptllm scan . --include-ignored` to include ignored files in local discovery. Outside a checkout the scanner walks the directory directly. Size, depth, sensitive filename and symlink exclusions still apply. Installed challenges are listed separately.

## Rust toolchains and scan results

`check` warns on stderr if a Rust solution omits the root Rust toolchain file from its inputs. Add the pin explicitly and preinstall the compiler before offline evaluation. This changes the benchmark fingerprint. Compare both versions again under the same pin. The CLI never stages extra files automatically.

The allocation scanner skips common dedicated test filenames. Use tests as correctness guards and confirm that the suggested implementation runs in production.

### Repeated measurements

Every seed must satisfy the declared limits. A passing mean cannot rescue a failed seed. Seeded benchmarks with limits use a new fingerprint. Rerun both sides with the same CLI and Action revision.

## Help contributors choose a first benchmark

In CLI 0.7.0 and later, an optional root `aptllm.project.json` can recommend a starter, group challenges and point to project instructions. Use existing challenge names and repository-relative Markdown paths.

```json
{
  "starter": "quality",
  "groups": { "quick": ["quality"], "full": ["quality", "coverage"] },
  "challenges": {
    "quality": {
      "guide": "CONTRIBUTING.md#first-run",
      "prerequisites": "Node.js 24",
      "dataSetup": "No additional download",
      "cost": "About ten seconds"
    },
    "coverage": { "guide": "CONTRIBUTING.md#prepare-corpus" }
  }
}
```

`aptllm scan .` shows the starter, its editable paths, evaluator arguments and a comparison preview command. `aptllm guide` uses the starter. An explicit `--challenge NAME` takes precedence. In CLI 0.9.0 and later, when multiple named benchmarks have no starter or root default, `aptllm guide` lists their individual guide commands. Both commands leave setup and evaluation to the contributor. Missing hints mean requirements are unknown.

Run `aptllm check --group quick` or `aptllm baseline --group full` to select a group. Names must be distinct within each group. The file is limited to 32 KiB and cannot be a symlink. Guidance leaves fingerprints, `--all` validation, workflow coverage and publication settings unchanged.

## Check the cases behind the average

In CLI 0.7.0 and later, run `aptllm compare --base HEAD --cases` when your evaluator also emits a top-level `cases` object keyed by stable case identifiers. Each numeric value must follow the benchmark direction. The CLI reports improved, regressed and unchanged counts separately for each pair. It keeps the original score and verdict even if different cases move in opposite directions.

Both sides must return the same distinct keys. Missing, extra or duplicate keys fail the comparison. Use 1 to 4,096 finite values with nonempty keys up to 256 bytes each. The evaluator output limit is 1 MiB. No extra evaluations run. The comparison summary omits case keys and values. Action results omit the case map. Keep sensitive material out of evaluator logs.

## Share fixed inputs across benchmarks

CLI 0.7.0 and later accept `"inputs": {"shared":"challenges/common.json","extra":["checks/search.py"]}` in a challenge manifest. Put a nonempty JSON array of repository-relative file paths in the shared file. The optional extra paths belong to this challenge. Use literal file names. Nested declarations, symlinks, duplicates, path collisions and overlaps with editable paths are rejected.

Run `aptllm --challenge NAME check` or `aptllm --challenge NAME compare --base HEAD --dry-run` to review the expanded paths. Expansion sorts by ASCII path. An equivalent sorted flat list has the same fingerprint. Existing flat lists keep their original order. Review fingerprints before migrating unsorted lists. The declaration stays outside the evaluator directory. Shared input content affects every consuming fingerprint. The 64-input limit still applies after expansion.

For connected repositories, confirm that your platform supports shared inputs before migrating. Run `aptllm setup --all --dry-run` and review the Action and sender revisions together. Existing workflows keep their pins. Preserve any reporting restrictions when updating them. Older CLI versions, standalone helpers and legacy runners require flat inputs.

## Read native JSON reports with CLI 0.8.0 or later

For scalar benchmarks, use an execution profile with a numeric JSON Pointer and an explicit positive multiplier and unit.

```json
{
  "command": ["python3", "evaluate.py"],
  "result": { "pointer": "/scores/success", "scale": 100, "unit": "percent" }
}
```

The command runs normally for each side. Only the selected numeric score enters the measurement. Missing values, strings and nonfinite results fail. Each selection field contributes to the fingerprint. Use compatible discovery and Action revisions before enabling this format. Keep existing scoring contracts for multi-criterion and seeded evaluations.

To inspect two saved reports without executing an evaluator or installing a challenge, run this from their directory.

```sh
aptllm inspect-results base.json edit.json --pointer /scores/success --direction max --scale 100 --unit percent
```

Supply regular relative files up to 1 MiB each. The same conversion applies to both values. Verify source units and input equivalence yourself. This command reports file hashes, the delta and an unverified verdict. It cannot establish a verified pair, update a baseline or publish results.

## Reproduce the vendored validator

The package ships the validator for offline use. Maintainers can verify the checked-in bundle and license from the locked Zod source with Bun 1.4.4. This build tool is only needed for the verification step.

```sh
cd tools/vendor
bun install --frozen-lockfile --ignore-scripts
bun --no-env-file check.mjs
```
## Validation before measurement

Use `validate` for required tests and `confirmation.guards` for held-out checks. A field such as `validation` does not declare a test. Unknown top-level fields stop measurement in this version. Keep custom annotations in `metadata` or in fields prefixed with `x-`. The CLI also accepts `$schema` and solver `bounds`. These annotations cannot add scoring rules.

Compare the manifest with the checks your installed CLI and pinned Action actually perform. Older versions can ignore unknown fields. Require a known bad edit to fail before trusting a new workflow. Check the exit status, each pair and every guard in JSON before citing a summary.

Validation and regression guards require CLI 0.10.0 or later. Review the CLI and Action revision before adopting these fields. Older clients may ignore them. Check for `validate` in `aptllm schema` and require `check --validate` in your own CI.

Start with a failing test at the production caller. Reproduce the bug, implement the smallest fix and refactor with that test still passing. Exercise a reference implementation, edge cases and a property such as round-trip equality. Check work at N and 2N alongside memory use. Verify the supported environment with a minimal PATH. Run the owning package’s full tests as well.

Declare `"validate": ["python3", "-I", "-B", "tests/contract.py"]` in the manifest. Include the suite and all its dependencies in `inputs`. You can also pass `--validate '["python3","-I","-B","tests/contract.py"]'` to `try` or `setup` when creating a challenge. Use literal arguments. Each test and measurement gets a fresh temporary directory with the same candidate bytes, fixed inputs, profile settings, datasets and per-command timeout. Trusted programs retain normal host access.

1. Run `aptllm check` for static inspection. A declared test is pending. After reviewing the commands, run `aptllm check --validate`. This requires a gate and a passing result. Add `--all` or `--only NAME,NAME` to require gates across a collection.
2. Before admitting a challenge, add deliberately wrong replacements to the test suite. Run `aptllm check --reject tests/wrong.txt --reject tests/shortcut.txt`. Use one semantic error and one shortcut that would look good on the metric. The original must pass. For each expected failure, the validator must exit 1 and print only `{"rejected":true}` on stdout. Send diagnostics to stderr. A surviving change, ambiguous response, generic crash, missing tool or timeout fails the check. Repeat this check in project CI whenever the contract changes.
3. Run `aptllm compare --base HEAD --repeat 3 --progress`. Every side of every pair must pass validation before scoring. A validation rejection produces a null score, an invalid pair and a nonzero exit. Baseline and Action failures withhold the result. Updating the test command or any fixed input changes the benchmark identity. Review `changedInputs` before claiming an improvement.

**Checking another editable file** · `--reject FILE` replaces the primary solution. If `aptllm check --help` lists `--reject-for`, use `aptllm --challenge NAME check --reject-for src/parser.rs tests/bad-parser.txt` to target a declared editable path. Use paths relative to the repository root with `/` between directories. A leading `./` is optional. Combine the two options up to 16 times for one challenge. Each control runs in a fresh directory and replaces just one file, preserving its executable flag. The checkout and all other inputs stay unchanged. Use distinct UTF-8 replacements up to 256 KiB per file. Identical bytes for the same target count as a duplicate and fail the check.

Use `"status":"guard"` (or `--status guard` in setup) for a regression floor. If every criterion holds, an unchanged score ties and an improvement holds the floor. A regression in the aggregate or any criterion, including a zero-weight criterion, makes the pair `regressed` and fails the comparison. Invalid scores take precedence. For repeated measurements of identical files, a failed confirmation guard also appears as `regressed` in the Markdown counts. Account for variance in the benchmark before declaring a guard. Status defaults to `open` and does not change the benchmark fingerprint.

`compare` defaults to JSON and accepts `--json`. Top-level `base` is the Git commit SHA. Read `pairs[].base.score`, `pairs[].working.score`, `counts`, `changedInputs`, `warnings` and `regressedCriteria`. Inspect repeated results for noise. A proxy score alone cannot establish a user benefit. Review warnings also appear on stderr and in `--markdown`. These bounded source checks can miss indirect calls, macros, generated tables or tools selected at runtime. `scan` lists concrete warnings separately from review prompts about missing work bounds, optional dependencies or uncertain callers. Empty warnings do not certify a benchmark.

Seeded tests and evaluators receive `APTLLM_SEEDS` as the ordered JSON array from the manifest. When `receiptSchema` is declared, return `receipt` as a JSON string encoding an object up to 256 KiB. Include a matching `schema` member for interoperability. A conflicting schema fails. Local baseline and ordinary comparison JSON retain the original string. Cases, Markdown and hosted Action outputs omit it. Keep local evidence private until reviewed.
