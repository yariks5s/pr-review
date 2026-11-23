// the part of a file diff that belongs to one walkthrough step; no DOM, so node tests can load it

// a git patch of the hunks `ids` of file `f`, whose hunks have their `lines`
export function patchOf(f, ids) {
  const a = f.oldPath ?? f.path;
  const head = `diff --git a/${a} b/${f.path}\n--- ${f.status === 'A' ? '/dev/null' : `a/${a}`}\n+++ ${f.status === 'D' ? '/dev/null' : `b/${f.path}`}\n`;
  const want = new Set(ids);
  return head + f.hunks.filter((hk) => want.has(hk.id))
    .map((hk) => `@@ -${hk.oldStart},${hk.oldLines} +${hk.newStart},${hk.newLines} @@${hk.header ? ` ${hk.header}` : ''}\n${hk.lines.map((l) => `${l}\n`).join('')}`).join('');
}

// the hunks of `f` in step `n`, and the other steps that have the rest of its hunks
export function splitByStep(f, n, units, steps) {
  const unitHunks = new Map(units.map((u) => [u.unit_id, u.hunks]));
  const ids = new Set(f.hunks.map((hk) => hk.id));
  const of = (step) => new Set(step.units.flatMap((id) => unitHunks.get(id) ?? []).filter((id) => ids.has(id)));
  const mine = of(steps[n]);
  const otherSteps = steps.flatMap((s, i) => (i !== n && [...of(s)].some((id) => !mine.has(id)) ? [i] : []));
  return { own: f.hunks.filter((hk) => mine.has(hk.id)).map((hk) => hk.id), total: f.hunks.length, otherSteps };
}
