# prreview

A local web app for the review of GitHub pull requests. It analyzes a pull request before the review starts.

Phase 1 of `DESIGN.md` works now: the final diff, and the commit that added or deleted each line. Later phases add the AI stages.

## Requirements

- Node.js 24 or later. There are no npm dependencies.
- `git` and an authenticated `gh` CLI.

## Start

```bash
./prreview.mjs init https://github.com/owner/repo/pull/123
```

The command starts the server in the background if it is not active. It prints the URL of the review and the progress of the analysis. Open the URL in a browser.

Other commands:

```bash
./prreview.mjs update <PR URL>                              # analyze again after a new push
./prreview.mjs init --repo <dir> --base <ref> --head <ref>  # analyze a local branch, no GitHub data
./prreview.mjs serve                                        # run the server in the foreground
```

You can also paste a PR URL into the start page: `http://127.0.0.1:8791`.

## Data

All data is in `~/.prreview` (set `PRREVIEW_HOME` to change it):

- `db.sqlite`: the reviews.
- `repos/`: one bare clone for each repository. The app never changes your checkouts.
- `server.log`: the log of the background server.
- `config.json`: optional settings.

A full clone of a large repository is slow. To borrow the objects of a local checkout, add it to `config.json`:

```json
{ "references": { "ClickHouse/ClickHouse": "/home/ubuntu/ClickHouse" } }
```

If the local checkout is shallow, the clone uses the same history boundary. The analysis fails if the pull request started before that boundary.

The port is 8791 (set `PRREVIEW_PORT` to change it). The server listens on `127.0.0.1` only. To use it from a different machine, forward the port: `ssh -L 8791:127.0.0.1:8791 <host>`.

## Tests

```bash
npm test
```

The tests make a synthetic repository with a known history and compare the commit of each line with the known answer.
