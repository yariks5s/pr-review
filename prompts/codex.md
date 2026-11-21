Task: do a detailed first review of the PR. Find bugs and the related code that the reviewer must read.

The PR data is in {{bundle}}. Read {{bundle}}/README.md first. The current directory is a checkout of the PR head.
{{rules}}
Focus areas:
{{focus}}

Review the final diff ({{bundle}}/final.diff). Read the code around each change, its callers and its callees. Follow each new value to the places that use it.
Report only real problems that you can show in the code. Do not report style issues.

For each finding:
- id: "F1", "F2" and so on.
- title: one line.
- summary: two to four sentences. Say what is wrong, when it happens and what the impact is.
- severity: critical, major or minor. confidence: high, medium or low.
- trigger: the smallest input or scenario that shows the bug, for example an SQL query.
- walkthrough: all code locations that together cause the bug, in the order of execution. Locations outside the diff are expected. lines is [start, end] at the PR head. commit is null.
- fix: explanation (two to four sentences), patch (a unified diff against the PR head that applies with `git apply`, with a/ and b/ path prefixes), and test (a test that fails before the fix and passes after it, or null).

related_code: code outside the diff that the reviewer must read to understand the change or its effects. lines is [start, end] at the PR head. relation is caller, callee, same_pattern, shared_state, test or config.

If you find no bugs, return an empty findings list.
