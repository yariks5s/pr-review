import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './fixture.mjs';
import { startTestServer } from './helpers.mjs';

// a review, then a new push of the author, then "Analyze again"
let fx, t, id, before1, after1, units0, units1;
before(async () => {
  fx = makeFixture();
  t = await startTestServer();
  id = (await t.api('POST', '/api/reviews', { dir: fx.dir, base: 'master', head: 'pr' })).body.id;
  await t.waitDone(id);
  before1 = await t.get(`/api/reviews/${id}`);
  units0 = (await t.get(`/api/reviews/${id}/results`)).units.units;
  // a3-pr is line 3 of a.txt, n2 is line 2 of new.txt
  await t.api('POST', `/api/reviews/${id}/drafts`, { path: 'a.txt', side: 'additions', start: 3, end: 3, text: 'About a3.' });
  await t.api('POST', `/api/reviews/${id}/drafts`, { path: 'new.txt', side: 'additions', start: 2, end: 2, text: 'About n2.' });
  await t.api('POST', `/api/reviews/${id}/threads`, { question: 'Why a6 and a8?', ranges: [{ path: 'a.txt', side: 'additions', start: 6, end: 7 }] });
  await t.api('POST', `/api/reviews/${id}/threads`, { question: 'Why n2?', ranges: [{ path: 'new.txt', side: 'additions', start: 2, end: 2 }] });
  fx.push({ 'a.txt': ['top1', 'top2', 'a1-master', 'a2', 'a3-pr', 'a4', 'a5', 'a6', 'a8'], 'new.txt': ['n1', 'n2-v2'] }, 'pr: add top lines, change n2');
  await t.api('POST', `/api/reviews/${id}/run`, { pipeline: 'full' });
  await t.waitDone(id);
  after1 = await t.get(`/api/reviews/${id}`);
  units1 = (await t.get(`/api/reviews/${id}/results`)).units.units;
});
after(async () => {
  await t.close();
  fx.cleanup();
});

test('drafts move with their lines, and a draft on a changed line is outdated', () => {
  assert.notEqual(after1.review.head, before1.review.head);
  const [a, n] = after1.drafts;
  assert.deepEqual([a.start_line, a.end_line, a.outdated], [5, 5, null]);
  assert.deepEqual([n.start_line, n.end_line], [2, 2]);
  assert.deepEqual(JSON.parse(n.outdated), { head: before1.review.head, start: 2, end: 2 });
});

test('questions move with their lines, and a question on a changed line is outdated', () => {
  const [a, n] = after1.threads.filter((x) => x.kind === 'code');
  assert.deepEqual(a.anchor.ranges, [{ path: 'a.txt', side: 'additions', start: 8, end: 9 }]);
  assert.equal(a.anchor.outdated, undefined);
  assert.deepEqual(n.anchor.outdated, { head: before1.review.head, ranges: [{ path: 'new.txt', side: 'additions', start: 2, end: 2 }] });
});

test('an edit of an outdated draft makes it current', async () => {
  const n = after1.drafts[1];
  await t.api('PUT', `/api/drafts/${n.id}`, { text: 'About n2-v2.' });
  const edited = (await t.get(`/api/reviews/${id}`)).drafts[1];
  assert.equal(edited.outdated, null);
});

test('"since my review" compares with the head of the last analysis when there is no GitHub review', async () => {
  const res = await t.get(`/api/reviews/${id}/rounds`);
  assert.equal(res.oldHead, before1.review.head);
  assert.deepEqual(res.choices.map((c) => c.head), [before1.review.head]);
  assert.match(res.choices[0].label, /^analysis of \d{4}-\d\d-\d\d/);
  assert.deepEqual(res.files.map((f) => f.path), ['a.txt', 'new.txt']);
  assert.equal((await t.api('GET', `/api/reviews/${id}/rounds?since=--output=x`)).status, 400);
});

test('after a push the units keep their hunks, and the model places only the new hunks', () => {
  const tasks = t.calls().map((c) => c.task ?? '');
  assert.equal(tasks.filter((x) => x.startsWith('group the hunks')).length, 1);
  assert.equal(tasks.filter((x) => x.startsWith('place the new hunks')).length, 1);
  const all = after1.files.flatMap((f) => f.hunks.map((h) => h.id)).sort();
  assert.deepEqual(units1.flatMap((u) => u.hunks).sort(), all);
  // a unit with no new hunks keeps its card; a unit with new hunks keeps its old hunks too
  const untouched = units1.filter((u) => !u.title.startsWith('update '));
  assert.ok(untouched.length);
  for (const u of untouched) assert.deepEqual(u, units0.find((x) => x.unit_id === u.unit_id));
  const merged = units1.find((u) => u.title.startsWith('update ') && units0.some((x) => x.unit_id === u.unit_id));
  assert.ok(units0.find((x) => x.unit_id === merged.unit_id).hunks.filter((h) => all.includes(h)).every((h) => merged.hunks.includes(h)));
  // a new unit gets an id that no old unit has
  assert.equal(new Set(units1.map((u) => u.unit_id)).size, units1.length);
  assert.ok(units1.some((u) => !units0.some((x) => x.unit_id === u.unit_id)));
});
