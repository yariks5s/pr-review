// stage 1: collect the PR data from git and from GitHub
import { execFile } from 'node:child_process';

const sha = async (git, ref) => (await git('rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`)).trim();

// base is the merge base, so changes merged from the base branch never show as PR changes
export async function collectGit(git, baseRef, headRef) {
  const head = await sha(git, headRef);
  const base = (await git('merge-base', await sha(git, baseRef), head)).trim();
  const range = `${base}..${head}`;

  const firstParent = new Set((await git('rev-list', '--first-parent', range)).split('\n'));
  const log = await git('log', '--topo-order', '--reverse', '--format=%H%x00%P%x00%an%x00%aI%x00%s%x00%b%x01', range);
  const commits = [];
  for (const rec of log.split('\x01')) {
    if (!rec.trim()) continue;
    const [id, parents, author, date, subject, body] = rec.replace(/^\n/, '').split('\x00');
    const p = parents.split(' ').filter(Boolean);
    let baseMerge = p.length > 1;
    for (const other of p.slice(1)) {
      baseMerge &&= await git('merge-base', '--is-ancestor', other, base).then(() => true, () => false);
    }
    commits.push({ sha: id, parents: p, author, date, subject, body: body.trim(), firstParent: firstParent.has(id), baseMerge });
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

const gh = (...args) =>
  new Promise((resolve, reject) => {
    execFile('gh', args, { encoding: 'utf8', maxBuffer: 1 << 30 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`gh ${args.slice(0, 3).join(' ')} failed: ${stderr.trim() || err.message}`));
      else resolve(JSON.parse(stdout));
    });
  });

const THREADS = `query($owner:String!,$repo:String!,$number:Int!,$endCursor:String){repository(owner:$owner,name:$repo){pullRequest(number:$number){
  closingIssuesReferences(first:20){nodes{number title url}}
  reviewThreads(first:50,after:$endCursor){pageInfo{hasNextPage endCursor} nodes{isResolved isOutdated path line originalLine diffSide
    comments(first:50){nodes{author{login} body createdAt url originalCommit{oid} commit{oid}}}}}}}}`;

// raw GitHub data, stored as is; later stages select what they need
export async function collectGithub(owner, repo, number) {
  const api = `repos/${owner}/${repo}`;
  const pr = await gh('api', `${api}/pulls/${number}`);
  const pages = await gh('api', 'graphql', '--paginate', '--slurp', '-f', `query=${THREADS}`, '-F', `owner=${owner}`, '-F', `repo=${repo}`, '-F', `number=${number}`);
  const prNodes = pages.map((p) => p.data.repository.pullRequest);
  const flat = async (path) => (await gh('api', '--paginate', '--slurp', path)).flat();
  return {
    pr,
    issues: prNodes[0].closingIssuesReferences.nodes,
    threads: prNodes.flatMap((p) => p.reviewThreads.nodes),
    reviews: await flat(`${api}/pulls/${number}/reviews`),
    timeline: await flat(`${api}/issues/${number}/timeline`),
    // ponytail: checks of the current head only, add older heads when stage 6 needs them
    checks: (await gh('api', '--paginate', '--slurp', `${api}/commits/${pr.head.sha}/check-runs`)).flatMap((p) => p.check_runs),
  };
}
