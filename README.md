# prreview

A local web app for the review of GitHub pull requests with AI help. One command analyzes the PR before the review starts. When you open the PR page, the results are ready.

## Quick start on a new machine

```bash
git clone https://github.com/yariks5s/pr-review.git && cd pr-review
npm test                 # about 65 tests with stub agents; no AI cost
gh auth login            # if gh is not logged in
claude setup-token       # a Claude login that works with no terminal, see "Claude login"
```

Tell the app where your local clone of the repository is. This makes the first fetch fast. Write `~/.prreview/config.json`:

```json
{ "references": { "ClickHouse/ClickHouse": "/path/to/your/ClickHouse" } }
```

Then run `./prreview.mjs serve`, open `http://127.0.0.1:8791` and paste a PR URL. A full analysis of a large PR takes 10-15 minutes. If only Codex works on your machine, add `"backend": "codex"` to the config.

## Requirements

- Node.js 24 or later. There are no npm dependencies.
- `git` and an authenticated `gh` CLI.
- The Claude Code CLI (`claude`) for all stages except the Codex review, with a login that works in headless mode (see "Claude login").
- The Codex CLI (`codex`) for the detailed first review (stage 11).

## Start

Start the server one time:

```bash
./prreview.mjs serve
```

Then open `http://127.0.0.1:8791` and start a review on the start page. The field takes a PR URL, `owner/repo#123`, or a bare number (`123`) in the default repository. The default repository is `default_repo` in the config, or the only key of `references`. "A local branch" takes a repository path, a base and a head. The pipeline page then shows the progress, and the browser shows a notification when the analysis is ready. "Analyze again" in the header of a review gets the newest commits and runs the pipeline again. Unchanged stages come from the cache.

The same from a terminal:

```bash
./prreview.mjs init <PR URL> [--pipeline quick|full|bugs] [--no-wait]
./prreview.mjs update <PR URL>
./prreview.mjs init --repo <dir> --base <ref> --head <ref>
```

`init` starts the server in the background if it is not active.

The server listens on `127.0.0.1` only. To use it from a different machine, forward the port: `ssh -L 8791:127.0.0.1:8791 <host>`.

## What the analysis does

The full pipeline has 13 stages. The Pipeline tab shows each stage with its status, cost, output and thought process (the reasoning, the files that the agent read and its commands). You can run one stage again.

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

The app checks each quote of the AI against its source and drops the quotes that fail. A "stated" motivation without a valid quote of the author becomes "inferred". The app also checks the files and lines of each bug walkthrough, and runs `git apply --check` on each fix.

## The review page

The header has the PR title, its size, "Ask", "Export N drafts", the GitHub link, and a `⋯` menu with "Analyze again", "Share", the split or unified view, "Open a file" and the pipeline. The rail on the left switches between **Story** and **Files**.

- **Story**: "Overview", "Bugs" and the numbered steps of the story, each with its files and lines. A step turns into ✓ when you viewed all its hunks. "History", "Since my review", "Blast radius" and "Pipeline" are at the bottom.
- **Overview**: cards for the summary, the top risks (with links to their files), the bugs, the questions for the author, the unexplained changes, the checklist and your questions about the PR. The cards remember if you close them.
- **A step**: its title and a two-line description (click for all), then the files of the step one at a time (`[` and `]`, or the list). A file with hunks in several steps shows only the hunks of this step, with links to the other steps. `n` and `p` go to the next and the previous step.
- **Bugs**: each bug with its severity, the verdict of the verification, "Walk through", "Make comment" and "Ask Codex". The trigger, the verification and the fix are in "Trigger, verification and fix". "Make comment" makes a draft with a GitHub `suggestion` block when the fix changes one hunk.
- **History**: how the PR was built, with the commits, reviews, force pushes (`range-diff`) and the code that the author added and then deleted in collapsed cards.
- **Since my review**: the PR changes since your last review on GitHub, or since an earlier analysis of another head. Changes merged from the base branch are not shown.
- **Blast radius**: a graph and a list of the users of each changed symbol, and the related code from Codex.
- **Pipeline**: the stages, the costs and the thought process.

**Find and search** work as in VS Code. Ctrl+F finds in the open code (`Enter` and `Shift+Enter`, or F3, move between the matches; Aa, ab and .* are the options). A match in the lines that the diff collapses opens the whole file. Ctrl+Shift+F searches all the files of the PR head in the rail, the changed files first, then the related ones (the users of the changed code, the related code and the bug steps from the analysis). A result opens the file at its line with its matches marked. Right-click a name in the code for "Go to Definition" (F12), "Go to Implementations" (Ctrl+F12), "Find All References" (Shift+F12), find and search with it, and "Ask about" it. These come from a text search with `git grep`, not from a compiler: an implementation is a derived class, an override or a definition `Class::name(`, and a definition skips the declarations that end with `;`.

**Files** works like an editor. "Changed" lists the files of the PR, and "All files" is an explorer of the whole repository at the PR head. Ctrl+P (or `t`) opens any file by name, path or letters of it, for example `fpd` for `filterPushDown.cpp`. The open files stay as tabs above the editor. A file that the PR does not change opens at the PR head, and you can select its lines and ask about them too.

Click a line to open the side panel of its hunk: its purpose, its bugs and your questions, with the other details in collapsed sections. `Esc` or `×` closes it. Drag the borders to resize the rail, the side panel, and the two columns of a split diff. Double-click a border to reset it.

A code reference in an answer (`file.cpp:120-130`, a short path, or `:120` for the last file) opens in the Files tab. A line outside the hunks opens the whole file, and a file that the PR does not change opens at the PR head. If several files end with a short path, a list asks which one.

To ask about more than a few lines, use "Ask" above the diff, or "Ask" in the header for the whole PR and the code base. The answers show in the side panel of the file and on the Overview tab. A file question gets the file, its diff, its commits, cards, risk, bugs, threads and the users of its symbols. A PR question gets the story, the history, the riskiest hunks, the failed checklist items, the open questions and the whole diff, and the AI searches the checkout for the rest.

Select lines in a diff to ask a question about them or to write a draft comment. The five quick questions (why, what can break, who calls, is it tested, explain) get an answer from the analysis at once, with no AI call; "Ask the AI for more" then gives a deeper answer. A question of your own goes to the AI with a context pack: the overview of the PR and its analysis, the whole function around the selection, the functions it calls, the diff, the intent cards, the risk, the authors of the lines, the review threads, the bugs and the users of the code. So most answers need no extra file reads. Ctrl or Cmd adds a range, also in another file. The answer appears next to the code. Keys: `j`/`k` next and previous hunk, `v` mark the hunk viewed, `c` or `?` open the question box for the selection, Ctrl+P or `t` open a file.

The "Export drafts" button in the header makes a pending GitHub review from the drafts. The app never submits a review.

## New pushes after the analysis

The app checks the PR (or the local branch) for new commits when you open a review, and every 3 minutes. A bar below the tabs then shows "New commits" and an "Update the analysis" button. The page stays usable while the analysis runs again:

- A hunk keeps its id while its content does not change, so the "viewed" marks and the results of the older head stay on the hunks that did not change. The bar tells which results are still of the older head. The line provenance of an older head is not shown.
- Drafts and questions move with their lines. If their lines changed, they show "The code changed after…". An outdated draft stops the export until you edit or delete it.
- The units keep their unchanged hunks, and the model places only the new hunks. The story stays the same if no unit is new.
- Questions about a bug stay with the Codex review of their head. After a new Codex review they are under "Questions about the bugs of an older analysis".

## Share

"Share" in the header of a review makes:

- an HTML report: one file with no scripts and no external parts, with the summary, the bugs and their path through the code, the story, the intent cards, the files with their diffs, the history, the checklist, the blast radius, and the questions and answers;
- a Markdown summary for a PR comment, Slack or an issue, with links to the lines on GitHub at the PR head;
- the data as JSON.

prreview does not send these files anywhere. The same files are at `/api/reviews/<id>/report.html`, `report.md` and `report.json` (`?threads=0`, `?diff=0`, `?download=1`).

## Configuration

All data is in `~/.prreview` (set `PRREVIEW_HOME` to change it). The port is 8791 (set `PRREVIEW_PORT`). The optional `~/.prreview/config.json` changes the defaults in `src/config.mjs`. The server reads it again for each analysis. Examples:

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

- `references`: a local checkout to borrow git objects from, so the first fetch of a large repository is fast. If the checkout is shallow, the clone has the same history boundary.
- `claude.models`: the model of each stage, and `ask` for the questions in the UI. The defaults use Opus for the questions, `units`, `risk`, `checklist` and `verify`, and Sonnet for the summaries (`files`, `story`, `history`, `scope`, `summary`). `claude.model` is the model of the other stages. `qa.model` overrides the model of the questions.
- `backend`: the backend of all stages except `codex`. Set `"backend": "codex"` to use only Codex.
- `max_worktrees`: the number of PR checkouts to keep (default 3). Each one is a full checkout of the PR head.

## Claude login

The server runs `claude -p` with no settings, hooks, plugins or MCP servers of the user, and with read-only tools. The child process needs a login that works without a terminal. If a stage fails with "OAuth session expired", run `claude setup-token` and start the server with `CLAUDE_CODE_OAUTH_TOKEN` set, or run `claude` and `/login` again.

## Tests

```bash
npm test
```

The tests make synthetic repositories with a known history. Stub executables replace `claude`, `codex` and `gh`, so the tests have no AI cost. They check the line provenance through merges of the base branch, the cache, the Codex failure modes (quota, timeout, bad output), the quote checks, the review rounds, the blast radius and the export.

## License

Apache License 2.0, see `LICENSE`. The vendored code in `vendor/` has its own licenses (Apache-2.0, MIT, ISC, BSD), see `vendor/THIRD_PARTY_LICENSES.txt`.
