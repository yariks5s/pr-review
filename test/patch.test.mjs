import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// the UI module has no DOM dependency in this function; load it as text to test it in node
const src = readFileSync(new URL('../ui/steps.mjs', import.meta.url), 'utf8');
const { patchOf, splitByStep } = await import(`data:text/javascript,${encodeURIComponent(src)}`);

const hunk = (i, newStart, lines) => ({ id: `a.c#${i}`, oldStart: newStart, oldLines: 3, newStart, newLines: 3, header: 'int f()', lines });

test('a patch of some hunks keeps their headers and lines, and nothing else', () => {
  const f = { path: 'a.c', status: 'M', hunks: [hunk(1, 10, [' x', '-y', '+z']), hunk(2, 50, [' p', '+q']), hunk(3, 90, ['-r'])] };
  const text = patchOf(f, ['a.c#1', 'a.c#3']);
  assert.equal(text, 'diff --git a/a.c b/a.c\n--- a/a.c\n+++ b/a.c\n@@ -10,3 +10,3 @@ int f()\n x\n-y\n+z\n@@ -90,3 +90,3 @@ int f()\n-r\n');
});

test('a file split across steps lists the steps of its other hunks', () => {
  const f = { path: 'a.c', hunks: [hunk(1, 10, []), hunk(2, 50, []), hunk(3, 90, [])] };
  const units = [{ unit_id: 'U1', hunks: ['a.c#1', 'a.c#3'] }, { unit_id: 'U2', hunks: ['a.c#2'] }];
  const steps = [{ units: ['U1'] }, { units: ['U2'] }];
  assert.deepEqual(splitByStep(f, 0, units, steps), { own: ['a.c#1', 'a.c#3'], total: 3, otherSteps: [1] });
  assert.deepEqual(splitByStep(f, 1, units, steps), { own: ['a.c#2'], total: 3, otherSteps: [0] });
});
