// strict JSON schemas: each object lists all its properties in `required`, as `codex --output-schema` needs
const str = { type: 'string' };
const nstr = { type: ['string', 'null'] };
const int = { type: 'integer' };
const bool = { type: 'boolean' };
const en = (...values) => ({ type: 'string', enum: values });
const arr = (items) => ({ type: 'array', items });
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

export const KINDS = ['logic', 'api', 'test', 'docs', 'config', 'refactor', 'rename_or_move', 'formatting', 'generated'];
const evidence = arr(obj({ type: en('commit', 'review_thread', 'pr_body', 'issue', 'code'), ref: str, quote: str }));
const ref = obj({ type: en('commit', 'review_thread', 'review', 'ci_run', 'pr_body'), ref: str });

export const SCHEMAS = {
  files: obj({ files: arr(obj({ path: str, summary: str, kind: en(...KINDS) })) }),
  units: obj({
    units: arr(obj({
      unit_id: str, title: str, what: str, why: nstr, why_source: en('stated', 'inferred', 'unknown'),
      evidence, kind: en(...KINDS), hunks: arr(str), questions_for_author: arr(str),
    })),
  }),
  story: obj({ steps: arr(obj({ title: str, explanation: str, units: arr(str) })) }),
  history: obj({ story: arr(obj({ kind: en('approach', 'review_round', 'dropped', 'ci_fix', 'other'), text: str, refs: arr(ref) })) }),
  risk: obj({ hunks: arr(obj({ hunk_id: str, score: int, reasons: arr(str) })) }),
  scope: obj({
    not_mentioned: arr(obj({ unit_id: str, reason: str })),
    unrelated: arr(obj({ unit_id: str, reason: str })),
  }),
  checklist: obj({ items: arr(obj({ item: str, verdict: en('pass', 'fail', 'not_applicable'), explanation: str, evidence })) }),
  codex: obj({
    findings: arr(obj({
      id: str, title: str, summary: str,
      severity: en('critical', 'major', 'minor'), confidence: en('high', 'medium', 'low'), trigger: str,
      walkthrough: arr(obj({ file: str, lines: arr(int), commit: nstr, explanation: str })),
      fix: obj({ explanation: str, patch: str, test: nstr }),
    })),
    related_code: arr(obj({
      file: str, lines: arr(int), symbol: nstr,
      relation: en('caller', 'callee', 'same_pattern', 'shared_state', 'test', 'config'), why_relevant: str,
    })),
  }),
  verify: obj({ verdict: en('refuted', 'verified', 'plausible'), reasons: str }),
  summary: obj({
    goal: str,
    top_risks: arr(obj({ text: str, hunks: arr(str) })),
    questions_for_author: arr(str),
  }),
};

// returns null or the first error
export function validate(schema, value, path = '$') {
  const types = [schema.type].flat();
  const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
  const actual = typeOf(value);
  if (!types.includes(actual) && !(actual === 'integer' && types.includes('number'))) return `${path}: expected ${types.join(' or ')}, got ${actual}`;
  if (schema.enum && !schema.enum.includes(value)) return `${path}: ${JSON.stringify(value)} is not one of ${schema.enum.join(', ')}`;
  if (actual === 'array' && schema.items) {
    for (let i = 0; i < value.length; i++) {
      const err = validate(schema.items, value[i], `${path}[${i}]`);
      if (err) return err;
    }
  }
  if (actual === 'object' && schema.properties) {
    for (const key of schema.required ?? []) if (!(key in value)) return `${path}: missing ${key}`;
    for (const [key, v] of Object.entries(value)) {
      if (!schema.properties[key]) {
        if (schema.additionalProperties === false) return `${path}: unexpected ${key}`;
        continue;
      }
      const err = validate(schema.properties[key], v, `${path}.${key}`);
      if (err) return err;
    }
  }
  return null;
}
