Task: group the hunks of the PR into change units, and write an intent card for each unit.

A change unit is a set of hunks that serve one purpose. Examples: "add the setting", "use the setting in the reader", "test for the setting".

The inputs are in {{bundle}}: hunks.json (the hunk IDs), commits.json, provenance.json (the commit of each line), pr.json and threads.json.
There are {{hunk_count}} hunks. Put each hunk in exactly one unit.

For each unit:
- unit_id: "U1", "U2" and so on.
- title: a short imperative phrase.
- what: one or two sentences.
- why: one or two sentences, or null.
- why_source: "stated" only if a quote from the author says why. The author writes the commit messages, the PR description, the issue and the replies in review threads. "inferred" if you deduced it from the code. "unknown" if there is no evidence.
- evidence: the quotes that support "why". type is commit, review_thread, pr_body, issue or code. ref is the commit SHA, the comment URL, "pr", the issue URL, or "path:line". quote is an exact substring of the source. The best source is the message of the commit that made the lines (see provenance.json).
- kind: one of logic, api, test, docs, config, refactor, rename_or_move, formatting, generated.
- hunks: the hunk IDs.
- questions_for_author: the questions that a reviewer must ask about this unit. Use an empty list if there are none.
