// runs stage 1 (collect) and stage 2 (line provenance) for one review
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gitIn } from './git.mjs';
import { collectGit, collectGithub } from './collect.mjs';
import { provenance } from './provenance.mjs';

// the server keeps its own bare clone, it never changes a checkout of the user
async function fetchPr(home, { owner, repo, number }, baseBranch) {
  const dir = join(home, 'repos', `${owner}__${repo}.git`);
  if (!existsSync(dir)) {
    mkdirSync(join(home, 'repos'), { recursive: true });
    await gitIn(home)('init', '-q', '--bare', dir);
    await gitIn(dir)('remote', 'add', 'origin', `https://github.com/${owner}/${repo}.git`);
  }
  // optional local checkout to borrow objects from: {"references": {"owner/repo": "/path"}}
  const config = join(home, 'config.json');
  const reference = existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')).references?.[`${owner}/${repo}`] : null;
  if (reference) {
    const common = (await gitIn(reference)('rev-parse', '--path-format=absolute', '--git-common-dir')).trim();
    writeFileSync(join(dir, 'objects', 'info', 'alternates'), join(common, 'objects') + '\n');
    // a shallow reference has a cut history, the clone must have the same boundary
    if (existsSync(join(common, 'shallow'))) copyFileSync(join(common, 'shallow'), join(dir, 'shallow'));
  }
  await gitIn(dir)(
    '-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential',
    'fetch', '-q', '--no-tags', 'origin',
    `+refs/pull/${number}/head:refs/prreview/${number}/head`,
    `+refs/heads/${baseBranch}:refs/prreview/${number}/base`,
  );
  return dir;
}

export async function analyze(db, home, id, notify) {
  const set = (fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE review SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`).run(...Object.values(fields), id);
    notify(id);
  };
  try {
    const source = JSON.parse(db.prepare('SELECT source FROM review WHERE id = ?').get(id).source);
    let repoDir = source.dir, baseRef = source.base, headRef = source.head, github = null;
    let title = `${basename(source.dir ?? '')}: ${source.base}..${source.head}`;
    if (source.number) {
      set({ status: 'running', progress: 'GitHub data', error: null });
      github = await collectGithub(source.owner, source.repo, source.number);
      title = github.pr.title;
      set({ progress: 'git fetch', title });
      repoDir = await fetchPr(home, source, github.pr.base.ref);
      baseRef = `refs/prreview/${source.number}/base`;
      headRef = `refs/prreview/${source.number}/head`;
    }
    set({ status: 'running', progress: 'commits and files', error: null, title });
    const git = gitIn(repoDir);
    const data = await collectGit(git, baseRef, headRef);
    const prov = await provenance(git, data, (done, total) => {
      if (done % 10 === 0 || done === total) set({ progress: `line provenance ${done}/${total}` });
    });

    db.exec('BEGIN');
    db.prepare('DELETE FROM file WHERE review_id = ?').run(id);
    const insert = db.prepare('INSERT INTO file VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    for (const f of data.files) {
      insert.run(id, f.path, f.oldPath, f.status, f.additions, f.deletions, +f.binary, JSON.stringify(prov.get(f.path)));
    }
    db.exec('COMMIT');
    set({
      status: 'done', progress: null, repo_dir: repoDir, base: data.base, head: data.head,
      commits: JSON.stringify(data.commits), github: github && JSON.stringify(github),
    });
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK');
    set({ status: 'failed', progress: null, error: err.message });
  }
}
