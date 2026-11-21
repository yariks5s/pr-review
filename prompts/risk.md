Task: give each hunk a risk score from 0 to 100, with reasons.

Hunks (ID, path, added and deleted lines, signals that the tool found):
{{hunks}}

These things raise the risk:
- concurrency primitives, locks and atomics
- error handling paths and resource cleanup
- public settings, SQL functions and config keys
- on-disk and network formats, and backward compatibility
- deleted or weaker tests
- changed code that no test reaches
- large changes with an unknown motivation

These things have a low risk: docs, comments, new checks in tests, and mechanical changes.

Read the hunks in {{bundle}}/hunks.json. Read the code around a hunk when you need it.
Return one item for each hunk ID in the list. reasons: one to three short phrases.
