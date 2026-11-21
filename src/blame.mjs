// who wrote lines start..end of path at rev: [{sha, summary, author, date, lines, ranges, boundary}]
export async function blameCommits(git, rev, path, start, end) {
  const out = await git('blame', '--porcelain', '-L', `${start},${end}`, rev, '--', path);
  const commits = new Map();
  let cur = null;
  for (const line of out.split('\n')) {
    const m = /^([0-9a-f]{40}) \d+ (\d+)/.exec(line);
    if (m) {
      if (!commits.has(m[1])) commits.set(m[1], { sha: m[1], summary: '', author: '', date: '', lines: [], boundary: false });
      cur = commits.get(m[1]);
      cur.lines.push(+m[2]);
    } else if (!cur) continue;
    else if (line.startsWith('summary ')) cur.summary = line.slice(8);
    else if (line.startsWith('author ')) cur.author = line.slice(7);
    else if (line.startsWith('author-time ')) cur.date = new Date(+line.slice(12) * 1000).toISOString().slice(0, 10);
    else if (line === 'boundary') cur.boundary = true;
  }
  return [...commits.values()].map(({ lines, ...c }) => ({ ...c, lines: lines.length, ranges: toRanges(lines) }));
}

const toRanges = (lines) => {
  const out = [];
  for (const l of [...lines].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last && last[1] === l - 1) last[1] = l;
    else out.push([l, l]);
  }
  return out;
};
