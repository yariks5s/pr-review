# Design decisions

The build prompt is the specification. This file records the decisions that the prompt left open.

## What we reuse

- `.claude/skills/diff-review` (ClickHouse repository): we reuse the vendored `@pierre/diffs` 1.2.12 bundle and the way its server gives the bundle to the browser. The renderer has syntax highlighting, split and unified modes, line selection and line annotations.
- `.claude/skills/codex-review/run_review.py`: phase 4 uses its `codex exec` call as the model for stage 11.
- `difit`, `pr-review-cockpit`, `patchdesk`: we did not build on them. We examined only their descriptions, not their source. None of them describes line provenance through merges of the base branch, which is the base of all later stages. Examine their UI again before phase 3 and phase 5.

## Stack

- Node.js 24 with no npm dependencies: `node:http`, `node:sqlite`, `node:test`.
- The frontend is one HTML file with plain JavaScript modules. There is no build step.
- All git work uses the `git` CLI through `execFile`. No shell.

## Processes and state

- The server process is the only writer of `db.sqlite`. The CLI is an HTTP client. `prreview init` starts the server if it is not active.
- The server runs one analysis at a time.
- `init` is idempotent. A second `init` of the same pull request uses the same review and replaces its results.
- If the server stops during an analysis, the next start runs that analysis again.

## Repository access

- The server keeps one bare clone for each repository in `~/.prreview/repos`. It gets `refs/pull/N/head` and the base branch.
- The base of a review is `git merge-base <base branch> <head>`. Thus the final diff never shows changes that came from a merge of the base branch.
- Phase 1 needs no worktree: `git blame`, `git diff` and `git show` work on revisions. Phase 2 adds a worktree for each PR head, because the agents need a directory.
- An optional reference checkout supplies objects through `objects/info/alternates`. If the reference is shallow, the clone copies its `shallow` file before each `git fetch`.

## Line provenance (stage 2)

- Added lines: `git blame --incremental <base>..<head> -- <file>`. Lines of a boundary commit are not PR lines.
- Deleted lines: `git blame --reverse --incremental <base>..<head> -- <old file>` gives the last commit that has each line. The deleter is the oldest commit on the first-parent chain that is a descendant of that commit.
- Deletions before a merge of the base branch: the reverse blame cannot see them, because the base is not an ancestor of those commits. For such lines the code maps the line back to the fork point with a forward blame. Then it repeats the reverse blame on the first-parent side of the merge. If the line exists on that side, the merge deleted it.
- A merge commit gets only the lines that it changed itself: the conflict resolution.
- Provenance covers each line that the blame gives to a PR commit. It does not depend on the hunks of a diff. The renderer in the browser calculates its own diff. In rare cases (repeated lines) it can mark a different line than the blame did. The UI then shows "No commit found for this line".

## Data shape

- `review`: one row for each pull request, with the commits as a JSON list and the raw GitHub data as JSON.
- `file`: one row for each changed file, with its provenance as JSON ranges `[start, end, sha]`.
- The app does not store file contents or commit diffs. Git gives them on demand.

## Safety

- The server listens on `127.0.0.1` only. It rejects a request with a different `Host` or `Origin` header.
- A PR URL must match `https://github.com/<owner>/<repo>/pull/<number>`.
- Phase 1 runs no code from the pull request and calls no LLM.

## Not built in phase 1

- The diff of each commit, the add-then-delete pairs and the CI results of older heads. Stage 6 needs them. Git and GitHub give them on demand.
- The pipeline engine with a cache for each stage. Phase 2 adds it.
- The force push in the synthetic test repository. A local repository has no GitHub timeline. Phase 3 adds the test with `git range-diff`.
