import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { makeFixture } from './fixture.mjs';
import { startTestServer } from './helpers.mjs';

// a small C++ repository: an interface, one implementation, one user; the PR changes Circle.cpp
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
  git('commit', '-q', '-am', 'pr: precise area');
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// file names that are special in a pathspec, or that share a start
const NAMES = ['a', 'ab', 'ac', 'a b/c.txt', 'q[a', 'q[b', 'qz', 'r\\a', 'r\\b', 'rz', ':ca', ':cb', ':z', 's*a', 's*b', 'sz', 't?a', 't?b', 'tz', 'dir/sub/deep.txt', 'dir/sub2/deep.txt', 'ü/😀x.txt', '😀y.txt', '😁z.txt'];
function namesRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-names-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fx', GIT_AUTHOR_EMAIL: 'fx@example.com', GIT_COMMITTER_NAME: 'Fx', GIT_COMMITTER_EMAIL: 'fx@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'ignore' });
  git('init', '-q', '-b', 'master');
  for (const name of NAMES) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), 'needle\n');
  }
  // a heavy file, so that two light files share one pathspec, and three do not
  writeFileSync(join(dir, 'heavy.txt'), 'filler\n'.repeat(124000));
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  writeFileSync(join(dir, 'a'), 'needle\nmore\n');
  git('commit', '-q', '-am', 'pr');
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// two file names that are not UTF-8, and both read as the same text
function bytesRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-bytes-'));
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Fx', GIT_AUTHOR_EMAIL: 'fx@example.com', GIT_COMMITTER_NAME: 'Fx', GIT_COMMITTER_EMAIL: 'fx@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env, stdio: 'ignore' });
  git('init', '-q', '-b', 'master');
  writeFileSync(join(dir, 'good.txt'), 'needle\n');
  for (const byte of [0x80, 0x81]) writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), Buffer.from([byte])]), 'needle\n');
  git('add', '-A'); git('commit', '-q', '-m', 'base');
  git('checkout', '-q', '-b', 'pr');
  writeFileSync(join(dir, 'good.txt'), 'needle\nmore\n');
  git('commit', '-q', '-am', 'pr');
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

let fx, code, names, bytes, t, text, cpp, odd, raw;
before(async () => {
  fx = makeFixture();
  code = codeRepo();
  names = namesRepo();
  bytes = bytesRepo();
  t = await startTestServer();
  text = (await t.api('POST', '/api/reviews', { dir: fx.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  cpp = (await t.api('POST', '/api/reviews', { dir: code.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  odd = (await t.api('POST', '/api/reviews', { dir: names.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  await t.waitDone(text);
  raw = (await t.api('POST', '/api/reviews', { dir: bytes.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  await t.waitDone(odd);
  await t.waitDone(raw);
  await t.waitDone(cpp);
});
after(async () => {
  await t.close();
  fx.cleanup();
  code.cleanup();
  names.cleanup();
  bytes.cleanup();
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

test('a search reads the files with names that are not UTF-8', async () => {
  assert.deepEqual(places(await search(raw, 'needle')), ['good.txt:1', '\ufffd:1']);
});
