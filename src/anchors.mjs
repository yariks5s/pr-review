// drafts and questions point at lines; after a push they move with the code, and a change of their lines makes them outdated
import { json } from './db.mjs';

// the changed regions of a diff with no context lines
export function regions(diff) {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].map((m) => ({
    oldStart: +m[1], oldCount: m[2] === undefined ? 1 : +m[2], newStart: +m[3], newCount: m[4] === undefined ? 1 : +m[4],
  }));
}

// lines start..end of the old text in the new text; changed: a line of the range changed, or new lines came between them
export function mapRange(regs, start, end) {
  const at = (line, edge) => {
    let delta = 0;
    for (const r of regs) {
      const last = r.oldStart + r.oldCount - 1;
      // a pure insertion comes after line oldStart
      if (r.oldCount ? last < line : r.oldStart < line) { delta += r.newCount - r.oldCount; continue; }
      if (r.oldCount && line >= r.oldStart) {
        // a deleted line goes to the next line that is left
        if (!r.newCount) return r.newStart + (edge === 'start' ? 1 : 0);
        return edge === 'start' ? r.newStart : r.newStart + r.newCount - 1;
      }
      break;
    }
    return line + delta;
  };
  const changed = regs.some((r) => (r.oldCount ? r.oldStart <= end && r.oldStart + r.oldCount - 1 >= start : r.oldStart >= start && r.oldStart < end));
  const s = Math.max(1, at(start, 'start'));
  return { start: s, end: Math.max(s, at(end, 'end')), changed };
}

// the new places of the drafts and the code questions of a review, after its base or head moved `from` -> `to`
// oldPath(path): the path of the file at the base, for a renamed file
export async function planAnchors(db, git, reviewId, from, to, oldPath) {
  const cache = new Map();
  const move = async (path, side, start, end) => {
    const [a, b, p] = side === 'deletions' ? [from.base, to.base, oldPath(path)] : [from.head, to.head, path];
    if (a === b) return { start, end, changed: false };
    const key = `${a}:${b}:${p}`;
    if (!cache.has(key)) cache.set(key, git('diff', '--no-color', '--no-ext-diff', '--no-renames', '-U0', a, b, '--', p).then(regions));
    return mapRange(await cache.get(key), start, end);
  };
  const drafts = [];
  for (const d of db.prepare('SELECT * FROM draft WHERE review_id = ?').all(reviewId)) {
    const m = await move(d.path, d.side, d.start_line, d.end_line);
    const outdated = d.outdated ?? (m.changed ? JSON.stringify({ head: from.head, start: d.start_line, end: d.end_line }) : null);
    drafts.push({ id: d.id, start: m.start, end: m.end, outdated });
  }
  const threads = [];
  for (const t of db.prepare('SELECT id, kind, anchor FROM thread WHERE review_id = ?').all(reviewId)) {
    const anchor = json(t.anchor);
    // the findings are made again at the new head, so a question about one of them is about the old analysis
    if (t.kind === 'finding') anchor.outdated ??= { head: from.head };
    else if (anchor.ranges?.length) {
      const moved = await Promise.all(anchor.ranges.map(async (r) => ({ ...r, ...(await move(r.path, r.side, r.start, r.end)) })));
      if (moved.some((r) => r.changed)) anchor.outdated ??= { head: from.head, ranges: anchor.ranges };
      anchor.ranges = moved.map(({ changed, ...r }) => r);
    } else continue;
    threads.push({ id: t.id, anchor: JSON.stringify(anchor) });
  }
  return { drafts, threads };
}

// in the transaction that saves the new head
export function applyAnchors(db, { drafts, threads }) {
  const d = db.prepare('UPDATE draft SET start_line = ?, end_line = ?, outdated = ? WHERE id = ?');
  for (const x of drafts) d.run(x.start, x.end, x.outdated, x.id);
  const t = db.prepare('UPDATE thread SET anchor = ? WHERE id = ?');
  for (const x of threads) t.run(x.anchor, x.id);
}
