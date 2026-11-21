Task: tell how the author built the PR.

The inputs are in {{bundle}}: commits.json (with dates), reviews.json, threads.json, timeline.json (force pushes and comments), churn.json (code that the author added and then deleted) and ci.json (failed checks).

Write a short story of the development, in time order:
- The first approach of the author. kind: "approach".
- What the reviewers asked for, and what the author changed after each review round. kind: "review_round".
- The approaches that the author tried and then deleted (see churn.json), with the reason from the commit message. kind: "dropped".
- The CI failures and the commits that fixed them. kind: "ci_fix".
- Other important events. kind: "other".

Each item cites its sources in refs. Use type commit (ref is the SHA), review_thread (ref is the comment URL), review (ref is the review URL), ci_run (ref is the check URL) or pr_body (ref is "pr"). Use only sources that are in the bundle.
Write 3 to 12 items. For a PR with one commit and no reviews, one item is enough.
