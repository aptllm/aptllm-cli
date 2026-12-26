# Validate an existing challenge pull request

Start with the project's open pull requests. If someone already added a challenge, test that change against the latest base before starting another implementation. A green run on an earlier commit can miss a file move on the default branch.

## When the checkout is shared or read-only

A linked worktree updates the original repository's Git metadata. An agent may need permission even when the new directory is writable. For a public GitHub repository, use a temporary clone to keep all Git writes separate. This also leaves the original checkout's uncommitted changes out of the measurement.

Replace the three values below with the repository URL, actual PR base branch and PR number. Run in a fresh shell with Git 2.38 or newer. Stop if a command fails.

```sh
set -eu
repo=https://github.com/OWNER/REPO.git
base=main
pr=1
review=$(mktemp -d)
echo "Review directory $review"
git clone --quiet --single-branch --branch "$base" --no-tags "$repo" "$review/repo"
cd "$review/repo"
git fetch --no-tags origin "refs/pull/$pr/head"
head=$(git rev-parse FETCH_HEAD)
base_sha=$(git rev-parse HEAD)
printf 'Base %s\nPR %s\n' "$base_sha" "$head"
git diff --stat "$base_sha...$head"
tree=$(git merge-tree --write-tree "$base_sha" "$head")
git restore --source="$tree" --staged --worktree -- .
git diff --cached --check
git diff --cached
```

If the merge conflicts, report the conflicting paths and stop. Confirm the two SHAs against GitHub before relying on the result. The staged files represent the merged tree. HEAD still identifies the base. Never commit this staged review as your own change.

## Check the measurement

Review the complete diff, including the evaluator, scripts, declared inputs and workflow permissions. A separate clone provides no execution sandbox. Only execute trusted code in an isolated environment without credentials. Install the [CLI](README.md#install) outside the checkout.

```sh
aptllm list
aptllm --challenge NAME check
aptllm --challenge NAME baseline
```

Replace NAME with the listed challenge. For a single root manifest omit the selector. Repeat the baseline and record both SHAs, the fingerprint, scores and toolchain. If a file is missing, check for moves on the base branch. Review the manifest, evaluator imports, workflow paths and documentation together.

For a documentation change, coordinate with the PR author and use a separate branch from the agreed starting commit. If using a linked worktree, specify the fetched PR commit explicitly to inspect the PR alone. Creating a worktree from main alone does not include the PR.
