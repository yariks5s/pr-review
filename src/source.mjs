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
