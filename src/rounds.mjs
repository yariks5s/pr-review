// "since my last review": the PR change at the old head is applied to the new base, then compared with the new head
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from './git.mjs';

const show = (git, rev, path) => git('show', `${rev}:${path}`).catch(() => null);

// the old PR change on the new base: a 3-way merge of (new base, old base, old head)
async function rebaseFile(git, path, oldBase, oldHead, newBase) {
  const [b0, h0, b1] = await Promise.all([show(git, oldBase, path), show(git, oldHead, path), show(git, newBase, path)]);
  if (b0 === b1) return { content: h0, conflict: false };
  if (b0 === h0) return { content: b1, conflict: false };
  if (b1 === h0) return { content: h0, conflict: false };
  if (b0 == null || h0 == null || b1 == null) return { content: h0, conflict: true };
  const dir = mkdtempSync(join(tmpdir(), 'prreview-merge-'));
  try {
    const [ours, base, theirs] = ['ours', 'base', 'theirs'].map((n) => join(dir, n));
    writeFileSync(ours, b1); writeFileSync(base, b0); writeFileSync(theirs, h0);
    const res = await run('git', ['merge-file', '-p', ours, base, theirs], { allowFail: true });
    return res.code === 0 ? { content: res.stdout, conflict: false } : { content: h0, conflict: true };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// new-side line numbers that differ between two texts
async function changedLines(before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-diff-'));
  try {
    writeFileSync(join(dir, 'a'), before); writeFileSync(join(dir, 'b'), after);
    const { stdout } = await run('git', ['diff', '--no-index', '--no-color', '-U0', join(dir, 'a'), join(dir, 'b')], { allowFail: true });
    const lines = [];
    for (const m of stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      const start = +m[1], n = m[2] === undefined ? 1 : +m[2];
      for (let l = start; l < start + Math.max(n, 1); l++) lines.push(l);
    }
    return lines;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// files: [{path, old, new, status, conflict, changed}]; a conflict shows the raw change from the old head
export async function sinceReview(git, baseRef, oldHead, newHead) {
  const mb = async (h) => (await git('merge-base', baseRef, h)).trim();
  const [oldBase, newBase] = [await mb(oldHead), await mb(newHead)];
  const names = async (a, b) => (await git('diff', '--name-only', '-z', '--no-renames', a, b)).split('\0').filter(Boolean);
  const paths = [...new Set([...(await names(oldBase, oldHead)), ...(await names(newBase, newHead))])].sort();
  const files = [];
  for (const path of paths) {
    const before = await rebaseFile(git, path, oldBase, oldHead, newBase);
    const after = await show(git, newHead, path);
    if (before.content === after) continue;
    files.push({
      path, old: before.content ?? '', new: after ?? '', conflict: before.conflict,
      status: before.content == null ? 'A' : after == null ? 'D' : 'M',
      changed: await changedLines(before.content ?? '', after ?? ''),
    });
  }
  return { oldHead, newHead, oldBase, newBase, files };
}

// the newest head that the viewer reviewed on GitHub
export function lastReviewedHead(github) {
  const mine = (github?.reviews ?? []).filter((r) => r.author === github.viewer && r.commit && r.state !== 'PENDING');
  return mine.sort((a, b) => (a.at < b.at ? -1 : 1)).at(-1)?.commit ?? null;
}

// review threads near the lines that changed since the old head
export function answeredThreads(github, files) {
  const changed = new Map(files.map((f) => [f.path, new Set(f.changed)]));
  return (github?.threads ?? []).filter((t) => {
    const set = changed.get(t.path);
    const line = t.line ?? t.originalLine;
    if (!set || !line) return false;
    for (let l = line - 3; l <= line + 3; l++) if (set.has(l)) return true;
    return false;
  }).map((t) => t.comments[0]?.url).filter(Boolean);
}

export async function rangeDiff(git, baseRef, before, after) {
  const mb = async (h) => (await git('merge-base', baseRef, h)).trim();
  return git('range-diff', '--no-color', `${await mb(before)}..${before}`, `${await mb(after)}..${after}`);
}
