import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './fixture.mjs';
import { startTestServer } from './helpers.mjs';

// a push, then only the collect stage: the other results are still from the old head
let fx, t, id, old, review, results, pushed, upstream;
before(async () => {
  fx = makeFixture();
  t = await startTestServer();
  id = (await t.api('POST', '/api/reviews', { dir: fx.dir, base: 'master', head: 'pr' })).body.id;
  await t.waitDone(id);
  old = await t.get(`/api/reviews/${id}`);
  pushed = fx.push({ 'a.txt': ['top1', 'top2', 'a1-master', 'a2', 'a3-pr', 'a4', 'a5', 'a6', 'a8'] }, 'pr: add top lines');
  upstream = await t.get(`/api/reviews/${id}/upstream`);
  await t.api('POST', `/api/reviews/${id}/stages/collect`, {});
  await t.waitDone(id);
  review = await t.get(`/api/reviews/${id}`);
  results = await t.get(`/api/reviews/${id}/results`);
});
after(async () => {
  await t.close();
  fx.cleanup();
});

test('old results keep the hunks that did not change, and lose the others', () => {
  const ids = new Set(review.files.flatMap((f) => f.hunks.map((h) => h.id)));
  const kept = results.units.units.flatMap((u) => u.hunks);
  assert.ok(kept.every((h) => ids.has(h)));
  assert.ok(kept.some((h) => h.startsWith('b.txt#')));
  assert.ok(!kept.some((h) => h.startsWith('a.txt#')));
  assert.ok(results.risk.hunks.every((x) => ids.has(x.hunk_id)));
  const units = new Set(results.units.units.map((u) => u.unit_id));
  assert.ok(results.story.steps.every((s) => s.units.length && s.units.every((u) => units.has(u))));
});

test('the review tells the head of each result', () => {
  assert.notEqual(review.review.head, old.review.head);
  assert.equal(review.heads.collect, review.review.head);
  assert.equal(review.heads.units, old.review.head);
});

test('the app sees a new push before the analysis gets it', async () => {
  assert.deepEqual(upstream, { head: pushed, newer: true });
  assert.deepEqual(await t.get(`/api/reviews/${id}/upstream`), { head: pushed, newer: false });
});
