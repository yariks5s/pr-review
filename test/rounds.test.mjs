import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './fixture.mjs';
import { gitIn } from '../src/git.mjs';
import { sinceReview, rangeDiff } from '../src/rounds.mjs';

let fx, res;
before(async () => {
  fx = makeFixture();
  // the reviewer saw c2; then came c3, c4, the merge of master and c5
  res = await sinceReview(gitIn(fx.dir), 'master', fx.sha.c2, fx.sha.c5);
});
after(() => fx.cleanup());

test('changes merged from master are not in the view since the last review', () => {
  assert.deepEqual(res.files.map((f) => [f.path, f.status, f.conflict]), [
    ['a.txt', 'M', false], ['b.txt', 'M', true], ['c.txt', 'D', false], ['moved.txt', 'A', false],
  ]);
  const a = res.files[0];
  // a1-master came from master, so both sides have it; only the deletion of a9 is new
  assert.equal(a.old, 'a1-master\na2\na3-pr\na4\na5\na6\na8\na9\n');
  assert.equal(a.new, 'a1-master\na2\na3-pr\na4\na5\na6\na8\n');
});

test('range-diff compares the PR commits of two heads', async () => {
  const text = await rangeDiff(gitIn(fx.dir), 'master', fx.sha.c2, fx.sha.c5);
  assert.match(text, /pr: change a3, add new.txt/);
  assert.match(text, /pr: move c to moved/);
});
