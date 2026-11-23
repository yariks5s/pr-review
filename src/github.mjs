// export of draft comments as a pending GitHub review; the app never submits a review
import { run } from './git.mjs';
import { now } from './db.mjs';

// the drafts that GitHub accepts must be inside a hunk of the PR diff
export function draftComments(drafts, files) {
  const comments = [], outside = [];
  for (const d of drafts) {
    const f = files.find((x) => x.path === d.path);
    const old = d.side === 'deletions';
    const inside = f?.hunks.some((h) => {
      const [s, n] = old ? [h.oldStart, h.oldLines] : [h.newStart, h.newLines];
      return d.start_line >= s && d.end_line < s + n;
    });
    if (!inside) { outside.push(d); continue; }
    const side = old ? 'LEFT' : 'RIGHT';
    comments.push({ path: d.path, body: d.body, line: d.end_line, side, ...(d.start_line < d.end_line ? { start_line: d.start_line, start_side: side } : {}) });
  }
  return { comments, outside };
}

export async function exportDrafts(db, config, review, files) {
  if (!review.source.number) throw Object.assign(new Error('a local review has no GitHub pull request'), { status: 400 });
  const drafts = db.prepare('SELECT * FROM draft WHERE review_id = ? AND exported_at IS NULL ORDER BY path, end_line').all(review.id);
  if (!drafts.length) throw Object.assign(new Error('there are no drafts to export'), { status: 400 });
  const outdated = drafts.filter((d) => d.outdated);
  if (outdated.length) {
    const list = outdated.map((d) => `${d.path}:${d.start_line}-${d.end_line}`).join(', ');
    throw Object.assign(new Error(`The code of these drafts changed after you wrote them. Edit or delete them: ${list}`), { status: 400 });
  }
  const { comments, outside } = draftComments(drafts, files);
  if (outside.length) {
    const list = outside.map((d) => `${d.path}:${d.start_line}-${d.end_line}`).join(', ');
    throw Object.assign(new Error(`GitHub accepts comments only on lines of the diff. Edit or delete these drafts: ${list}`), { status: 400 });
  }
  const { owner, repo, number } = review.source;
  // no "event" field: the review stays pending
  const body = JSON.stringify({ commit_id: review.head, comments });
  const { stdout } = await run(config.gh.bin, ['api', '-X', 'POST', `repos/${owner}/${repo}/pulls/${number}/reviews`, '--input', '-'], { input: body });
  const res = JSON.parse(stdout);
  const mark = db.prepare('UPDATE draft SET exported_at = ?, export_ref = ? WHERE id = ?');
  for (const d of drafts) mark.run(now(), String(res.id), d.id);
  return { id: res.id, url: res.html_url, state: res.state, comments: comments.length };
}
