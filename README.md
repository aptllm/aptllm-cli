# AptLLM CLI and GitHub Action

Measure a code change against a fixed benchmark locally or in GitHub Actions. You need Node.js 24+, npm and your evaluator's own toolchain. No AptLLM token or platform checkout is needed to measure a result.

[Validate an existing challenge PR](REVIEW.md) from a clean checkout, including when an agent cannot write to the original repository.

## Challenge format

Version 0.3.1 uses `aptllm.json` at the repository root or `challenges/NAME/aptllm.json`. Select a named challenge with `--challenge NAME` or `APTLLM_CHALLENGE`. If you used a preview build, review the manifest paths, workflow references and `.github/aptllm-*` helpers before switching.

## Install

From a fresh directory with curl, shasum, npm and Node.js 24 or later, run

```sh
release=https://github.com/aptllm/aptllm-cli/releases/download/v0.3.1
curl -fsSLO "$release/aptllm-cli-0.3.1.tgz" &&
curl -fsSLO "$release/SHA256SUMS" &&
shasum -a 256 -c SHA256SUMS && npm install -g --ignore-scripts ./aptllm-cli-0.3.1.tgz
aptllm --version
```

## Measure a change

From your project root, run `aptllm scan .` to find installed challenges and other benchmark hints. The scan also returns up to eight opportunities with source paths, suggested metrics and correctness checks. These are static hints from up to 256 source files (8 MiB). Review dependencies, hardware and API costs even when there is no warning. Scanning executes no repository code. The commands shown for each manifest run from that project’s root. Use `check` first and skip setup for existing challenges. Review the evaluator before executing it. For example, if `evaluate.py` reads `solution.py` and prints only JSON like `{"score":7}` with higher scores winning, run

```sh
aptllm try solution.py evaluate.py max
aptllm setup solution.py evaluate.py max --dry-run
aptllm setup solution.py evaluate.py max
aptllm list
aptllm check
aptllm baseline
```

`try` measures a proposed single-score challenge in a temporary directory. It does not install files, read an existing scoring configuration or submit results. Supply the direction explicitly. If the score looks right, repeat the arguments with `setup --dry-run` to preview the files without executing the evaluator. The installed baseline should have the same fingerprint. For existing manifests including weighted or repeated metrics, use `baseline` directly.

Use `min` for lower scores. Append required fixture paths after the direction. Setup writes a manifest, workflow, helpers and contributor guidance. Review the diff before committing. With an existing manifest, skip setup and use `aptllm --challenge NAME check` and `aptllm --challenge NAME baseline`. Compare scores with matching benchmark fingerprints and environments after editing just the solution.

Scan and check do not run the evaluator. Try, baseline and the Action execute repository code in a temporary directory with the declared files. This is **not a sandbox**. Only run trusted revisions on runners without secrets or sensitive access. Hosted reporting is optional and requires a separate invitation.

## Measure in an existing workflow

The standalone Action is optional. The setup workflow already includes its own evaluator and can report separately when configured. For an existing repository, add a measurement job like this one. Pin the release commit SHA before adopting it in a long-lived workflow.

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
      - uses: aptllm/aptllm-cli@v0.3.1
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

On main, `check` warns on stderr if a Rust solution omits the root Rust toolchain file from its inputs. Add the pin explicitly and preinstall the compiler before offline evaluation. This changes the benchmark fingerprint. Compare both versions again under the same pin. The CLI never stages extra files automatically.

The allocation scanner skips common dedicated test filenames. Use tests as correctness guards and confirm that the suggested implementation runs in production.
