# Design decisions

The build prompt (`PROMPT.md`) is the specification. This file records the decisions that the prompt left open.

## What we reuse

- `.claude/skills/diff-review` (ClickHouse repository): the vendored `@pierre/diffs` 1.2.12 bundle and the way to serve it. It gives syntax highlighting, split and unified diffs, whole-file views, line selection and annotations.
- `.claude/skills/codex-review/run_review.py`: the model for the `codex exec` call.
- `.claude/skills/review/SKILL.md`: the review rules that stage 11 gives to Codex for `ClickHouse/ClickHouse`.
- `difit`, `pr-review-cockpit`, `patchdesk`: we examined only their descriptions, not their source. None of them describes line provenance through merges of the base branch, which is the base of all other stages.

## Stack

- Node.js 24 with no npm dependencies: `node:http`, `node:sqlite`, `node:test`.
- The frontend is plain JavaScript modules with no build step: `ui/app.mjs` (routes, data, live updates, shared parts), `ui/views.mjs` (the tabs), `ui/diff.mjs` (one renderer view).
- All git work uses the `git` CLI with no shell.

## Processes and state

- The server process is the only writer of `db.sqlite`. The CLI is an HTTP client and starts the server if it is not active.
- One pipeline runs at a time. Questions run in parallel with it.
- `init` of a known PR runs the pipeline again on the same review. Each stage runs again only when its input hash changed.
- If the server stops during a run, the next start runs that pipeline again. Finished stages come from the cache.
- Server-Sent Events (`/api/events`) push review, stage, trace and answer events to the browser.

## Pipeline engine (`src/pipeline.mjs`)

- A stage has `needs` (it is skipped without them) and `uses` (it waits for them if they are in the same run, else it takes their newest output).
- The input hash of a stage covers the base, the head, the outputs of its `needs` and `uses`, its prompt and system prompt, its backend, model and effort.
- Stages 3, 7 and 12 also cache each agent call by its content (the hunks of a file, or a finding and the blobs of its files). After a push, only the calls with a changed input run again.
- Each stage records its calls, tokens, cost, trace and raw events (`~/.prreview/events`).
- An agent stage reads the PR data from the bundle (`~/.prreview/bundles/<id>`). A stage output from the same run that is not finished yet is left out of the bundle, so an agent never reads an output of an older head.
- A failed stage stays failed. The app does not replace one backend with another. The reviewer can run the stage again or change its backend in the config.

## Agents (`src/agents.mjs`)

- Claude: `claude -p --output-format stream-json --json-schema ...`. The options `--setting-sources ""`, `--strict-mcp-config` and `--disable-slash-commands` keep out the settings, hooks, plugins and MCP servers of the user. The tools are `Read,Grep,Glob,Bash` with `--permission-mode dontAsk`, and `Bash` allows only read-only git commands. The prompt goes to stdin. The child gets no `CLAUDE*` variables of a parent session.
- Codex: `codex exec -s read-only -c approval_policy=never --json --output-schema ... -o ...`. A follow-up question uses `codex exec resume <session>`.
- The app checks each structured output against its schema (`src/schema.mjs`). The schemas are strict, as `--output-schema` needs.

## Line provenance (stage 2)

- Added lines: `git blame --incremental <base>..<head>`. Lines of a boundary commit are not PR lines.
- Deleted lines: `git blame --reverse` gives the last commit that has the line. The deleter is the oldest commit on the first-parent chain that descends from it.
- Deletions before a merge of the base branch: the code maps the line back to the fork point with a forward blame and repeats the reverse blame on the first-parent side of the merge.
- A merge commit gets only the lines that it changed itself: the conflict resolution.

## Evidence checks (`src/evidence.mjs`)

- A quote must be a substring of its source after whitespace normalization. Sources: commit messages (by SHA prefix), the PR title and body, review comments (by URL), linked issues, and code (`path:line` with 3 lines of slack).
- The "history" stage refs must exist. An item with no valid ref is marked unverified.
- Answers to questions mark quotes as `<q ref="...">`. The UI shows a failed quote struck through.

## Review rounds (`src/rounds.mjs`)

- "Since my review" applies the PR change at the old head to the new base with `git merge-file`, then compares the result with the new head. So changes from merges of the base branch do not show.
- If the base changed the same lines, the file shows the raw change from the old head, marked "raw".
- The old head is the `commit_id` of the newest review of the GitHub user of `gh`, else the head of the newest earlier analysis (`pipeline_run.head`). The clone keeps a ref for each analyzed head, so a force push does not lose it.

## New pushes (`src/anchors.mjs`)

- A hunk id is `path#` and 6 hex digits of the content hash (`-2`, `-3` for equal hunks of one file). A push that does not change a hunk keeps its id, so outputs of the older head still point at the right hunks.
- `stage_run.head` is the head of each output. `latestOutputs` keeps only the hunks, units and steps that the current diff has (`fitToDiff`), and leaves out the line provenance of an older head.
- When collect saves a new base or head, `planAnchors` maps the lines of each draft and code question through `git diff -U0` from the old to the new commit (the base for the deletions side). A changed line, or new lines inside the range, makes the note outdated; it keeps its first place in `outdated`.
- The units stage uses `ctx.previous('units')`, the output of an older head: its units keep their hunks, and the `units-update` prompt places only the new hunks. `last_unit` keeps a removed unit id from coming back. A forced run starts again. The story stage keeps the old steps when every unit is in one of them.
- `GET /upstream` reads the PR head with `git ls-remote` (no fetch), or the local branch with `git rev-parse`.

## Blast radius (`src/blast.mjs`)

- Changed symbols: the function that encloses each hunk (from the hunk header) and the names that added lines define.
- Users: `git grep -w -p` at the PR head, on two levels. A name with more than 300 matches is "too common".
- ponytail: text search, not a call graph. Upgrade to an LSP or tree-sitter when grep gives too much noise.

## Context pack for questions (`src/qa.mjs`)

A question about selected code goes to the agent with the facts that most questions need, so that the agent seldom needs a tool call:

- An overview that all questions of a review share: the PR and its description, the goal from the summary, the changed files with their descriptions, the change units, and the bugs with their summaries, triggers, locations and verdicts. It comes first in the prompt, so the prompt cache can reuse it from one question to the next.
- For each selected range: the code of the whole function around it (from the definition line to the closing line, at most about 240 lines), the functions that the selection calls (when the PR or the same file defines them), the diff of the hunks, the intent cards, the risk, the authors of the lines (the PR commits, and `git blame` for the lines that the PR did not write), the review threads, the bugs that touch the lines, the users of the symbols and the related code from Codex.

On PR #132815 with Codex at `medium` effort, the question "What can this break?" on `filterPushDown.cpp:1510-1514` took 23 s and 3 tool calls before the pack, and 10 s and no tool calls with it. A question about motivation on `RollupStep.h:27-29` took 7 s and no tool calls.

Questions about a whole file (`Questions.fileContext`) and about the whole PR (`Questions.prContext`) get the same shared overview first, then their own part. On PR #132815 with Codex at `medium`, "What can the changes in this file break?" on `filterPushDown.cpp` took 17 s and "Is anything missing from this PR?" took 8 s, both with no tool calls.

## Instant answers to the quick questions

The five quick questions get an answer from the stage outputs and git, with no AI call (`Questions.instant` in `src/qa.mjs`):

- why: the intent cards with their checked quotes, the PR commits of the lines, and `git blame` for the lines that the PR did not write;
- what can break: the risk of the hunks, the bugs in the lines and in the file, the uses that the PR does not change, and the scope flags;
- who calls: the users from the blast radius; for a function that the selection defines or encloses and that the blast radius does not have, one `git grep` at the head;
- is it tested: the tests that use the symbols, the test files of the PR, the test units of the same story step, and the failed CI checks of the head;
- explain: the file description, the enclosing function, the intent cards, the story step and the callees.

On PR #132815 the answers take 20-130 ms, and about 3 s when a `git grep` over the repository is necessary. "Ask the AI for more" starts an AI session with the context pack and the instant answer. Both the instant answer and the context pack come from one function, `Questions.facts`.

## UI speed

- Syntax highlighting runs in a pool of web workers (`vendor/README.md`). The page shows the plain text at once, and the colors arrive later.
- Each text gets a cache key from its name and a hash of its content. So a second view of the same file uses the cached highlighting and opens in about 30 ms.
- The workers use the Oniguruma WASM engine (`preferredHighlighter: 'shiki-wasm'`). It highlights a C++ file of 8400 lines in 4.5 s; the JavaScript regex engine takes 12.6 s.
- After a file opens, the workers highlight the next 2 files in the background. After a walkthrough step opens, they highlight 2 files of the next step. The pool runs its tasks in order, so the app does not queue more.
- A walkthrough step shows a file with hunks in several steps as a patch of its own hunks only. A patch has no unchanged lines to expand.
- A link to a line outside the hunks opens the whole file (`expandUnchanged`), because the collapsed context does not render that line.

## Safety

- The server listens on `127.0.0.1` only and rejects a request with a different `Host` or `Origin` header.
- All agents are read-only. The app never runs code of the PR.
- The export makes a pending review only. The server uses the `gh` login of the user that started it.

## Not built

- The sandbox that runs the trigger of a bug (an opt-in in the prompt). The verifier reads code only.
- A team deployment with GitHub OAuth.
- UI tests in the repository. The UI was checked by hand in headless Chrome on a real PR.
