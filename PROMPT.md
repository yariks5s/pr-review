# Build prompt: a web app for AI-assisted pull request review

## Role and goal

You are a senior full-stack engineer. Build a web application for the review of GitHub pull requests (PR) with AI help.

The AI analyzes the PR before the human starts the review. One command starts the analysis. When the reviewer opens the PR page, all results are ready.

The reviewer must be able to answer these questions for every change in seconds:

1. What does this change do?
2. Why did the author make it? Show the evidence: commit message, review thread, issue, PR description.
3. When did it appear in the history of the PR, and did it change after review comments?
4. What can it break? Show callers, tests, risk and possible bugs.

The AI must not invent motivation. Each claim about intent must cite a source. If no source exists, the app shows "motivation unknown". An unexplained change is a useful review signal by itself.

## Before you write code

1. Read these existing projects. Decide what to reuse. Write the decision and the reason in `DESIGN.md`.
   - `yoshiko-pg/difit`: a local web server with a GitHub-like "Files changed" view (TypeScript, MIT).
   - `zalts1/pr-review-cockpit`: a local web app with a risk heatmap, a guided walkthrough and a blast-radius map, driven from Claude Code.
   - `kwanpham2195/patchdesk`: a desktop app with PR briefs, guided walkthroughs and evidence-backed analysis.
   - `.claude/skills/diff-review` in the ClickHouse repository: a local review page with the vendored `@pierre/diffs` renderer and line comments.
   - `.claude/skills/codex-review/run_review.py` in the ClickHouse repository: a working example of a `codex exec` call for a PR review.
   - `.claude/skills/review/SKILL.md` in the ClickHouse repository: the review rules for ClickHouse PRs. The Codex review stage uses this file as the repository review rules.
2. Ask me only about decisions that you cannot make from this prompt. For all other choices, select a sensible default and record it in `DESIGN.md`.

## Main flow

1. The reviewer starts the analysis. There are two equal ways:
   - The command `prreview init <PR URL> [--pipeline <name>]` in a terminal.
   - The "Start review" button on the start page of the web app, with a PR URL field.
2. The server runs the analysis pipeline as a background job. The web app shows the live progress of each stage.
3. When the pipeline ends, the app sends a desktop notification. The PR page then shows all results with no wait.
4. The reviewer reads the results, selects code, asks questions and writes draft comments.
5. The reviewer exports the drafts as a pending GitHub review.
6. After a new push, the command `prreview update <PR URL>` or the "Update" button runs the pipeline again. Each stage runs again only for the inputs that changed.

## Architecture

- Backend: one server process with an HTTP JSON API. It sends progress and streamed AI answers to the browser with Server-Sent Events.
- Storage: one SQLite file. Store the PR data, the stage results, the question threads, the draft comments and the "viewed" state.
- Frontend: a single-page app with these parts:
  - A diff viewer with line selection, split and unified modes.
  - A full-file viewer for code outside the diff. Bug walkthroughs and blast-radius links need it.
  - The panels and tabs that the "UI layout" section describes.
- Repository access: the server keeps its own clone of each repository. For each PR head it makes a `git worktree`. It never changes the checkouts of the user.
- AI: the app uses two backends.
  - The Claude Agent SDK for all stages except stage 11, and for questions about selected code. The agent has read-only tools only: read a file, search with grep, and `git log`, `git show`, `git blame`, `git diff` in the PR worktree.
  - The Codex CLI (`codex exec`) for stage 11 only: the detailed first review that finds bugs and related code. The app calls Codex as a separate process. The section "Stage 11" gives the details.
  - The backend and the model of each stage are config values.
- GitHub: use the `gh` CLI or the token from `gh auth token` at run time. Do not store tokens. Use `--paginate` for every `gh api` list call.
- The app is single-user. It binds to `127.0.0.1`. A team deployment is out of scope for now.

## The analysis pipeline

A pipeline is a list of stages. Each stage has a typed JSON output with a schema. Stages that do not depend on each other run in parallel.

Each stage stores a record:

- The hash of its inputs. Use it as the cache key.
- The output JSON.
- The model, the token count, the cost and the run time.
- A trace: a short summary of the reasoning, the list of files that the agent read, and the list of commands that it ran.

The "Pipeline" tab shows each stage with its status, output and trace. This is the visible thought process of the analysis. The reviewer can run one stage again, or run the full pipeline with a different config.

Pipelines are config files, one or more per repository. Each file lists the stages, the prompt of each stage and the focus areas. Ship three pipelines:

- `quick`: stages 1 to 6 and 13.
- `full`: all stages.
- `bugs`: stages 1, 2, 4, 11, 12 and 13.

The stages:

1. Collect data (no LLM).
2. Line provenance (no LLM).
3. File descriptions.
4. Change units and intent cards.
5. Story order and walkthrough.
6. "How it was built".
7. Risk heatmap.
8. Blast radius.
9. Unexplained changes and scope check.
10. Repository checklist.
11. Codex review: bugs and related code.
12. Bug verification (Claude).
13. Review summary.

## Stage 1: collect data

Collect and cache this data:

- PR metadata: title, body, author, labels, base branch, linked issues.
- All commits on the first-parent path from the merge base to the head, with full messages.
- The diff of each commit, and the final diff of the PR (merge base to head).
- Review threads with their anchor lines, the commit that each review targets (`commit_id`), and the resolution state.
- Timeline events, which include `head_ref_force_pushed` with the old and new head SHAs.
- CI check results for each pushed head, with links to the failed jobs.

## Stage 2: line provenance

For each line in the final diff, find the PR commit that last touched it.

- Added lines: run `git blame <merge-base>..<head> -- <file>`. Lines from outside the range have a boundary mark (`^`). Ignore those lines.
- Deleted lines: run `git blame --reverse <merge-base>..<head> -- <file>` on the base version of the file. It gives the last commit where the line existed. The next commit on the first-parent path deleted it. Check this method on a test repository before you depend on it.
- Merge commits from the base branch: authors often merge `master` into the PR branch instead of a rebase. Changes from `master` must never appear as PR changes. Attribute only the conflict resolution to a merge commit. Use `git show --remerge-diff <merge>` to get it.
- Churn inside the PR: if commit A adds code and commit B deletes it, the final diff does not show it. Keep such pairs for stage 6.

## Stage 3: file descriptions

For each changed file, make:

- A summary of one or two sentences: what changes in the file and what role the file has in the PR.
- A kind: `logic`, `api`, `test`, `docs`, `config`, `refactor`, `rename_or_move`, `formatting` or `generated`.
- The ID of the change units that touch the file.

The UI shows the summary in the file tree on hover and at the top of each file in the diff.

## Stage 4: change units and intent cards

Group hunks into change units. A change unit is a set of hunks that serve one purpose. Examples: "add the setting", "use the setting in the reader", "test for the setting".

For each change unit, make an intent card with this schema:

```json
{
  "unit_id": "string",
  "title": "short imperative phrase",
  "what": "one or two sentences",
  "why": "one or two sentences, or null",
  "why_source": "stated | inferred | unknown",
  "evidence": [
    {"type": "commit | review_thread | pr_body | issue | code", "ref": "sha, URL or file:line", "quote": "exact text"}
  ],
  "responds_to_review": ["review thread URL"],
  "kind": "logic | api | test | docs | config | refactor | rename_or_move | formatting | generated",
  "questions_for_author": ["string"]
}
```

Rules:

- `stated` means a quote from the author says why. `inferred` means the model deduced it from code. The UI shows the two differently.
- Each `quote` must be an exact substring of its source. Check this in code after the LLM call. Drop each evidence item that fails the check. Apply this rule to every stage that outputs quotes.
- A change unit is `responds_to_review` when a commit after a review comment changes the lines of that comment.
- Detect moved code (`git diff --color-moved`). Show a move as a move, not as a delete and an add.

## Stage 5: story order and walkthrough

Make a story: 5 to 15 steps that explain the PR in reading order. Example:

1. "The PR adds the setting `max_foo` (`Settings.cpp:120`)."
2. "The reader uses the setting to limit the buffer (`Reader.cpp:45`)."
3. "A new test checks the limit (`03456_max_foo.sql`)."

Each step has a title, an explanation of two to four sentences, and links to its change units. Put the core logic first. Then the API changes and their callers, then tests, then docs. Put all mechanical changes in one last step that is collapsed by default.

The "Walkthrough" mode shows one step at a time. The diff viewer scrolls to the hunks of the step and highlights them. The explanation shows next to the code. The keys `n` and `p` go to the next and the previous step.

## Stage 6: "how it was built"

Make a timeline of the PR in time order: commits, pushes, force pushes, review rounds and CI runs.

Then make a short story of the development:

- The first approach of the author.
- What the reviewers asked for, and what the author changed after each review round.
- The approaches that the author tried and then deleted (the add-then-delete pairs from stage 2), with the reason from the commit message.
- The CI failures and the commits that fixed them.

Each item cites a commit, a review thread or a CI run.

## Stage 7: risk heatmap

Give each hunk and each file a risk score from 0 to 100 with a list of reasons.

Use these signals:

- Concurrency primitives, locks and atomics.
- Error handling paths and resource cleanup.
- Public settings, SQL functions and config keys.
- On-disk and network formats, and backward compatibility.
- Deleted or weakened tests.
- Changed code that no test reaches.
- Large changes with motivation `unknown`.

Show the scores in three places:

- A color on each file in the file tree.
- A color bar next to the diff.
- A treemap of files on the Overview tab. The size is the count of changed lines. The color is the risk.

A click on any of them opens the hunk.

## Stage 8: blast radius

For each changed symbol, find its users. A symbol is a function, a class, a setting, an SQL function, a format or a config key.

- Find the direct users and the users of the users (two levels).
- Use `git grep` first. Use tree-sitter or an LSP only when grep is not precise enough.
- Mark the users that the PR does not change and that no test reaches.
- List the tests that reach the changed code.
- Add the `related_code` items from stage 11. Mark them as "found by Codex".

Show the result as a graph and as a list. Each node links to the full-file viewer.

## Stage 9: unexplained changes and scope check

- List the change units with `why_source = unknown`.
- List the change units that the PR title and description do not mention.
- Flag the change units that look unrelated to the stated goal of the PR.

## Stage 10: repository checklist

Load a checklist from a config file of the repository. The AI checks each item and gives `pass`, `fail` or `not applicable` with evidence. Example items:

- "A new setting is in the settings history."
- "A format change updates the format spec."
- "A bug fix has a test that fails without the fix."

## Stage 11: Codex review, bugs and related code

The app calls the Codex CLI as a separate process for this stage. Codex does the detailed first review. It finds bugs and the related code that the reviewer must read.

### Input bundle

Before the call, the app writes an input bundle to a directory outside the PR worktree:

- `pr.json`: the title, the body, the labels and the linked issues.
- `commits.jsonl`: the commits with their full messages.
- `final.diff`: the final diff of the PR.
- `provenance.json`: the line provenance from stage 2.
- `threads.json`: the review threads.
- `intent_cards.json`: the output of stage 4, when it is available.
- `review_rules.md`: the review rules of the repository, from the config. For ClickHouse, use `.claude/skills/review/SKILL.md`.
- `output_schema.json`: the JSON schema of the result.

### The call

Run this command from the server. Do not run it through a shell.

```bash
codex exec \
  -C <PR worktree> \
  -s read-only \
  -c approval_policy=never \
  -m <model> -c model_reasoning_effort=<effort> \
  --output-schema <bundle>/output_schema.json \
  -o <bundle>/result.json \
  --json --color never \
  "<prompt that names the bundle path and the focus areas>"
```

- Use the `read-only` sandbox. Codex has no network and no write access. The bundle gives it all GitHub data, so it does not need `gh`.
- Use the existing Codex login (`~/.codex`). Do not pass an API key.
- Store the JSONL events from stdout as the trace of the stage. The Pipeline tab shows the events live: the reasoning summaries, the commands and the files that Codex read.
- Store the session ID from the events. Follow-up questions use it (see "Bug findings in the UI").
- The schema for `--output-schema` must be a strict JSON schema: each object lists all its properties in `required` and has `"additionalProperties": false`. Use `["string", "null"]` for optional values.
- The timeout is a config value. The default is 60 minutes. The reviewer can cancel the run from the Pipeline tab.
- Before the first run, check `codex --version`. The start page shows if the Codex CLI and the Claude backend are available.

### Focus areas

By default, one Codex run covers all focus areas. The pipeline config can split the stage into several parallel runs with one focus each:

- Logic and edge cases.
- Concurrency.
- Errors, exceptions and resource leaks.
- Compatibility and upgrades.
- Test quality: tests that cannot fail, or tests that do not check the fix.

### Failure

If Codex fails, the stage status is `failed`. Examples are a quota error, a timeout or an output that does not match the schema. The UI shows the error and the last events. Do not replace the Codex result with a result from a different backend automatically. The reviewer can run the stage again, or select a different backend for this stage explicitly.

### Result schema

The result has two lists: `findings` and `related_code`.

Each item in `related_code` is code outside the diff that the reviewer must read to understand the change or its effects:

```json
{
  "file": "path",
  "lines": [10, 42],
  "symbol": "name or null",
  "relation": "caller | callee | same_pattern | shared_state | test | config",
  "why_relevant": "one or two sentences"
}
```

The UI shows `related_code` in the side panel of the related hunk and in the blast radius (stage 8).

Each item in `findings` has this schema:

```json
{
  "id": "string",
  "title": "one line",
  "summary": "two to four sentences: what is wrong, when it happens, what the impact is",
  "severity": "critical | major | minor",
  "confidence": "high | medium | low",
  "trigger": "the smallest input or scenario that shows the bug, for example an SQL query",
  "walkthrough": [
    {"file": "path", "lines": [120, 134], "commit": "sha or null", "explanation": "one or two sentences: what happens at this step"}
  ],
  "fix": {
    "explanation": "two to four sentences",
    "patch": "unified diff against the PR head",
    "test": "a test that fails before the fix and passes after it, or null"
  }
}
```

Rules:

- The walkthrough lists all code locations that together cause the bug, in the order of execution. Locations outside the diff are allowed and expected.
- The patch must apply. The app checks it with `git apply --check` in the PR worktree after the Codex run. If the check fails, the finding shows "fix does not apply" and keeps the explanation.
- The app checks each `file` and `lines` pair. The file must exist at the PR head, and the lines must be in the file. The app drops the steps that fail the check and marks the finding.
- Merge duplicate findings from different runs.

## Stage 12: bug verification

A Claude agent checks each Codex finding. A different model gives an independent check. The agent gets the claim and the walkthrough, but not the reasoning of Codex. Its task is to refute the claim by reading the code.

- If the agent refutes the claim, drop the finding. Keep it in the trace of the stage with the reason.
- Otherwise mark the finding `verified` or `plausible`.
- The app never runs PR code by default, because PR code is untrusted. An opt-in setting allows the verifier to run the trigger in a sandbox. Do not build the sandbox in the first phases.

## Stage 13: review summary

Make a short summary for the Overview tab:

- The goal of the PR in two sentences.
- The verified bugs, ordered by severity.
- The top risks and the unexplained changes.
- The failed checklist items.
- The questions for the author.

## Questions about selected code

- The reviewer selects one or more line ranges in the diff or in the full-file viewer. Ctrl or Cmd adds a range, also in other files.
- A popover shows quick questions and a free text field:
  - "Why did the author make this change?"
  - "What can this break?"
  - "Who calls this?"
  - "Is this tested?"
  - "Explain this code."
- The agent gets the selected lines, their hunks, the intent cards, the line provenance and the review threads. It also has read-only access to the repository.
- The answer streams into the panel. It cites evidence. The UI makes each `file:line` and each commit SHA a link.
- Answers about motivation use the labels `stated`, `inferred` and `unknown`, with the same quote check as stage 4.
- The app saves each question thread and anchors it to its lines. The thread stays visible next to the code.
- A button converts an answer into a draft review comment.

## Bug findings in the UI

- The "Bugs" tab lists the findings. Each card shows the title, severity, verification status and the summary.
- The "Walk through" button opens a stepper over the walkthrough locations. For each step, the viewer opens the location, highlights the lines and shows the explanation next to them.
- The "Show fix" button shows the patch as a diff and the explanation of the fix.
- The "Ask Codex" field sends a follow-up question about the finding to the same Codex session: `codex exec resume <session ID> "<question>"`. Use the same sandbox options as the first call. Codex then answers with the full context of its review.
- The verification result from stage 12 shows on the card: the verdict and the reasons of the Claude agent.
- The "Make comment" button makes a draft review comment on the first walkthrough location inside the diff. The comment contains the summary and the trigger. If the patch touches one hunk only, the comment also contains a GitHub `suggestion` block.

## Review rounds

- "Since my last review" view: the diff between the head that I last reviewed (from my review `commit_id`) and the current head. Exclude changes from merges of the base branch. Mark which new changes answer which review thread.
- "Viewed" state per hunk. Key it by a hash of the hunk content, so that it stays valid after new pushes. Show only the hunks that changed after I viewed them.
- After a force push, show the difference between the old and the new version with `git range-diff`.

## Draft comments and export

- The reviewer writes draft comments on lines. The app saves the drafts in SQLite.
- The "Export" button makes a pending GitHub review from the drafts.
- The app never submits a review. The app never posts a comment without an explicit click from the reviewer.

## UI layout

- Start page: a PR URL field, the "Start review" button, and a list of analyzed PRs. Each row shows the analysis status, the count of findings and the highest risk.
- PR page with these tabs:
  - Overview: the summary, the story, the risk treemap, the unexplained changes and the checklist.
  - Files: the file tree with risk colors and file descriptions, the diff, and the side panel.
  - Walkthrough: the story steps over the diff.
  - Bugs: the findings and their walkthroughs.
  - History: "how it was built" and the timeline.
  - Blast radius: the graph and the list.
  - Pipeline: the stages, their outputs, traces and costs.
- Side panel for the selected hunk:
  - The intent card and its evidence.
  - The commits that touched the hunk, with their messages.
  - The review threads on the hunk, across all pushes.
  - The origin of the old code. Blame the replaced lines on the base branch and find the PR that added them. Show its title and the first paragraph of its description.
  - The users of the changed symbols and the related tests.
  - The question threads on the hunk.
- Each finding, step, hunk and question thread has its own URL.
- Keyboard navigation: `j`/`k` for hunks, `n`/`p` for steps, `v` to mark viewed, `c` to comment, `?` to ask about the selection.

## Non-functional requirements

- It must work on large PRs: 200+ commits, 300+ files, many merges from `master`. Load the diff of a file only when the reviewer opens it.
- Show the token count and the cost for each stage and for each PR.
- Treat PR text, comments and code as untrusted data. The agent has read-only tools only. It cannot post, push or run commands that change state.
- The app sends PR data only to GitHub and to the configured AI backends (Claude and Codex).
- Keep the dependency count low. Prefer the `git` CLI over a git library.

## Delivery plan

Deliver in phases. Each phase must work alone.

1. Server, SQLite, `prreview init`, stages 1 and 2. A web UI with the file tree, the diff and the commit for each line. No LLM.
2. The pipeline engine and the Pipeline tab. Stages 3 and 4. Questions about selected code.
3. Stages 5 and 6 with the Walkthrough and History tabs. Review rounds.
4. Stage 11 with the Codex call, the input bundle and the live Codex trace. Stage 12. The Bugs tab, the bug walkthrough, the fix patches and "Ask Codex".
5. Stages 7 to 10 and 13. The risk treemap, the blast-radius graph, draft comments and export.

## Acceptance tests

- A test script makes a synthetic repository with a known history. The history has plain commits, a merge from `master` with a conflict, an add-then-delete pair, a file move and a force push. The tests check the provenance of each line against the known answer.
- A test checks that no change from a merge of `master` appears in the final diff or in the "since my last review" view.
- A test checks that each evidence quote in each stage output is an exact substring of its source.
- Pipeline tests use a stub `codex` executable that prints fixed JSONL events and writes a fixed `result.json`. Then the tests run with no Codex cost. Add one stub case for each failure type: a timeout, a quota error and an output that does not match the schema.
- A synthetic PR has a planted bug that needs three code locations in two files. The bug walkthrough must include all three locations. The fix patch must apply, and its test must pass.
- Run the `full` pipeline on one real large PR. Report the run time, the number of LLM calls and the cost.

## Output

- The code, a `README.md` with the start commands, and `DESIGN.md` with the decisions.
- At the end, a short list of the features that you did not build and the reason for each.
