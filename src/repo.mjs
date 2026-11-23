// the server keeps its own bare clones and worktrees, it never changes a checkout of the user
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gitIn } from './git.mjs';
import { now } from './db.mjs';

async function initBare(home, name, remote) {
  const dir = join(home, 'repos', name);
  if (!existsSync(dir)) {
    mkdirSync(join(home, 'repos'), { recursive: true });
    await gitIn(home)('init', '-q', '--bare', dir);
    if (remote) await gitIn(dir)('remote', 'add', 'origin', remote);
  }
  return dir;
}

// use the objects of a local checkout; a shallow checkout gives its history boundary too
async function borrow(dir, reference) {
  const common = (await gitIn(reference)('rev-parse', '--path-format=absolute', '--git-common-dir')).trim();
  writeFileSync(join(dir, 'objects', 'info', 'alternates'), join(common, 'objects') + '\n');
  if (existsSync(join(common, 'shallow'))) copyFileSync(join(common, 'shallow'), join(dir, 'shallow'));
}

const credentials = ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'];
const fetchArgs = [...credentials, 'fetch', '-q', '--no-tags', 'origin'];

export async function prepareGithub(home, config, { owner, repo, number }, baseBranch) {
  const dir = await initBare(home, `${owner}__${repo}.git`, `https://github.com/${owner}/${repo}.git`);
  const reference = config.references[`${owner}/${repo}`];
  if (reference) await borrow(dir, reference);
  const git = gitIn(dir);
  await git(...fetchArgs, `+refs/pull/${number}/head:refs/prreview/${number}/head`, `+refs/heads/${baseBranch}:refs/prreview/${number}/base`);
  const head = (await git('rev-parse', `refs/prreview/${number}/head`)).trim();
  // keep each analyzed head, so a force push does not lose it
  await git('update-ref', `refs/prreview/${number}/heads/${head}`, head);
  return { repoDir: dir, baseRef: `refs/prreview/${number}/base`, headRef: head };
}

export async function prepareLocal(home, { dir, base, head }) {
  const src = gitIn(dir);
  const sha = async (ref) => (await src('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)).trim();
  const [b, h] = [await sha(base), await sha(head)];
  const repoDir = await initBare(home, `local-${createHash('sha1').update(resolve(dir)).digest('hex').slice(0, 12)}.git`, null);
  await borrow(repoDir, dir);
  const git = gitIn(repoDir);
  await git('update-ref', `refs/prreview/local/${h}`, h);
  await git('update-ref', `refs/prreview/local/${b}`, b);
  return { repoDir, baseRef: b, headRef: h };
}

// the head of the PR or of the local branch now, with no fetch of its commits
export async function upstreamHead(review) {
  const { source } = review;
  if (!source.number) return (await gitIn(source.dir)('rev-parse', '--verify', '--end-of-options', `${source.head}^{commit}`)).trim();
  const head = (await gitIn(review.repo_dir)(...credentials, 'ls-remote', 'origin', `refs/pull/${source.number}/head`)).split(/\s/)[0];
  if (!/^[0-9a-f]{40}$/.test(head)) throw new Error(`GitHub has no head for PR #${source.number}`);
  return head;
}

// a commit that the clone may not have, for example the head before a force push
export async function ensureCommit(repoDir, sha) {
  const git = gitIn(repoDir);
  const has = await git('cat-file', '-e', `${sha}^{commit}`).then(() => true, () => false);
  if (!has) await git(...fetchArgs, sha);
  await git('update-ref', `refs/prreview/extra/${sha}`, sha);
}

// one worktree per review at its head; the least recently used ones go first
export async function ensureWorktree(db, home, config, review) {
  const path = join(home, 'worktrees', String(review.id));
  if (existsSync(join(path, '.git'))) {
    const wt = gitIn(path);
    if ((await wt('rev-parse', 'HEAD')).trim() !== review.head) await wt('checkout', '-q', '--detach', '--force', review.head);
  } else {
    rmSync(path, { recursive: true, force: true });
    mkdirSync(join(home, 'worktrees'), { recursive: true });
    const git = gitIn(review.repo_dir);
    await git('worktree', 'prune');
    await git('worktree', 'add', '-q', '--detach', path, review.head);
  }
  db.prepare('INSERT INTO worktree VALUES (?, ?, ?, ?) ON CONFLICT (review_id) DO UPDATE SET used_at = excluded.used_at').run(review.id, path, review.repo_dir, now());
  const old = db.prepare('SELECT * FROM worktree ORDER BY used_at DESC, review_id DESC LIMIT -1 OFFSET ?').all(Math.max(1, config.max_worktrees));
  for (const w of old) await removeWorktree(db, w);
  return path;
}

export async function removeWorktree(db, w) {
  rmSync(w.path, { recursive: true, force: true });
  if (existsSync(w.repo_dir)) await gitIn(w.repo_dir)('worktree', 'prune');
  db.prepare('DELETE FROM worktree WHERE review_id = ?').run(w.review_id);
}
