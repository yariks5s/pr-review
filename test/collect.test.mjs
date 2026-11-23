import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHunks } from '../src/collect.mjs';

const patch = (...hunks) => hunks.join('\n') + '\n';
const h1 = '@@ -10,3 +10,3 @@ int f()\n x\n-y\n+z\n w';
const h2 = '@@ -50,2 +50,3 @@\n p\n+q\n r';
const h0 = '@@ -1,2 +1,3 @@\n a\n+new\n b';

test('a hunk keeps its id when the author adds another hunk before it', () => {
  const before = parseHunks('a.c', patch(h1, h2));
  const after = parseHunks('a.c', patch(h0, h1.replace('-10,3 +10,3', '-10,3 +11,3'), h2.replace('+50,3', '+51,3')));
  assert.deepEqual(after.slice(1).map((h) => h.id), before.map((h) => h.id));
  assert.match(before[0].id, /^a\.c#[0-9a-f]{6}$/);
});

test('two equal hunks of one file get different ids', () => {
  const ids = parseHunks('a.c', patch(h1, h1.replace('-10,3 +10,3', '-90,3 +90,3'))).map((h) => h.id);
  assert.equal(new Set(ids).size, 2);
});
