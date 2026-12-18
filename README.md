# prreview

AI help for the review of GitHub pull requests, on your own machine.

Paste a PR link. prreview analyzes the PR with Claude and Codex. Then it shows the PR as a story that you read step by step. For each change you see what it does and why the author made it. You also see the risks and the bugs that Codex found. You ask questions and write draft comments next to the code.

![A step of the walkthrough: all files of the step in one view, with the intent of each change in the diff](docs/screenshots/walkthrough.webp)

## Quick start

You need:

- Node.js 24 or later. There are no npm dependencies.
- `git`, and the `gh` CLI with a login (`gh auth login`).
- The Claude Code CLI (`claude`) with a login that works with no terminal (`claude setup-token`, see [Claude login](docs/reference.md#claude-login)).
- The Codex CLI (`codex`) for the bug review.

```bash
git clone https://github.com/yariks5s/pr-review.git && cd pr-review
./prreview.mjs serve     # http://127.0.0.1:8791
```

Open `http://127.0.0.1:8791` and paste a PR: a URL, `owner/repo#123`, or a number in the default repository. The full analysis of a large PR takes 10 to 15 minutes. The browser shows a notification when it is ready.

Two tips:

- For a large repository, tell prreview where your local clone is, so that the first fetch is fast. Write `~/.prreview/config.json`:

  ```json
  { "references": { "ClickHouse/ClickHouse": "/path/to/your/ClickHouse" } }
  ```

- The server listens on `127.0.0.1` only. From another machine, forward the port: `ssh -L 8791:127.0.0.1:8791 <host>`.

## What prreview shows

- **Overview**: the summary of the PR, its top risks, the bugs, and the questions for the author.
- **Story**: the PR in reading order, step by step. Each change shows what it does and why. It also shows if the author stated the reason, or if the AI inferred it from the code.
- **Bugs**: the bugs that Codex found. Each bug has the verdict of an independent check, a walk through the code, and a fix that you can make into a comment.
- **Files**: the diff of each file. Select lines to ask a question or to write a draft comment. The answer shows next to the code.
- **Find and search**: find in a file, search in all files, and go to the definition, the implementations or the references of a name. These use a text search, not a compiler.
- **History, Since my review, Blast radius**: how the author built the PR, what changed since your last review, and what uses the changed code.
- **Export**: your draft comments become a pending GitHub review. prreview never submits a review.

![The walkthrough of a bug: the steps, the explanation of the current step, and the code](docs/screenshots/bug.webp)

![A file with a question and its answer next to the code, and the side panel of the hunk](docs/screenshots/files.webp)

prreview does not trust the AI blindly. It checks each quote against its source, the lines of each bug, and each fix with `git apply --check`.

After a new push to the PR, a bar offers "Update the analysis". Your "viewed" marks, drafts and questions stay on the code that did not change.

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

## More

- [Reference](docs/reference.md): each page in detail, the stages of the analysis, the configuration, the terminal commands, share and export.
- [DESIGN.md](DESIGN.md): the design decisions.
- Tests: `npm test`. About 80 tests with stub agents, no AI cost.
- License: Apache License 2.0, see [LICENSE](LICENSE). The vendored code in `vendor/` has its own licenses, see [vendor/THIRD_PARTY_LICENSES.txt](vendor/THIRD_PARTY_LICENSES.txt).
