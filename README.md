# prreview

AI help for the review of GitHub pull requests, on your own machine.

Paste a PR link. prreview analyzes the PR in the background with Claude and Codex, and then shows it as a story that you read step by step. For each change you see what it does and why the author made it, with quotes from the commits and the PR. You also see the risky parts, the bugs that Codex found, and the answers to your questions next to the code.

![A step of the walkthrough: all files of the step in one view, with the intent of each change in the diff](docs/screenshots/walkthrough.webp)

- [Quick start](#quick-start)
- [A tour of the review page](#a-tour-of-the-review-page)
- [Keys](#keys)
- [What the analysis does](#what-the-analysis-does)
- [After a new push](#after-a-new-push)
- [Share and export](#share-and-export)
- [Configuration](#configuration)
- [Development](#development)

## Quick start

You need:

- Node.js 24 or later. There are no npm dependencies.
- `git`, and the `gh` CLI with a login (`gh auth login`).
- The Claude Code CLI (`claude`) with a login that works with no terminal (`claude setup-token`, see [Claude login](#claude-login)).
- The Codex CLI (`codex`) for the bug review.

```bash
git clone https://github.com/yariks5s/pr-review.git && cd pr-review
npm test                 # about 70 tests with stub agents, no AI cost
./prreview.mjs serve     # http://127.0.0.1:8791
```

For a large repository, tell prreview where your local clone is, so that the first fetch is fast. Write `~/.prreview/config.json`:

```json
{ "references": { "ClickHouse/ClickHouse": "/path/to/your/ClickHouse" } }
```

Then open `http://127.0.0.1:8791` and paste a PR: a URL, `owner/repo#123`, or a number in the default repository. "A local branch" takes a repository path, a base and a head. The full analysis of a large PR takes 10-15 minutes. The browser shows a notification when it is ready.

The terminal can do the same:

```bash
./prreview.mjs init <PR URL> [--pipeline quick|full|bugs] [--no-wait]
./prreview.mjs update <PR URL>
./prreview.mjs init --repo <dir> --base <ref> --head <ref>
```

The server listens on `127.0.0.1` only. From another machine, forward the port: `ssh -L 8791:127.0.0.1:8791 <host>`.

## A tour of the review page

The rail on the left has three modes. **Story** has the overview, the bugs and the numbered steps of the PR. **Files** has the file tree. **Search** searches all the files of the PR. History, Since my review, Blast radius and Pipeline are at the bottom of the Story rail. The `⋯` menu in the header has Analyze again, Share, the split or unified view, Open a file and the pipeline.

### Overview

The summary of the PR, its top risks with links to their files, the bugs, the questions for the author, the changes that nobody explained, and the repository checklist. Each card can close, and it stays closed.

![The overview: summary, top risks, bugs and the other cards](docs/screenshots/overview.webp)

### Walkthrough

The story of the PR in reading order. Each step has a short title and a description. You see all files of the step in one view, one card per file. Click a file above the diff to see only that file. The intent of each change is in the diff: what it does and why, and if the why is *stated* by the author or *inferred* from the code. A file with changes in several steps shows in each step only the changes of that step. A step gets a ✓ when you viewed all its changes.

### Files and questions

The diff of each file, like an editor. Hover over a line to see the commit that wrote it. The bar at the right of the diff has one segment for each hunk, colored by its risk. Click a segment, or press `j` or `k`, to open the hunk in the side panel: its intent, its risk, its commits, its bugs, its review threads, and the PR that wrote the replaced lines. The check box of a file in the left panel marks all its hunks viewed.

Select lines to ask a question about them, or to write a draft comment. Five quick questions (why, what can break, who calls this, is it tested, explain) get an answer from the analysis at once, with no AI call. Your own questions go to the AI with the context of the PR, and the answer shows next to the code. "Ask" in the header asks about a whole file or the whole PR.

![A file with a question and its answer next to the code, and the side panel of the hunk](docs/screenshots/files.webp)

"All files" is an explorer of the whole repository at the PR head. Ctrl+P opens any file by its name, its path, or some letters of it (`fpd` finds `filterPushDown.cpp`). A link in an answer, such as `file.cpp:120-130`, opens the file at those lines.

### Bugs

The bugs that Codex found, each with its severity and the verdict of an independent verification. "Walk through" shows the path of the bug through the code, one place at a time. "Make comment" makes a draft comment, with a GitHub `suggestion` block if the fix changes one hunk. "Ask Codex" continues the Codex session of the review.

![The walkthrough of a bug: the steps, the explanation of the current step, and the code](docs/screenshots/bug.webp)

### Find, search and go to definition

Ctrl+F finds in the open code, with the match case, whole word and regular expression options. Ctrl+Shift+F searches all the files of the PR head. The changed files come first, then the related files: the users of the changed code, and the code that Codex found related. A result opens the file at its line, with its matches marked.

![Search in files in the rail, and the find in the opened file](docs/screenshots/search.webp)

Right-click a name in the code for Go to Definition, Go to Implementations and Find All References. These use a text search (`git grep` and some rules for C++), not a compiler, so they can find a name that is not the same symbol.

![The right-click menu on a name in the code](docs/screenshots/menu.webp)

### History, Since my review, Blast radius, Pipeline

- **History**: how the PR was built. The approaches, the review rounds, the code that the author dropped, and the CI fixes, each with its sources. The commits, the reviews and the force pushes (with `range-diff`) are in a card below.
- **Since my review**: the changes since your last review on GitHub, or since an earlier analysis. Changes from merges of the base branch are not shown.
- **Blast radius**: the users of each changed function, on two levels, and the tests that reach the changed code.
- **Pipeline**: each stage with its status, model, time, tokens and cost, and its thought process: the reasoning, the files that the agent read, and its commands. You can run one stage again.

![How the PR was built](docs/screenshots/history.webp)

![The pipeline with the thought process of the Codex review](docs/screenshots/pipeline.webp)

## Keys

| Key | Action |
|---|---|
| `n`, `p` | next and previous step (walkthrough and bug walkthrough) |
| `]`, `[` | next and previous file of a step |
| `j`, `k` | next and previous hunk of a file |
| `v` | mark the hunk viewed |
| `c` or `?` | ask about the selected lines |
| Ctrl or Cmd + select | add a range to the selection, also in another file |
| Ctrl+P or `t` | open a file |
| Ctrl+F, then Enter / Shift+Enter or F3 / Shift+F3 | find in the code, next and previous match |
| Ctrl+Shift+F | search in files |
| F12, Ctrl+F12, Shift+F12 | definition, implementations, references of the name that you clicked last |
| Esc | close the find, the menus and the side panel |

## What the analysis does

The full pipeline has 13 stages. A stage with the same inputs comes from the cache, so "Analyze again" is fast when little changed.

| # | Stage | Backend | Output |
|---|---|---|---|
| 1 | collect | git, gh | commits, files, hunks, review threads, force pushes, CI failures, churn |
| 2 | provenance | git | the PR commit of each added and deleted line |
| 3 | files | Claude | a description and a kind for each file |
| 4 | units | Claude (Opus) | change units with intent cards: what, why, the source of the why, quotes |
| 5 | story | Claude | the PR as a story in reading order |
| 6 | history | Claude | how the PR was built: approaches, review rounds, dropped code, CI fixes |
| 7 | risk | Claude (Opus) | a risk score and reasons for each hunk |
| 8 | blast | git grep | the users of the changed symbols on two levels, and the tests |
| 9 | scope | Claude | changes with no motivation, not in the description, or unrelated |
| 10 | checklist | Claude (Opus) | the repository checklist, item by item |
| 11 | codex | Codex | bugs with a walkthrough and a fix, and related code |
| 12 | verify | Claude (Opus) | an independent attempt to refute each bug |
| 13 | summary | Claude | the goal, the top risks, the questions for the author |

The app does not trust the AI blindly:

- It checks each quote against its source and drops the quotes that fail. A "stated" motivation with no valid quote of the author becomes "inferred".
- It checks the files and lines of each bug walkthrough.
- It runs `git apply --check` on each fix.

## After a new push

prreview checks the PR for new commits when you open it, and every 3 minutes. A bar then offers "Update the analysis". The page stays usable while the analysis runs again:

- A hunk keeps its id while its content does not change. So your "viewed" marks, and the results of the older analysis, stay on the hunks that did not change.
- Drafts and questions move with their lines. If their lines changed, they show "The code changed after…". An outdated draft stops the export until you edit it.
- The model places only the new hunks in the change units. The story stays the same if no unit is new.

## Share and export

- **Export drafts** in the header makes a pending GitHub review from your draft comments. prreview never submits a review.
- **Share** in the `⋯` menu makes an HTML report (one file with no scripts), a Markdown summary with links to the lines on GitHub, or the data as JSON. prreview does not send these files anywhere. The same files are at `/api/reviews/<id>/report.html`, `report.md` and `report.json`.

## Configuration

All data is in `~/.prreview` (set `PRREVIEW_HOME` to change it). The port is 8791 (set `PRREVIEW_PORT`). The optional `~/.prreview/config.json` changes the defaults in `src/config.mjs`, and the server reads it again for each analysis. An example:

```json
{
  "references": { "ClickHouse/ClickHouse": "/home/ubuntu/ClickHouse" },
  "claude": { "model": "sonnet", "models": { "ask": "opus", "units": "opus", "risk": "opus", "checklist": "opus", "verify": "opus" } },
  "codex": { "effort": "xhigh", "timeout_min": 60, "split_focus": false },
  "stages": { "story": { "backend": "codex", "effort": "medium" } },
  "qa": { "backend": "claude" },
  "checklists": { "owner/repo": ["A bug fix has a test."] },
  "pipelines": { "fast-bugs": ["collect", "provenance", { "stage": "codex", "focus": ["Concurrency."] }, "summary"] }
}
```

| Key | What it does |
|---|---|
| `references` | a local checkout to borrow git objects from, so that the first fetch of a large repository is fast |
| `claude.models` | the model of each stage, and `ask` for the questions. The defaults: Opus for the questions, `units`, `risk`, `checklist` and `verify`; Sonnet for the summaries |
| `backend` | the backend of all stages except `codex`. `"backend": "codex"` uses only Codex |
| `qa` | the backend and the model of the questions |
| `checklists` | the checklist of each repository |
| `pipelines` | your own pipelines, with the stages and their options |
| `max_worktrees` | the number of PR checkouts to keep (default 3) |

### Claude login

The server runs `claude -p` with read-only tools, and with no settings, hooks, plugins or MCP servers of your own. This child process needs a login that works with no terminal. If a stage fails with "OAuth session expired", run `claude setup-token` and start the server with `CLAUDE_CODE_OAUTH_TOKEN` set.

## Development

```bash
npm test
```

The tests make small git repositories with a known history. Stub programs replace `claude`, `codex` and `gh`, so the tests cost nothing. `DESIGN.md` has the design decisions, and `PROMPT.md` the original specification.

## License

Apache License 2.0, see `LICENSE`. The vendored code in `vendor/` has its own licenses (Apache-2.0, MIT, ISC, BSD), see `vendor/THIRD_PARTY_LICENSES.txt`.
