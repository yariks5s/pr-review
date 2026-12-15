import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './fixture.mjs';
import { startTestServer } from './helpers.mjs';

let fx, t, text;
before(async () => {
  fx = makeFixture();
  t = await startTestServer();
  text = (await t.api('POST', '/api/reviews', { dir: fx.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  await t.waitDone(text);
});
after(async () => {
  await t.close();
  fx.cleanup();
});

const search = (id, q, opts = '') => t.get(`/api/reviews/${id}/search?q=${encodeURIComponent(q)}${opts}`);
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
