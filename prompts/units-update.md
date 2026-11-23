Task: place the new hunks of the PR in its change units, after a new push of the author.

The PR already has change units. The author pushed again. Some hunks are new, or they changed. The other hunks stay in their units.

The inputs are in {{bundle}}: hunks.json (all hunk IDs), commits.json, provenance.json (the commit of each line), pr.json and threads.json.

The current units:
{{units}}

New hunks ({{hunk_count}}):
{{hunks}}

Put each new hunk in exactly one unit. Return only the units that get new hunks:
- To add new hunks to a current unit, use its unit_id. Its hunks are only the new hunks. Write its card again for all of its hunks: the old ones and the new ones.
- Make a new unit for new hunks with a different purpose. Its unit_id is "N1", "N2" and so on.

For each unit:
- title: a short imperative phrase.
- what: one or two sentences.
- why: one or two sentences, or null.
- why_source: "stated" only if a quote from the author says why. The author writes the commit messages, the PR description, the issue and the replies in review threads. "inferred" if you deduced it from the code. "unknown" if there is no evidence.
- evidence: the quotes that support "why". type is commit, review_thread, pr_body, issue or code. ref is the commit SHA, the comment URL, "pr", the issue URL, or "path:line". quote is an exact substring of the source. The best source is the message of the commit that made the lines (see provenance.json).
- kind: one of logic, api, test, docs, config, refactor, rename_or_move, formatting, generated.
- hunks: the new hunk IDs of the unit.
- questions_for_author: the questions that a reviewer must ask about this unit. Use an empty list if there are none.
