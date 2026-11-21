The reviewer selected code in the PR and asks a question about it.

Selected code:
{{selection}}

Context:
{{context}}

Question: {{question}}

Rules for the answer:
- Answer in plain markdown. Be short and concrete.
- Refer to code as `path:line` and to commits by the short SHA.
- When you quote a source, write <q ref="SOURCE">exact text</q>. SOURCE is a commit SHA, a review comment URL, "pr", an issue URL or `path:line`. The tool checks each quote.
- If the question is about motivation, start the answer with one line: "Motivation: stated", "Motivation: inferred" or "Motivation: unknown". "stated" needs a quote from the author.
