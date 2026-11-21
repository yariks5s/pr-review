// stage 2: for each line of the final diff, the PR commit that added or deleted it
import { pool } from './git.mjs';

// entries of `git blame --incremental`: lines [final, final+n) come from line `orig` of `filename` in `sha`
async function blame(git, args) {
  const out = await git('blame', '--incremental', ...args);
  const entries = [], boundary = new Set();
  let cur = null;
  for (const line of out.split('\n')) {
    const m = /^([0-9a-f]{40}) (\d+) (\d+) (\d+)$/.exec(line);
    if (m) cur = { sha: m[1], orig: +m[2], final: +m[3], n: +m[4] };
    else if (line === 'boundary') boundary.add(cur.sha);
    else if (line.startsWith('filename ')) entries.push({ ...cur, filename: line.slice(9) });
  }
  return { entries, boundary };
}

const toRanges = (lineToSha) => {
  const ranges = [];
  for (const [line, sha] of [...lineToSha].sort((a, b) => a[0] - b[0])) {
    const last = ranges.at(-1);
    if (last && last[1] === line - 1 && last[2] === sha) last[1] = line;
    else ranges.push([line, line, sha]);
  }
  return ranges;
};

function makeContext(git) {
  const memo = (fn) => {
    const cache = new Map();
    return (...key) => {
      const k = key.join(' ');
      if (!cache.has(k)) cache.set(k, fn(...key));
      return cache.get(k);
    };
  };
  const list = async (...args) => (await git('rev-list', ...args)).split('\n').filter(Boolean);
  return {
    git,
    chain: memo((start, end) => list('--first-parent', '--reverse', `${start}..${end}`)),
    descendants: memo(async (x, end) => new Set(await list('--ancestry-path', `${x}..${end}`))),
    parents: memo(async (c) => (await git('rev-parse', `${c}^@`)).split('\n').filter(Boolean)),
    mergeBase: memo(async (a, b) => (await git('merge-base', a, b)).trim()),
  };
}

// lines of `path` at `head` that a commit in base..head added
async function added(ctx, base, head, path) {
  const { entries, boundary } = await blame(ctx.git, [`${base}..${head}`, '--', path]);
  const lines = new Map();
  for (const e of entries) {
    if (boundary.has(e.sha)) continue;
    for (let i = 0; i < e.n; i++) lines.set(e.final + i, e.sha);
  }
  return lines;
}

// lines of `path` at `start` that do not exist at `end` -> the commit on the first-parent chain that deleted them
async function deleted(ctx, start, end, path, wanted = null) {
  const { entries } = await blame(ctx.git, ['--reverse', `${start}..${end}`, '--', path]);
  const chain = await ctx.chain(start, end);
  const result = new Map();
  for (const e of entries) {
    if (e.sha === end) continue; // the lines exist at end
    const lines = Array.from({ length: e.n }, (_, i) => e.final + i).filter((l) => !wanted || wanted.has(l));
    if (!lines.length) continue;
    // e.sha is the last commit that has the lines, the next chain commit deleted them
    const desc = await ctx.descendants(e.sha, end);
    const deleter = chain.find((c) => desc.has(c));
    const [first, ...others] = await ctx.parents(deleter);
    const viaMergedSide = others.length > 0 && first !== e.sha && !desc.has(first);
    // the lines came through a merged parent: a commit before the merge may have deleted them
    const before = viaMergedSide ? await deletedBeforeMerge(ctx, first, e) : new Map();
    for (const l of lines) result.set(l, before.get(l - e.final) ?? deleter);
  }
  return result;
}

// offset in entry `e` -> the commit that deleted the line on the first-parent side of a merge
async function deletedBeforeMerge(ctx, firstParent, e) {
  const fork = await ctx.mergeBase(firstParent, e.sha);
  if (fork === e.sha) return new Map();
  // map the lines from e.sha back to the fork point
  const back = await blame(ctx.git, [`${fork}..${e.sha}`, '-L', `${e.orig},${e.orig + e.n - 1}`, '--', e.filename]);
  const result = new Map();
  const byFile = new Map(); // filename at fork -> [[fork line, offset]]
  for (const b of back.entries) {
    if (b.sha !== fork) continue; // added after the fork point, so only the merge can delete it
    for (let i = 0; i < b.n; i++) {
      if (!byFile.has(b.filename)) byFile.set(b.filename, []);
      byFile.get(b.filename).push([b.orig + i, b.final + i - e.orig]);
    }
  }
  for (const [filename, pairs] of byFile) {
    const sub = await deleted(ctx, fork, firstParent, filename, new Set(pairs.map((p) => p[0])));
    for (const [forkLine, offset] of pairs) if (sub.has(forkLine)) result.set(offset, sub.get(forkLine));
  }
  return result;
}

// Map path -> { additions: [[start, end, sha]], deletions: [[start, end, sha]] }
export async function provenance(git, { base, head, files }, onProgress = () => {}) {
  const ctx = makeContext(git);
  const out = new Map();
  let done = 0;
  await pool(files, 8, async (f) => {
    const additions = f.binary || f.status === 'D' ? new Map() : await added(ctx, base, head, f.path);
    const deletions = f.binary || f.status === 'A' ? new Map() : await deleted(ctx, base, head, f.oldPath ?? f.path);
    out.set(f.path, { additions: toRanges(additions), deletions: toRanges(deletions) });
    onProgress(++done, files.length);
  });
  return out;
}
