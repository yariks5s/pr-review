Task: write a story that explains the PR in reading order.

The change units are in {{bundle}}/stage-units.json.

Write 5 to 15 steps. A small PR can have fewer steps. Each step has a title, an explanation of two to four sentences, and the IDs of its units.
Use this order: the core logic change first. Then the API or interface changes and their callers. Then the tests. Then the docs and the changelog.
Put all mechanical units (kind rename_or_move, formatting or generated) in one last step with the title "Mechanical changes".
Put each unit in exactly one step. In the explanation, refer to code as `path:line`.
