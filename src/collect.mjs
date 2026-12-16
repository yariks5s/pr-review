// stage 1: collect the PR data from git and from GitHub
import { createHash } from 'node:crypto';
import { pool, run } from './git.mjs';

const sha = async (git, ref) => (await git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)).trim();

// base is the merge base, so changes merged from the base branch never show as PR changes
export async function collectGit(git, baseRef, headRef) {
  const head = await sha(git, headRef);
  const base = (await git('merge-base', await sha(git, baseRef), head)).trim();
  const range = `${base}..${head}`;

  const firstParent = new Set((await git('rev-list', '--first-parent', range)).split('\n'));
  const log = await git('log', '--topo-order', '--reverse', '--format=%H%x00%P%x00%an%x00%aI%x00%cI%x00%s%x00%b%x01', range);
  const commits = [];
  for (const rec of log.split('\x01')) {
    if (!rec.trim()) continue;
    const [id, parents, author, date, committed, subject, body] = rec.replace(/^\n/, '').split('\x00');
    const p = parents.split(' ').filter(Boolean);
    let baseMerge = p.length > 1;
    for (const other of p.slice(1)) {
      baseMerge &&= await git('merge-base', '--is-ancestor', other, base).then(() => true, () => false);
    }
    commits.push({ sha: id, parents: p, author, date, committed, subject, body: body.trim(), firstParent: firstParent.has(id), baseMerge });
  }

  // name-status: "M\0path\0" or "R066\0old\0new\0"; numstat: "1\t2\tpath\0" or "1\t2\t\0old\0new\0"
  const files = new Map();
  const ns = (await git('diff', '--name-status', '-z', '-M', base, head)).split('\0');
  for (let i = 0; i < ns.length - 1; ) {
    const status = ns[i++][0];
    const oldPath = status === 'R' || status === 'C' ? ns[i++] : null;
    const path = ns[i++];
    files.set(path, { path, oldPath: status === 'R' ? oldPath : null, status: status === 'C' ? 'A' : status, additions: 0, deletions: 0, binary: false });
  }
  const num = (await git('diff', '--numstat', '-z', '-M', base, head)).split('\0');
  for (let i = 0; i < num.length - 1; ) {
    const [add, del, name] = num[i++].split('\t');
    const path = name === '' ? (i++, num[i++]) : name;
    const f = files.get(path);
    if (add === '-') f.binary = true;
    else Object.assign(f, { additions: +add, deletions: +del });
  }
  return { base, head, commits, files: [...files.values()].sort((x, y) => (x.path < y.path ? -1 : 1)) };
}

// the hunks of one file in a unified diff with 3 context lines
export function parseHunks(path, patch) {
  const hunks = [];
  let cur = null, oldLeft = 0, newLeft = 0, oldNo = 0, newNo = 0;
  for (const line of patch.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (m) {
      cur = { path, oldStart: +m[1], oldLines: m[2] === undefined ? 1 : +m[2], newStart: +m[3], newLines: m[4] === undefined ? 1 : +m[4], header: m[5], lines: [], added: [], deleted: [] };
      [oldLeft, newLeft, oldNo, newNo] = [cur.oldLines, cur.newLines, cur.oldStart, cur.newStart];
      hunks.push(cur);
      continue;
    }
    if (!cur || (oldLeft === 0 && newLeft === 0)) continue;
    const kind = line[0];
    if (kind === ' ') { oldLeft--; newLeft--; oldNo++; newNo++; }
    else if (kind === '-') { cur.deleted.push(oldNo++); oldLeft--; }
    else if (kind === '+') { cur.added.push(newNo++); newLeft--; }
    else continue;
    cur.lines.push(line);
  }
  // the id comes from the content, so it stays the same after a push that does not change the hunk
  const seen = new Map();
  return hunks.map((h) => {
    const hash = createHash('sha1').update(`${path}\0${h.lines.join('\n')}`).digest('hex').slice(0, 16);
    const n = (seen.get(hash) ?? 0) + 1;
    seen.set(hash, n);
    return { ...h, id: `${path}#${hash.slice(0, 6)}${n > 1 ? `-${n}` : ''}`, hash };
  });
}

// path -> {hunks, patch}
export async function collectHunks(git, base, head, files) {
  const out = new Map();
  await pool(files, 8, async (f) => {
    const paths = f.oldPath ? [f.oldPath, f.path] : [f.path];
    const patch = f.binary ? '' : await git('diff', '-U3', '--no-color', '--no-ext-diff', '-M', base, head, '--', ...paths);
    out.set(f.path, { patch, hunks: parseHunks(f.path, patch) });
  });
  return out;
}

// code that one PR commit added and a later one deleted, so the final diff does not show it
export async function collectChurn(git, commits, head) {
  const chain = commits.filter((c) => c.firstParent && !c.baseMerge);
  const meaningful = (t) => t.length >= 6 && /[A-Za-z0-9]/.test(t);
  const added = new Map(); // "path\0text" -> sha
  const pairs = new Map(); // "path\0added\0deleted" -> {path, added_in, deleted_in, lines}
  const finalText = new Map();
  const inFinal = async (path, text) => {
    if (!finalText.has(path)) {
      const body = await git('show', `${head}:${path}`).catch(() => '');
      finalText.set(path, new Set(body.split('\n').map((l) => l.trim())));
    }
    return finalText.get(path).has(text);
  };
  // ponytail: line text matching, a moved or repeated line can pair wrongly
  for (const c of chain) {
    const patch = await git('show', '--format=', '-U0', '--no-color', '--no-ext-diff', c.sha);
    let path = null, header = false;
    for (const line of patch.split('\n')) {
      if (line.startsWith('diff --git ')) { header = true; continue; }
      if (line.startsWith('@@')) { header = false; continue; }
      if (header) {
        if (line.startsWith('+++ ') && line !== '+++ /dev/null') path = line.slice(6);
        else if (line.startsWith('--- ') && line !== '--- /dev/null') path = line.slice(6);
        continue;
      }
      const text = line.slice(1).trim();
      if (!path || !meaningful(text)) continue;
      const key = `${path}\0${text}`;
      if (line[0] === '+') added.set(key, c.sha);
      else if (line[0] === '-' && added.has(key) && added.get(key) !== c.sha && !(await inFinal(path, text))) {
        const pk = `${path}\0${added.get(key)}\0${c.sha}`;
        if (!pairs.has(pk)) pairs.set(pk, { path, added_in: added.get(key), deleted_in: c.sha, lines: [] });
        pairs.get(pk).lines.push(text);
        added.delete(key);
      }
    }
  }
  return [...pairs.values()].map((p) => ({ ...p, count: p.lines.length, lines: p.lines.slice(0, 5) }));
}

const ghJson = async (bin, args) => JSON.parse((await run(bin, args)).stdout);

const QUERY = `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){
  closingIssuesReferences(first:20){nodes{number title body url}}
  timelineItems(first:100,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{... on HeadRefForcePushedEvent{createdAt actor{login} beforeCommit{oid} afterCommit{oid}}}}
  reviewThreads(first:50,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{id isResolved isOutdated path line originalLine startLine diffSide
    comments(first:50){nodes{author{login} body bodyHTML createdAt url originalCommit{oid} commit{oid}}}}}}}}`;

export async function collectGithub(bin, owner, repo, number) {
  const api = `repos/${owner}/${repo}`;
  const pr = await ghJson(bin, ['api', `${api}/pulls/${number}`]);
  const pages = await ghJson(bin, ['api', 'graphql', '--paginate', '--slurp', '-f', `query=${QUERY}`, '-F', `owner=${owner}`, '-F', `repo=${repo}`, '-F', `number=${number}`]);
  const nodes = pages.map((p) => p.data.repository.pullRequest);
  const all = async (path) => (await ghJson(bin, ['api', '--paginate', '--slurp', path])).flat();
  return {
    viewer: (await ghJson(bin, ['api', 'user'])).login,
    pr: {
      number, url: pr.html_url, title: pr.title, body: pr.body ?? '', author: pr.user.login, state: pr.state, draft: pr.draft,
      labels: pr.labels.map((l) => l.name), base: pr.base.ref, head: pr.head.sha, created_at: pr.created_at,
    },
    issues: nodes[0].closingIssuesReferences.nodes,
    forcePushes: nodes[0].timelineItems.nodes.map((n) => ({ at: n.createdAt, actor: n.actor?.login, before: n.beforeCommit?.oid, after: n.afterCommit?.oid })),
    threads: nodes.flatMap((p) => p.reviewThreads.nodes).map((t) => ({
      id: t.id, resolved: t.isResolved, outdated: t.isOutdated, path: t.path, line: t.line, originalLine: t.originalLine, startLine: t.startLine, side: t.diffSide,
      comments: t.comments.nodes.map((c) => ({ author: c.author?.login, body: c.body, html: c.bodyHTML, at: c.createdAt, url: c.url, commit: c.originalCommit?.oid })),
    })),
    reviews: (await all(`${api}/pulls/${number}/reviews`)).map((r) => ({ id: r.id, author: r.user?.login, state: r.state, body: r.body, at: r.submitted_at, commit: r.commit_id, url: r.html_url })),
    comments: (await all(`${api}/issues/${number}/comments`)).map((c) => ({ author: c.user?.login, body: c.body, at: c.created_at, url: c.html_url })),
  };
}

// failed checks of the newest heads
export async function collectCi(bin, owner, repo, commits) {
  // ponytail: the 20 newest first-parent commits, older heads rarely matter for the review
  const heads = commits.filter((c) => c.firstParent).slice(-20);
  return pool(heads, 4, async (c) => {
    const api = `repos/${owner}/${repo}/commits/${c.sha}`;
    const checks = (await ghJson(bin, ['api', '--paginate', '--slurp', `${api}/check-runs?per_page=100`])).flatMap((p) => p.check_runs);
    const statuses = (await ghJson(bin, ['api', `${api}/status`])).statuses ?? [];
    const runs = [
      ...checks.map((r) => ({ name: r.name, result: r.conclusion ?? r.status, url: r.html_url })),
      ...statuses.map((s) => ({ name: s.context, result: s.state, url: s.target_url })),
    ];
    const bad = new Set(['failure', 'error', 'timed_out', 'cancelled', 'action_required']);
    return { sha: c.sha, total: runs.length, failed: runs.filter((r) => bad.has(r.result)) };
  });
}
