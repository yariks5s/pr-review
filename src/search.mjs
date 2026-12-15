// search in the files of the PR head, and the definitions, implementations and references of a name, with git grep
import { Cancelled, run } from './git.mjs';

const LIMIT = 5000;
const NAME = /^[A-Za-z_]\w*$/;

// [{path, line, text}] of the lines at `rev` that match; opts: {regex, matchCase, word}; stops after `limit` lines
async function grep(repoDir, rev, q, opts, { paths = [], limit = LIMIT, signal } = {}) {
  const args = ['grep', '-n', '-z', '-I', opts.regex ? '-E' : '-F', ...(opts.matchCase ? [] : ['-i']), ...(opts.word ? ['-w'] : []), '-e', q, rev, '--', ...paths];
  const out = [];
  const stop = new AbortController();
  signal?.addEventListener('abort', () => stop.abort(), { once: true });
  let full = false;
  try {
    const res = await run('git', args, {
      cwd: repoDir, allowFail: true, signal: stop.signal,
      onLine: (l) => {
        if (out.length >= limit) { full = true; return stop.abort(); }
        const [file, line, ...text] = l.split('\0');
        out.push({ path: file.slice(rev.length + 1), line: +line, text: text.join('\0').slice(0, 400) });
      },
    });
    // 1: no match; more: a bad pattern
    if (res.code > 1) throw Object.assign(new Error(res.stderr.trim() || `git grep exited with code ${res.code}`), { status: 400 });
  } catch (err) {
    if (!(err instanceof Cancelled && full)) throw err;
  }
  return { hits: out, truncated: full };
}

// the hits grouped by file: the changed files first, then the related ones, then the others by path
function group(hits, changed, related) {
  const byFile = new Map();
  for (const x of hits) {
    if (!byFile.has(x.path)) byFile.set(x.path, []);
    if (!byFile.get(x.path).some((m) => m.line === x.line)) byFile.get(x.path).push({ line: x.line, text: x.text });
  }
  const tier = (p) => (changed.has(p) ? 0 : related.has(p) ? 1 : 2);
  return [...byFile].sort(([a], [b]) => tier(a) - tier(b) || a.localeCompare(b))
    .map(([path, matches]) => ({ path, changed: changed.has(path), related: related.has(path), matches: matches.sort((a, b) => a.line - b.line) }));
}

// the whole tree, and the changed and related files again with no limit, so that a large result does not cut them off
async function searchAll(review, q, opts, changed, related, signal) {
  const near = [...changed, ...related];
  const [all, mine] = await Promise.all([
    grep(review.repo_dir, review.head, q, opts, { signal }),
    near.length ? grep(review.repo_dir, review.head, q, opts, { paths: near.map((p) => `:(literal)${p}`), limit: Infinity, signal }) : { hits: [] },
  ]);
  const hits = [...mine.hits, ...all.hits];
  const files = group(hits, changed, related);
  return { files, total: files.reduce((n, f) => n + f.matches.length, 0), truncated: all.truncated };
}

export async function searchText(review, query, changed, related, signal) {
  const q = String(query.get('q') ?? '');
  if (!q) throw Object.assign(new Error('expected a query'), { status: 400 });
  const opts = { regex: query.get('regex') === '1', matchCase: query.get('case') === '1', word: query.get('word') === '1' };
  return searchAll(review, q, opts, changed, related, signal);
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// a line that defines `name`: a type, a macro, an alias, a concept, or a function with a body
function definesRe(name) {
  const n = esc(name);
  return [
    new RegExp(`^\\s*(?:template\\s*<.*>\\s*)?(?:class|struct|union|enum(?:\\s+class)?|concept)\\s+(?:\\[\\[[^\\]]*\\]\\]\\s*)?(?:\\w+\\s+)?${n}\\b(?!\\s*;)`),
    new RegExp(`^\\s*#\\s*define\\s+${n}\\b`),
    new RegExp(`^\\s*(?:using|namespace)\\s+${n}\\b\\s*[={]`),
    new RegExp(`^\\s*(?:async\\s+)?(?:def|function|func)\\s+${n}\\b`),
    // a function: a type, maybe a qualifier, the name and its arguments, with no ";" at the end
    new RegExp(`^\\s*(?!(?:return|if|while|for|switch|else|case|throw|co_return|delete|new|using)\\b)(?:[\\w:<>,*&~\\[\\]]+\\s+)+[*&]*(?:\\w+::)*~?${n}\\s*\\([^;]*$`),
  ];
}

// a line that implements `name`: a class derived from it, an override of it, or a definition of a method of a class
function implementsRe(name) {
  const n = esc(name);
  return [
    new RegExp(`^\\s*(?:template\\s*<.*>\\s*)?(?:class|struct)\\s+\\w+(?:\\s+final)?\\s*:[^;{]*\\b${n}\\b`),
    new RegExp(`\\b${n}\\s*\\(.*\\)[^;{]*\\b(?:override|final)\\b`),
    new RegExp(`^\\s*(?:[\\w:<>,*&~\\[\\]]+\\s+)*[*&]*\\w+::${n}\\s*\\([^;]*$`),
  ];
}

export async function searchSymbol(review, query, changed, related, signal) {
  const name = String(query.get('name') ?? '');
  const kind = query.get('kind');
  if (!NAME.test(name)) throw Object.assign(new Error('expected a name of letters, digits and _'), { status: 400 });
  if (!['definitions', 'implementations', 'references'].includes(kind)) throw Object.assign(new Error('expected kind: definitions, implementations or references'), { status: 400 });
  const res = await searchAll(review, name, { word: true, matchCase: true }, changed, related, signal);
  if (kind === 'references') return { name, kind, ...res };
  const res2 = kind === 'definitions' ? definesRe(name) : implementsRe(name);
  const files = res.files.map((f) => ({ ...f, matches: f.matches.filter((m) => res2.some((re) => re.test(m.text))) })).filter((f) => f.matches.length);
  return { name, kind, files, total: files.reduce((n, f) => n + f.matches.length, 0), truncated: res.truncated };
}
