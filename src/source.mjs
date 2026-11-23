// what the reviewer typed -> the key and the source of a review
import { resolve } from 'node:path';

const NAME = '[\\w.-]+';
const FORMS = [
  new RegExp(`^https://github\\.com/(${NAME})/(${NAME})/pull/(\\d+)(?:[/?#].*)?$`),
  new RegExp(`^(${NAME})/(${NAME})(?:#|/pull/)(\\d+)$`),
];

export class SourceError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

// body: {url} or {dir, base, head}; defaultRepo: "owner/repo" for a bare PR number
export function parseSource(body, defaultRepo = null) {
  if (body.dir !== undefined) {
    for (const k of ['dir', 'base', 'head']) if (typeof body[k] !== 'string' || !body[k].trim()) throw new SourceError(`a local branch needs ${k}`);
    const dir = resolve(body.dir.trim());
    return { key: `local:${dir}:${body.base.trim()}..${body.head.trim()}`, source: { dir, base: body.base.trim(), head: body.head.trim() } };
  }
  const text = String(body.url ?? '').trim();
  for (const re of FORMS) {
    const m = re.exec(text);
    if (m) return { key: `${m[1]}/${m[2]}#${m[3]}`, source: { owner: m[1], repo: m[2], number: +m[3] } };
  }
  const n = /^#?(\d+)$/.exec(text);
  if (n) {
    if (!defaultRepo) throw new SourceError('a bare PR number needs "default_repo" in ~/.prreview/config.json');
    const [owner, repo] = defaultRepo.split('/');
    return { key: `${owner}/${repo}#${n[1]}`, source: { owner, repo, number: +n[1] } };
  }
  throw new SourceError('expected a GitHub PR URL, owner/repo#123, a PR number, or {dir, base, head}');
}

// the repository paths that a short path from an AI answer can mean: an exact match, else a suffix match
export function matchPaths(tree, query) {
  const q = query.trim().replace(/^(\.\/)+/, '').replace(/^\/+/, '');
  if (!q) return [];
  if (tree.includes(q)) return [q];
  return tree.filter((p) => p.endsWith(`/${q}`));
}

// a score for a path and a lower-case query: a basename match is best, then a path match, then the letters in order
// `good` is a match that may lift a changed or related file above the others
function fuzzyScore(path, q) {
  const lower = path.toLowerCase();
  const base = lower.lastIndexOf('/') + 1;
  const inBase = lower.indexOf(q, base);
  // the whole file name comes before any lifted file: the reviewer typed exactly this file
  if (inBase === base && q.length === lower.length - base) return { score: 3000, good: true, exact: true };
  if (inBase >= 0) return { score: 2000 + (inBase === base ? 500 : 0) - (lower.length - base), good: true };
  const inPath = lower.indexOf(q);
  if (inPath >= 0) return { score: 1000 - lower.length / 10, good: true };
  let score = 0, from = 0, last = -2;
  for (const ch of q) {
    const j = lower.indexOf(ch, from);
    if (j < 0) return null;
    // a word starts after a separator, or at an upper-case letter in camelCase
    const wordStart = j === 0 || '/_.- '.includes(lower[j - 1]) || (path[j] !== lower[j] && path[j - 1] === lower[j - 1]);
    score += (j === last + 1 ? 5 : 0) + (j >= base ? 3 : 0) + (wordStart ? 4 : 0);
    last = j;
    from = j + 1;
  }
  // letters that are mostly together or at word starts; letters scattered by chance are not good
  return { score: score - lower.length / 50, good: score / q.length >= 5 };
}

// the best `limit` paths for a query, like the quick open of an editor
// tierOf(path): 2 for a changed file, 1 for a related file, 0 else; a good match of a higher tier comes first
export function fuzzyFind(paths, query, limit = 50, tierOf = () => 0) {
  const q = query.toLowerCase().replace(/\s+/g, '');
  if (!q) return [];
  const scored = [];
  for (const p of paths) {
    const m = fuzzyScore(p, q);
    // exact names first, and among them the changed and related ones
    if (m) scored.push([m.exact ? 3 + tierOf(p) / 10 : m.good ? tierOf(p) : 0, m.score, p]);
  }
  return scored.sort((a, b) => b[0] - a[0] || b[1] - a[1] || a[2].length - b[2].length).slice(0, limit).map(([, , p]) => p);
}
