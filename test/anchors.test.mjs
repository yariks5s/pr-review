import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mapRange, regions } from '../src/anchors.mjs';

const r = (diff) => regions(diff);

test('a range after an insertion or a deletion moves by the line count, and does not change', () => {
  const insert = r('@@ -3,0 +4,2 @@\n+x\n+y\n');
  assert.deepEqual(mapRange(insert, 5, 6), { start: 7, end: 8, changed: false });
  assert.deepEqual(mapRange(insert, 2, 3), { start: 2, end: 3, changed: false });
  const del = r('@@ -4,2 +3,0 @@\n-p\n-q\n');
  assert.deepEqual(mapRange(del, 7, 8), { start: 5, end: 6, changed: false });
  assert.deepEqual(mapRange([], 7, 8), { start: 7, end: 8, changed: false });
});

test('a range with a changed line, or with new lines inside it, is changed', () => {
  assert.deepEqual(mapRange(r('@@ -10 +10 @@\n-a\n+b\n'), 10, 10), { start: 10, end: 10, changed: true });
  assert.deepEqual(mapRange(r('@@ -10 +10 @@\n-a\n+b\n'), 9, 9), { start: 9, end: 9, changed: false });
  assert.deepEqual(mapRange(r('@@ -3,0 +4,2 @@\n+x\n+y\n'), 3, 4), { start: 3, end: 6, changed: true });
  // the deleted lines of a range go to the next line that is left
  assert.deepEqual(mapRange(r('@@ -4,2 +3,0 @@\n-p\n-q\n'), 5, 6), { start: 4, end: 4, changed: true });
  // a whole deleted file
  assert.deepEqual(mapRange(r('@@ -1,3 +0,0 @@\n-a\n-b\n-c\n'), 2, 3), { start: 1, end: 1, changed: true });
});
