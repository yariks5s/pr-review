// search in the files of the PR head, and the definitions, implementations and references of a name, with git grep
import { availableParallelism } from 'node:os';
import { Cancelled, gitIn, run } from './git.mjs';

const LIMIT = 5000;
const NAME = /^[A-Za-z_]\w*$/;
// git grep on a commit uses about two cores, so several of them share the tree
const PROCESSES = Math.max(1, Math.min(16, availableParallelism() >> 1));
// what it costs to open a file, in bytes of its content
const PER_FILE = 16384;

// pathspecs that divide the files into n groups of about the same weight
function divide(files, n) {
  // parts four times lighter than a group pack evenly
  const light = files.reduce((sum, f) => sum + f.weight, 0) / (n * 4);
  const parts = [];
  // a start of the paths gets one more character until its files are light
  const walk = (list, start) => {
    const weight = list.reduce((sum, f) => sum + f.weight, 0);
    if (list.length === 1) return parts.push({ spec: `:(literal)${list[0].path}`, weight });
    // git also matches a pathspec by its literal text, so no escaped starts
    if (weight <= light && !/^:|[*?[\\]/.test(start)) return parts.push({ spec: `${start}*`, weight });
    const longer = (path) => path.slice(0, start.length + (path.codePointAt(start.length) > 0xffff ? 2 : 1));
    for (const [next, sub] of Map.groupBy(list, (f) => longer(f.path))) walk(sub, next);
  };
  walk(files, '');
  const groups = Array.from({ length: n }, () => ({ weight: 0, specs: [] }));
  for (const part of parts.sort((a, b) => b.weight - a.weight)) {
    const group = groups.reduce((min, g) => (g.weight < min.weight ? g : min));
    group.weight += part.weight;
    group.specs.push(part.spec);
  }
  return groups.filter((g) => g.specs.length).map((g) => g.specs);
}

// what every system allows for the arguments and the environment of a process together
const ARGS = 128 * 1024;
// one process with no pathspec
const WHOLE = [[]];

// the pathspecs of each grep process for the tree of a commit
async function groupsOf(repoDir, rev) {
  if (PROCESSES === 1) return WHOLE;
  const out = await gitIn(repoDir)('ls-tree', '-r', '-l', '-z', rev);
  // a name that is not utf-8 cannot be a pathspec
  if (out.includes('\ufffd')) return WHOLE;
  const groups = divide(out.split('\0').map((l) => /^\d+ blob \w+ +(\d+)\t(.*)$/s.exec(l)).filter(Boolean).map((m) => ({ path: m[2], weight: +m[1] + PER_FILE })), PROCESSES);
  // the pathspecs of a process get half of the room that the environment leaves
  const room = (ARGS - Buffer.byteLength(Object.entries(process.env).flat().join('\0'))) / 2;
  return groups.some((specs) => Buffer.byteLength(specs.join('\0')) > room) ? WHOLE : groups;
}

const plans = new Map(); // repository and head -> the pathspecs of each grep process
// ponytail: no eviction, a few hundred pathspecs per analyzed head
function plan(repoDir, rev) {
  const key = `${repoDir}\0${rev}`;
  if (!plans.has(key)) plans.set(key, groupsOf(repoDir, rev).catch((err) => { plans.delete(key); throw err; }));
  return plans.get(key);
}

// the review page asks for the plan early, so the first search does not wait for it
export const warm = (review) => void plan(review.repo_dir, review.head).catch(() => {});

// [{path, line, text}] of the lines at `rev` that match q, or one of a list; opts: {regex, matchCase, word}; stops after `limit` lines
// one git process for each list of pathspecs in groups
async function grep(repoDir, rev, q, opts, { groups = WHOLE, limit = LIMIT, signal, keep } = {}) {
  const args = ['-c', 'grep.threads=2', 'grep', '-n', '-z', '-I', opts.regex ? '-E' : '-F', ...(opts.matchCase ? [] : ['-i']), ...(opts.word ? ['-w'] : []), ...[q].flat().flatMap((x) => ['-e', x]), rev, '--'];
  const out = [];
  const stop = new AbortController();
  const stopped = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  let full = false;
  await Promise.all(groups.map(async (paths) => {
    try {
      const res = await run('git', [...args, ...paths], {
        cwd: repoDir, allowFail: true, signal: stopped,
        onLine: (l) => {
          if (out.length >= limit) { full = true; return stop.abort(); }
          const [file, line, ...rest] = l.split('\0');
          const text = rest.join('\0').slice(0, 400);
          if (!keep || keep(text)) out.push({ path: file.slice(rev.length + 1), line: +line, text });
        },
      });
      // 1: no match; more: a bad pattern
      if (res.code > 1) throw Object.assign(new Error(res.stderr.trim() || `git grep exited with code ${res.code}`), { status: 400 });
    } catch (err) {
      if (!(err instanceof Cancelled && full)) throw err;
    }
  }));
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
    plan(review.repo_dir, review.head).then((groups) => grep(review.repo_dir, review.head, q, opts, { groups, signal })),
    near.length ? grep(review.repo_dir, review.head, q, opts, { groups: [near.map((p) => `:(literal)${p}`)], limit: Infinity, signal }) : { hits: [] },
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

// the lines of the tree of a commit that define each name: Map name -> [{path, line, text}]
export async function definitions(repoDir, rev, names) {
  const known = names.filter((n) => NAME.test(n)).map((name) => [name, definesRe(name)]);
  if (!known.length) return new Map();
  // a common name is in very many lines, so the search keeps only the lines that define a name
  const keep = (text) => known.some(([name, defines]) => text.includes(name) && defines.some((re) => re.test(text)));
  const { hits } = await grep(repoDir, rev, known.map(([name]) => name), { word: true, matchCase: true }, { groups: await plan(repoDir, rev), limit: 50000, keep });
  return new Map(known.map(([name, defines]) => [name, hits.filter((h) => defines.some((re) => re.test(h.text)))]));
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
