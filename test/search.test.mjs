import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeFixture } from './fixture.mjs';
import { startTestServer } from './helpers.mjs';

// a small C++ repository: an interface, one implementation, one user; the PR changes Circle.cpp and use.cpp
function codeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-code-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fx', GIT_AUTHOR_EMAIL: 'fx@example.com', GIT_COMMITTER_NAME: 'Fx', GIT_COMMITTER_EMAIL: 'fx@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'ignore' });
  const write = (name, text) => writeFileSync(join(dir, name), text);
  git('init', '-q', '-b', 'master');
  write('Base.h', 'class IShape\n{\npublic:\n    virtual double area() const = 0;\n};\n');
  write('Circle.h', '#include "Base.h"\nclass Circle : public IShape\n{\npublic:\n    double area() const override;\n};\n');
  write('Circle.cpp', '#include "Circle.h"\ndouble Circle::area() const\n{\n    return 3 * r * r;\n}\n');
  write('use.cpp', 'double total(const IShape & s)\n{\n    return s.area();\n}\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  write('Circle.cpp', '#include "Circle.h"\ndouble Circle::area() const\n{\n    return 3.14 * r * r;\n}\n');
  write('use.cpp', 'double total(const IShape & s)\n{\n    return 2 * s.area();\n}\n');
  git('commit', '-q', '-am', 'pr: precise area');
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// a repository with these files ([name, text]), and a pr branch that changes only marker.txt
function treeRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-tree-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fx', GIT_AUTHOR_EMAIL: 'fx@example.com', GIT_COMMITTER_NAME: 'Fx', GIT_COMMITTER_EMAIL: 'fx@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'ignore' });
  git('init', '-q', '-b', 'master');
  for (const [name, text] of [...files, ['marker.txt', 'base\n']]) {
    // a name in bytes is not UTF-8
    if (typeof name === 'string') mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(typeof name === 'string' ? join(dir, name) : Buffer.concat([Buffer.from(`${dir}/`), name]), text);
  }
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  writeFileSync(join(dir, 'marker.txt'), 'pr\n');
  git('commit', '-q', '-am', 'pr');
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// file names that are special in a pathspec, or that share a start
const NAMES = ['a', 'ab', 'ac', 'a b/c.txt', 'q[a', 'q[b', 'qz', 'r\\a', 'r\\b', 'rz', ':ca', ':cb', ':z', 's*a', 's*b', 'sz', 't?a', 't?b', 'tz', 'dir/sub/deep.txt', 'dir/sub2/deep.txt', 'ü/😀x.txt', '😀y.txt', '😁z.txt'];
// a heavy file, so that two light files share one pathspec, and three do not
const HEAVY = ['heavy.txt', 'filler\n'.repeat(124000)];

// the file system of macOS takes no file name that is not UTF-8
const BYTE_NAMES = process.platform !== 'darwin';

let fx, code, names, bytes, twice, many, common, t, text, cpp, odd, raw, dup, big, busy;
before(async () => {
  fx = makeFixture();
  code = codeRepo();
  names = treeRepo([...NAMES.map((n) => [n, 'needle\n']), HEAVY]);
  // two names that are not UTF-8, and both read as the same text
  if (BYTE_NAMES) bytes = treeRepo([['good.txt', 'needle\n'], [Buffer.from([0x80]), 'needle\n'], [Buffer.from([0x81]), 'needle\n']]);
  // the name of the large file is the escaped form of the start of the two others
  twice = treeRepo([['q[a', 'needle\n'], ['q[b', 'needle\n'], ['q\\[*', 'needle\n'.repeat(3000) + 'filler\n'.repeat(430000)]]);
  // more path text below a name with a bracket than the arguments of one process can hold
  many = treeRepo(Array.from({ length: 12000 }, (_, i) => [`[src]/${String(i).padStart(5, '0')}${'x'.repeat(180)}.txt`, i ? 'filler\n' : 'needle\n']));
  // one name is in more lines than a search keeps, and the definition of the other name comes after them
  // long.txt: a line that is longer than a chunk of the output of git
  common = treeRepo([['a.cpp', '    x = move(y);\n'.repeat(60000) + 'int rare(int a)\n{\n    return a + 1;\n}\n'], ['use.cpp', 'int run()\n{\n    return rare(move(1));\n}\n'],
    ['long.txt', `stitch ${'x'.repeat(300000)} stitch\nstitch two\n`]]);
  t = await startTestServer();
  text = (await t.api('POST', '/api/reviews', { dir: fx.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  cpp = (await t.api('POST', '/api/reviews', { dir: code.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  odd = (await t.api('POST', '/api/reviews', { dir: names.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  await t.waitDone(text);
  if (BYTE_NAMES) raw = (await t.api('POST', '/api/reviews', { dir: bytes.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  dup = (await t.api('POST', '/api/reviews', { dir: twice.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  await t.waitDone(odd);
  if (BYTE_NAMES) await t.waitDone(raw);
  big = (await t.api('POST', '/api/reviews', { dir: many.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  busy = (await t.api('POST', '/api/reviews', { dir: common.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  await t.waitDone(dup);
  await t.waitDone(big);
  await t.waitDone(busy);
  await t.waitDone(cpp);
});
after(async () => {
  await t.close();
  fx.cleanup();
  code.cleanup();
  names.cleanup();
  common.cleanup();
  bytes?.cleanup();
  twice.cleanup();
  many.cleanup();
});

const search = (id, q, opts = '') => t.get(`/api/reviews/${id}/search?q=${encodeURIComponent(q)}${opts}`);
const symbol = (id, name, kind) => t.get(`/api/reviews/${id}/symbol?name=${encodeURIComponent(name)}&kind=${kind}`);
const places = (res) => res.files.flatMap((f) => f.matches.map((m) => `${f.path}:${m.line}`));

test('a search in files lists the changed files first, and finds no text of the base', async () => {
  const res = await search(text, '1');
  assert.deepEqual(res.files.map((f) => [f.path, f.changed]), [['a.txt', true], ['b.txt', true], ['moved.txt', true], ['new.txt', true], ['d.txt', false]]);
  assert.deepEqual(res.files[0].matches, [{ line: 1, text: 'a1-master' }]);
  assert.equal(res.total, 5);
  assert.equal(res.truncated, false);
});

test('the search options are case, whole word and regular expression', async () => {
  assert.deepEqual(places(await search(text, 'A1-MASTER')), ['a.txt:1']);
  assert.deepEqual(places(await search(text, 'A1-MASTER', '&case=1')), []);
  assert.deepEqual(places(await search(text, 'a', '&word=1')), []);
  assert.deepEqual(places(await search(text, 'c[0-9]-pr', '&regex=1')), ['moved.txt:2']);
  assert.equal((await t.api('GET', `/api/reviews/${text}/search?q=`)).status, 400);
});

test('go to definition skips the declarations', async () => {
  assert.deepEqual(places(await symbol(cpp, 'area', 'definitions')), ['Circle.cpp:2']);
  assert.deepEqual(places(await symbol(cpp, 'IShape', 'definitions')), ['Base.h:1']);
});

test('implementations are the derived classes, the overrides and the out-of-class definitions', async () => {
  assert.deepEqual(places(await symbol(cpp, 'IShape', 'implementations')), ['Circle.h:2']);
  assert.deepEqual(places(await symbol(cpp, 'area', 'implementations')), ['Circle.cpp:2', 'Circle.h:5']);
});

test('references are all the uses of the name, the changed file first', async () => {
  const res = await symbol(cpp, 'area', 'references');
  assert.equal(places(res)[0], 'Circle.cpp:2');
  assert.deepEqual(places(res).sort(), ['Base.h:4', 'Circle.cpp:2', 'Circle.h:5', 'use.cpp:3']);
  assert.equal((await t.api('GET', `/api/reviews/${cpp}/symbol?name=a-b&kind=references`)).status, 400);
});

test('a search finds each file once, whatever its name', async () => {
  const res = await search(odd, 'needle');
  assert.deepEqual(places(res).sort(), NAMES.map((n) => `${n}:1`).sort());
  assert.equal(res.total, NAMES.length);
});

test('a search reads the files with names that are not UTF-8', { skip: !BYTE_NAMES && 'the file system of macOS takes no such name' }, async () => {
  assert.deepEqual(places(await search(raw, 'needle')), ['good.txt:1', '\ufffd:1']);
});

test('a search reads each file once, so the limit counts no line twice', async () => {
  const res = await search(dup, 'needle');
  assert.equal(res.total, 3002);
  assert.equal(res.truncated, false);
});

test('a search works on a tree with more path text than the arguments of a process can hold', async () => {
  assert.deepEqual(places(await search(big, 'needle')), [`[src]/00000${'x'.repeat(180)}.txt:1`]);
});

test('a question about code comes with the definitions of the names that the code calls, also from other files', async () => {
  const { body: thread } = await t.api('POST', `/api/reviews/${cpp}/threads`, { ranges: [{ path: 'use.cpp', side: 'additions', start: 3, end: 3 }], question: 'What does this call?' });
  await t.until(async () => (await t.get(`/api/reviews/${cpp}`)).threads.find((x) => x.id === thread.id).messages.some((m) => m.role === 'assistant' && m.status !== 'running'));
  const { prompt } = t.calls().filter((c) => c.bin === 'claude' && c.task === 'ask').at(-1);
  // the place of the definition, and its body
  assert.match(prompt, /^- area: Circle\.cpp:2 `double Circle::area\(\) const`$/m);
  assert.match(prompt, /### Functions that the selection calls\narea at Circle\.cpp:2\n```cpp\n[^`]*return 3\.14 \* r \* r;/);
  // a declaration is not a definition
  assert.doesNotMatch(prompt, /^- area: (Base|Circle)\.h/m);
});

test('a search reads a line that is longer than a chunk of the output', async () => {
  const res = await search(busy, 'stitch');
  assert.deepEqual(res.files.map((f) => [f.path, f.matches.map((m) => [m.line, m.text.slice(0, 12)])]), [['long.txt', [[1, 'stitch xxxxx'], [2, 'stitch two']]]]);
});

test('a name that is in very many lines does not hide the definition of another name', async () => {
  const { body: thread } = await t.api('POST', `/api/reviews/${busy}/threads`, { ranges: [{ path: 'use.cpp', side: 'additions', start: 3, end: 3 }], question: 'What does this call?' });
  await t.until(async () => (await t.get(`/api/reviews/${busy}`)).threads.find((x) => x.id === thread.id).messages.some((m) => m.role === 'assistant' && m.status !== 'running'));
  const { prompt } = t.calls().filter((c) => c.bin === 'claude' && c.task === 'ask').at(-1);
  assert.match(prompt, /^- rare: a\.cpp:60001 `int rare\(int a\)`$/m);
});

test('a question about old code comes with the old version of the function that the code called', async () => {
  const { body: thread } = await t.api('POST', `/api/reviews/${cpp}/threads`, { ranges: [{ path: 'use.cpp', side: 'deletions', start: 3, end: 3 }], question: 'What did this call do before the PR?' });
  await t.until(async () => (await t.get(`/api/reviews/${cpp}`)).threads.find((x) => x.id === thread.id).messages.some((m) => m.role === 'assistant' && m.status !== 'running'));
  const { prompt } = t.calls().filter((c) => c.bin === 'claude' && c.task === 'ask').at(-1);
  assert.match(prompt, /### Functions that the selection calls\narea at Circle\.cpp:2\n```cpp\n[^`]*return 3 \* r \* r;/);
});
