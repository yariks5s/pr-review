// history:  f0 - c1 - c2 - c3 - c4 - merge - c5   (pr)
//              \                    /
//               m1 ----------------                (master)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './fixture.mjs';
import { gitIn } from '../src/git.mjs';
import { collectGit } from '../src/collect.mjs';
import { provenance } from '../src/provenance.mjs';

let fx, data, prov;
before(async () => {
  fx = makeFixture();
  const git = gitIn(fx.dir);
  data = await collectGit(git, 'master', 'pr');
  prov = await provenance(git, data);
});
after(() => fx.cleanup());

const name = (sha) => Object.keys(fx.sha).find((k) => fx.sha[k] === sha) ?? sha;
// [[start, end, sha]] -> { line: commit name }
const byLine = (ranges) => {
  const out = {};
  for (const [start, end, sha] of ranges) for (let l = start; l <= end; l++) out[l] = name(sha);
  return out;
};

test('the base is the merge base with the base branch', () => {
  assert.equal(data.base, fx.sha.m1);
  assert.equal(data.head, fx.sha.c5);
});

test('the commit list has the PR commits only, oldest first', () => {
  assert.deepEqual(data.commits.map((c) => name(c.sha)), ['c1', 'c2', 'c3', 'c4', 'merge', 'c5']);
  assert.deepEqual(data.commits.filter((c) => c.baseMerge).map((c) => name(c.sha)), ['merge']);
});

test('no change from the merge of master is in the final diff', () => {
  assert.deepEqual(
    data.files.map((f) => [f.status, f.oldPath, f.path]),
    [['M', null, 'a.txt'], ['M', null, 'b.txt'], ['R', 'c.txt', 'moved.txt'], ['A', null, 'new.txt']],
  );
  // a1 and a10 changed on master only
  const a = prov.get('a.txt');
  assert.equal(byLine(a.additions)[1], undefined);
  assert.equal(Object.keys(byLine(a.deletions)).includes('10'), false);
});

test('added lines map to the commit that added them', () => {
  assert.deepEqual(byLine(prov.get('a.txt').additions), { 3: 'c1' });
  assert.deepEqual(byLine(prov.get('new.txt').additions), { 1: 'c1', 2: 'c1' });
  assert.deepEqual(byLine(prov.get('moved.txt').additions), { 2: 'c5' });
});

test('deleted lines map to the commit that deleted them, also before the merge', () => {
  assert.deepEqual(byLine(prov.get('a.txt').deletions), { 3: 'c1', 7: 'c2', 9: 'c5' });
  assert.deepEqual(byLine(prov.get('moved.txt').deletions), { 2: 'c5' });
  assert.deepEqual(prov.get('new.txt').deletions, []);
});

test('only the conflict resolution maps to the merge commit', () => {
  const b = prov.get('b.txt');
  assert.deepEqual(byLine(b.additions), { 2: 'merge', 4: 'c2' });
  assert.deepEqual(byLine(b.deletions), { 2: 'merge' });
});
