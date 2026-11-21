// stage 8: the users of each changed symbol, found with `git grep` at the PR head
import { pool } from './git.mjs';

const KEYWORDS = new Set('if for while switch return sizeof catch case else do new delete throw static_cast dynamic_cast reinterpret_cast const_cast decltype typeid alignof noexcept defined assert std main operator template typename auto void int bool char size_t'.split(' '));
const TEST = /(^|\/)(tests?|testing|__tests__|gtest[^/]*)\/|(^|\/)(test_[^/]*|[^/]*_test\.[^/]+|[^/]*\.test\.[^/]+|gtest_[^/]*)$/i;

const DEFINITION = [
  /^\s*(?:template\s*<[^>]*>\s*)?(?:class|struct|enum(?:\s+class)?|union)\s+(?:\[\[[^\]]*\]\]\s*)?([A-Za-z_]\w*)/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/,
  /^\s*(?:export\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/,
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/,
  // C-like function definition: a type, a name, and arguments, with no `;` at the end
  /^\s*(?:[\w:<>,*&~\s]+?[\s*&])([A-Za-z_][\w]*(?:::~?[A-Za-z_]\w*)*)\s*\([^;]*$/,
];

export const isTest = (path) => TEST.test(path);

const lastName = (qualified) => qualified.split('::').pop().replace(/^~/, '');

export function functionName(header) {
  const m = /([A-Za-z_][\w:~]*)\s*\(/.exec(header) ?? /(?:class|struct|def|function|func)\s+([A-Za-z_]\w*)/.exec(header);
  return m ? lastName(m[1]) : null;
}

// changed symbols: the functions that enclose the hunks, and the names that the added lines define
export function changedSymbols(files) {
  const out = new Map();
  const add = (name, file, line, how, text = null) => {
    if (!name || name.length < 4 || KEYWORDS.has(name) || /^[A-Z0-9_]+$/.test(name)) return;
    if (!out.has(name)) out.set(name, { name, defined_in: [] });
    if (!out.get(name).defined_in.some((d) => d.file === file && d.line === line)) out.get(name).defined_in.push({ file, line, how, text });
  };
  for (const f of files) {
    if (f.binary) continue;
    for (const h of f.hunks) {
      add(functionName(h.header), f.path, h.newStart, 'encloses a hunk', h.header.trim());
      let newNo = h.newStart;
      for (const line of h.lines) {
        if (line[0] === '+') {
          for (const re of DEFINITION) {
            const m = re.exec(line.slice(1));
            if (m) { add(lastName(m[1]), f.path, newNo, 'defined in an added line'); break; }
          }
        }
        if (line[0] !== '-') newNo++;
      }
    }
  }
  return [...out.values()];
}

// git grep -n -p output: "<rev>:<path>:<line>:<text>" for a match, "<rev>:<path>=<line>=<text>" for the enclosing function
function parseGrep(out, rev) {
  const hits = [];
  const fn = new Map();
  for (const line of out.split('\n')) {
    if (!line.startsWith(`${rev}:`)) continue;
    const m = /^(.+?)([:=])(\d+)\2(.*)$/.exec(line.slice(rev.length + 1));
    if (!m) continue;
    const [, file, sep, no, text] = m;
    if (sep === '=') fn.set(file, { line: +no, text: text.trim() });
    else hits.push({ file, line: +no, text: text.trim().slice(0, 200), function: fn.get(file)?.text ?? null });
  }
  return hits;
}

// the lines that use `name` at `head`, with their enclosing function; none if the name has more than maxHits matches
export async function findUsers(git, head, name, maxHits = 300) {
  // one pass over the objects; a count first would read them twice
  const hits = parseGrep(await git('grep', '-n', '-p', '-w', '-I', '-F', '-e', name, head, '--').catch(() => ''), head);
  return hits.length > maxHits ? { total: hits.length, hits: [] } : { total: hits.length, hits };
}

export async function blastRadius(git, head, files, { maxSymbols = 30, maxHits = 300 } = {}) {
  const changed = new Map();
  for (const f of files) for (const h of f.hunks) for (const l of h.added) changed.set(`${f.path}:${l}`, true);
  const inHunk = (file, line) => files.some((f) => f.path === file && f.hunks.some((h) => line >= h.newStart && line < h.newStart + h.newLines));
  const grep = (name) => findUsers(git, head, name, maxHits);

  const symbols = changedSymbols(files).slice(0, maxSymbols);
  const result = await pool(symbols, 4, async (s) => {
    const { total, hits } = await grep(s.name);
    const users = hits
      .filter((h) => !s.defined_in.some((d) => d.file === h.file && (d.line === h.line || d.text === h.text)))
      .map((h) => ({ ...h, changed: changed.has(`${h.file}:${h.line}`) || inHunk(h.file, h.line), test: isTest(h.file) }));
    // second level: the users of the functions that use the symbol
    const headers = new Map(); // function name -> the texts of its definition lines
    for (const u of users) {
      const name = !u.test && u.function && functionName(u.function);
      if (name && name !== s.name && name.length >= 4 && !KEYWORDS.has(name)) headers.set(name, new Set([...(headers.get(name) ?? []), u.function]));
    }
    const second = await pool([...headers.keys()].slice(0, 10), 2, async (name) => {
      const sub = await grep(name);
      const calls = sub.hits.filter((h) => !headers.get(name).has(h.text));
      return { function: name, total: sub.total, users: calls.slice(0, 20).map((h) => ({ ...h, test: isTest(h.file) })) };
    });
    return { ...s, total, too_common: total > maxHits, users, second: second.filter((x) => x.users.length) };
  });
  const tests = new Map();
  for (const s of result) for (const u of [...s.users, ...s.second.flatMap((x) => x.users)]) if (u.test) tests.set(`${u.file}:${u.line}`, { file: u.file, line: u.line, symbol: s.name });
  return { symbols: result, tests: [...tests.values()] };
}
