Task: describe each changed file of the PR.

Files (path, status, added and deleted lines, hunk IDs):
{{files}}

For each file in the list, give:
- summary: one or two sentences. Say what changes in the file and what role the file has in the PR.
- kind: one of logic, api, test, docs, config, refactor, rename_or_move, formatting, generated.

Read the hunks in {{bundle}}/hunks.json or {{bundle}}/final.diff. Read other code only when the diff does not show the role of the file.
Return one item for each file in the list. Copy the path exactly.
