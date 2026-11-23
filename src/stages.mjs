// the 13 analysis stages; each run(ctx) returns the stage output
import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { gitIn, pool, run } from './git.mjs';
import { collectChurn, collectCi, collectGit, collectGithub, collectHunks } from './collect.mjs';
import { prepareGithub, prepareLocal } from './repo.mjs';
import { provenance } from './provenance.mjs';
import { blastRadius, isTest } from './blast.mjs';
import { filterEvidence } from './evidence.mjs';
import { SCHEMAS } from './schema.mjs';

export const FOCUS = [
  'Logic and edge cases.',
  'Concurrency.',
  'Errors, exceptions and resource leaks.',
  'Compatibility and upgrades.',
  'Test quality: tests that cannot fail, or tests that do not check the fix.',
];

const chunk = (items, size) => Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size));
const hunkLine = (h) => `${h.id}  +${h.added.length} -${h.deleted.length}`;
const textFiles = (ctx) => ctx.files.filter((f) => !f.binary);

// unit_id -> unit, hunk id -> unit
function unitIndex(units) {
  const byHunk = new Map();
  for (const u of units ?? []) for (const h of u.hunks) byHunk.set(h, u);
  return byHunk;
}

// commits after the first comment of a thread that changed lines near it
function respondsToReview(ctx, unit, hunksById) {
  const prov = ctx.provenance;
  const commitAt = new Map(ctx.review.commits.map((c) => [c.sha, c.committed ?? c.date]));
  const out = [];
  for (const t of ctx.review.github?.threads ?? []) {
    const line = t.line ?? t.originalLine;
    const first = t.comments[0];
    if (!line || !first) continue;
    const near = unit.hunks.map((id) => hunksById.get(id)).filter((h) => h && h.path === t.path && line >= h.newStart - 3 && line <= h.newStart + h.newLines + 3);
    if (!near.length) continue;
    const shas = new Set();
    for (const h of near) for (const [start, end, sha] of prov[h.path]?.additions ?? []) if (h.added.some((l) => l >= start && l <= end)) shas.add(sha);
    if ([...shas].some((s) => commitAt.get(s) > first.at)) out.push(first.url);
  }
  return out;
}

export const STAGES = {
  collect: {
    n: 1, needs: [], uses: [], agent: false,
    async run(ctx) {
      const { source } = ctx.review;
      const gh = ctx.config.gh.bin;
      let github = null, repo;
      if (source.number) {
        ctx.progress('GitHub data');
        github = await collectGithub(gh, source.owner, source.repo, source.number);
        ctx.progress('git fetch');
        repo = await prepareGithub(ctx.home, ctx.config, source, github.pr.base);
      } else {
        repo = await prepareLocal(ctx.home, source);
      }
      ctx.progress('commits and files');
      const git = gitIn(repo.repoDir);
      const data = await collectGit(git, repo.baseRef, repo.headRef);
      const hunks = await collectHunks(git, data.base, data.head, data.files);
      const churn = await collectChurn(git, data.commits, data.head);
      const ci = github ? await collectCi(gh, source.owner, source.repo, data.commits) : [];
      const title = github?.pr.title ?? `${basename(source.dir)}: ${source.base}..${source.head}`;
      await ctx.saveCollected({ repo, data, hunks, github, extra: { churn, ci }, title });
      return { base: data.base, head: data.head, commits: data.commits.length, files: data.files.length, hunks: [...hunks.values()].reduce((n, h) => n + h.hunks.length, 0) };
    },
  },

  provenance: {
    n: 2, needs: ['collect'], uses: [], agent: false,
    async run(ctx) {
      const prov = await provenance(ctx.git, { base: ctx.review.base, head: ctx.review.head, files: ctx.files }, (done, total) => {
        if (done % 10 === 0 || done === total) ctx.progress(`line provenance ${done}/${total}`);
      });
      return Object.fromEntries(prov);
    },
  },

  files: {
    n: 3, needs: ['provenance'], uses: [], agent: true,
    async run(ctx) {
      const files = textFiles(ctx);
      const parts = await pool(chunk(files, 25), ctx.config.max_parallel_agents, async (part) => {
        const list = part.map((f) => `${f.path}  ${f.status}  +${f.additions} -${f.deletions}  ${f.hunks.map((h) => h.id).join(' ')}`).join('\n');
        const res = await ctx.agent({
          prompt: ctx.prompt('files', { files: list }),
          schema: SCHEMAS.files,
          cacheKey: ['files', ctx.review.github?.pr.title, part.map((f) => [f.path, f.hunks.map((h) => h.hash)])],
        });
        const wanted = new Set(part.map((f) => f.path));
        return res.output.files.filter((x) => wanted.has(x.path));
      });
      return { files: parts.flat() };
    },
  },

  units: {
    n: 4, needs: ['provenance'], uses: [], agent: true,
    async run(ctx) {
      const hunks = textFiles(ctx).flatMap((f) => f.hunks);
      const byId = new Map(hunks.map((h) => [h.id, h]));
      // after a push: the units of the older head keep their hunks that did not change, and the model places only the new hunks
      const prev = ctx.previous('units');
      const units = (prev?.units ?? []).map((u) => ({ ...u }));
      const dropped = (prev?.dropped_evidence ?? []).filter((d) => units.some((u) => u.unit_id === d.unit_id));
      const seen = new Set(units.flatMap((u) => u.hunks));
      const fresh = hunks.filter((h) => !seen.has(h.id));
      let cards = [];
      if (!units.length) cards = (await ctx.agent({ prompt: ctx.prompt('units', { hunk_count: hunks.length }), schema: SCHEMAS.units })).output.units;
      else if (fresh.length) {
        const list = units.map((u) => `${u.unit_id}  ${u.title}: ${u.what}`).join('\n');
        cards = (await ctx.agent({ prompt: ctx.prompt('units-update', { units: list, hunks: fresh.map(hunkLine).join('\n'), hunk_count: fresh.length }), schema: SCHEMAS.units })).output.units;
      }
      const old = new Set(units.map((u) => u.unit_id));
      // the number of the last unit, also of the units that a push removed, so that an id is never used again
      const num = (u) => +/^U(\d+)$/.exec(u.unit_id)?.[1] || 0;
      let next = Math.max(prev?.last_unit ?? 0, ...units.map(num));
      for (const u of cards) {
        const own = u.hunks.filter((id) => byId.has(id) && !seen.has(id));
        own.forEach((id) => seen.add(id));
        if (!own.length) continue;
        // a new unit of an update must not take the id of an old one
        const unit_id = !old.size || old.has(u.unit_id) ? u.unit_id : `U${++next}`;
        const { kept, dropped: bad } = await filterEvidence(ctx.sources(), u.evidence);
        dropped.push(...bad.map((b) => ({ unit_id, ...b })));
        // a "stated" motivation needs a quote of the author that passes the check
        const authorQuote = kept.some((e) => e.type !== 'code');
        const why_source = u.why_source === 'stated' && !authorQuote ? (u.why ? 'inferred' : 'unknown') : u.why_source;
        const card = { ...u, unit_id, evidence: kept, why_source, downgraded: why_source !== u.why_source };
        const i = units.findIndex((x) => x.unit_id === unit_id);
        if (i >= 0) units[i] = { ...card, hunks: [...units[i].hunks, ...own] };
        else units.push({ ...card, hunks: own });
      }
      const missing = hunks.filter((h) => !seen.has(h.id)).map((h) => h.id);
      if (missing.length) {
        const rest = units.find((u) => u.unit_id === 'U-rest');
        if (rest) rest.hunks = [...rest.hunks, ...missing];
        else units.push({
          unit_id: 'U-rest', title: 'Hunks that the model did not group', what: 'The model did not put these hunks in a unit.',
          why: null, why_source: 'unknown', evidence: [], kind: 'logic', hunks: missing, questions_for_author: [], downgraded: false,
        });
      }
      for (const u of units) u.responds_to_review = respondsToReview(ctx, u, byId);
      return { units, dropped_evidence: dropped, last_unit: Math.max(next, ...units.map(num)) };
    },
  },

  story: {
    n: 5, needs: ['units'], uses: [], agent: true,
    async run(ctx) {
      const units = ctx.output('units').units;
      const ids = new Set(units.map((u) => u.unit_id));
      // after a push with no new unit, the steps stay as the reviewer knows them
      const prev = ctx.previous('story');
      const kept = prev && units.every((u) => prev.steps.some((x) => x.units.includes(u.unit_id)));
      const res = kept ? { output: prev } : await ctx.agent({ prompt: ctx.prompt('story', {}), schema: SCHEMAS.story });
      const placed = new Set();
      const steps = [];
      for (const s of res.output.steps) {
        const own = s.units.filter((id) => ids.has(id) && !placed.has(id));
        own.forEach((id) => placed.add(id));
        if (own.length) steps.push({ ...s, units: own, mechanical: own.every((id) => ['rename_or_move', 'formatting', 'generated'].includes(units.find((u) => u.unit_id === id).kind)) });
      }
      const rest = units.filter((u) => !placed.has(u.unit_id)).map((u) => u.unit_id);
      if (rest.length) steps.push({ title: 'Other changes', explanation: 'The story does not mention these units.', units: rest, mechanical: false });
      return { steps };
    },
  },

  history: {
    n: 6, needs: ['provenance'], uses: [], agent: true,
    async run(ctx) {
      const res = await ctx.agent({ prompt: ctx.prompt('history', {}), schema: SCHEMAS.history });
      const sources = ctx.sources();
      const story = [];
      for (const item of res.output.story) {
        const refs = [];
        for (const r of item.refs) if (await sources.exists(r, ctx.review.extra)) refs.push(r);
        story.push({ ...item, refs, unverified: refs.length === 0 });
      }
      return { story };
    },
  },

  risk: {
    n: 7, needs: ['provenance'], uses: ['units'], agent: true,
    async run(ctx) {
      const byHunk = unitIndex(ctx.output('units')?.units);
      const signal = (re, h) => h.lines.some((l) => l[0] !== ' ' && re.test(l));
      const signals = (f, h) => [
        isTest(f.path) && h.deleted.length ? 'deleted test lines' : null,
        byHunk.get(h.id)?.why_source === 'unknown' && h.added.length + h.deleted.length > 10 ? 'large change with an unknown motivation' : null,
        signal(/\b(mutex|lock_guard|unique_lock|scoped_lock|shared_mutex|atomic|condition_variable|std::thread|semaphore)\b/i, h) ? 'concurrency' : null,
        signal(/\b(catch|throw|try|exception|ErrorCodes::|rollback)\b/i, h) ? 'error handling' : null,
        signal(/\b(serialize|deserialize|Serialization|writeBinary|readBinary|format_version)\b/, h) ? 'serialization' : null,
      ].filter(Boolean);
      const files = textFiles(ctx);
      const parts = await pool(chunk(files, 25), ctx.config.max_parallel_agents, async (part) => {
        const list = part.flatMap((f) => f.hunks.map((h) => `${hunkLine(h)}  ${signals(f, h).join(', ') || '-'}`)).join('\n');
        if (!list) return [];
        const res = await ctx.agent({
          prompt: ctx.prompt('risk', { hunks: list }),
          schema: SCHEMAS.risk,
          cacheKey: ['risk', part.map((f) => [f.path, f.hunks.map((h) => [h.hash, byHunk.get(h.id)?.why_source])])],
        });
        const wanted = new Map(part.flatMap((f) => f.hunks.map((h) => [h.id, signals(f, h)])));
        return res.output.hunks.filter((x) => wanted.has(x.hunk_id)).map((x) => ({ ...x, score: Math.max(0, Math.min(100, x.score)), signals: wanted.get(x.hunk_id) }));
      });
      const hunks = parts.flat();
      const filesScore = {};
      for (const h of hunks) {
        const path = h.hunk_id.slice(0, h.hunk_id.lastIndexOf('#'));
        filesScore[path] = Math.max(filesScore[path] ?? 0, h.score);
      }
      return { hunks, files: filesScore };
    },
  },

  blast: {
    n: 8, needs: ['provenance'], uses: [], agent: false,
    run: (ctx) => blastRadius(ctx.git, ctx.review.head, textFiles(ctx)),
  },

  scope: {
    n: 9, needs: ['units'], uses: [], agent: true,
    async run(ctx) {
      const units = ctx.output('units').units;
      const unexplained = units.filter((u) => u.why_source === 'unknown').map((u) => u.unit_id);
      const pr = ctx.review.github?.pr;
      if (!pr) return { unexplained, not_mentioned: [], unrelated: [], note: 'A local review has no PR description.' };
      const list = units.map((u) => `${u.unit_id}  ${u.kind}  ${u.title}: ${u.what}`).join('\n');
      const res = await ctx.agent({ prompt: ctx.prompt('scope', { title: pr.title, body: pr.body || '(empty)', units: list }), schema: SCHEMAS.scope, tools: 'none' });
      const ids = new Set(units.map((u) => u.unit_id));
      return {
        unexplained,
        not_mentioned: res.output.not_mentioned.filter((x) => ids.has(x.unit_id)),
        unrelated: res.output.unrelated.filter((x) => ids.has(x.unit_id)),
      };
    },
  },

  checklist: {
    n: 10, needs: ['provenance'], uses: [], agent: true,
    async run(ctx) {
      const source = ctx.config.checklists[ctx.repoName] ?? ctx.config.checklists['*'];
      if (!source) return { items: [], note: `No checklist is configured for ${ctx.repoName}.` };
      const items = Array.isArray(source) ? source : JSON.parse(readFileSync(source, 'utf8'));
      const res = await ctx.agent({ prompt: ctx.prompt('checklist', { items: items.map((t) => `- ${t}`).join('\n') }), schema: SCHEMAS.checklist });
      const out = [];
      for (const item of res.output.items) {
        const { kept, dropped } = await filterEvidence(ctx.sources(), item.evidence);
        out.push({ ...item, evidence: kept, dropped_evidence: dropped });
      }
      return { items: out };
    },
  },

  codex: {
    n: 11, needs: ['provenance'], uses: ['units'], agent: true,
    async run(ctx) {
      const worktree = await ctx.worktree();
      const rel = ctx.config.review_rules[ctx.repoName];
      const rules = rel && existsSync(join(worktree, rel)) ? `The review rules of the repository are in ${join(worktree, rel)}. Read them and apply them.\n` : '';
      const focus = ctx.entry.focus ?? FOCUS;
      const groups = ctx.config.codex.split_focus ? focus.map((f) => [f]) : [focus];
      const runs = await pool(groups, ctx.config.max_parallel_agents, async (g, i) => {
        const res = await ctx.agent({ prompt: ctx.prompt('codex', { rules, focus: g.map((f) => `- ${f}`).join('\n') }), schema: SCHEMAS.codex });
        return { ...res.output, session: res.sessionId, prefix: groups.length > 1 ? `${i + 1}.` : '' };
      });
      return checkFindings(ctx, worktree, runs);
    },
  },

  verify: {
    n: 12, needs: ['codex'], uses: [], agent: true,
    async run(ctx) {
      const { findings } = ctx.output('codex');
      const results = await pool(findings, ctx.config.max_parallel_agents, async (f) => {
        const { id, session, fix_applies, fix_error, dropped_steps, ...claim } = f;
        const blobs = await Promise.all([...new Set(f.walkthrough.map((s) => s.file))].map((p) => ctx.git('rev-parse', `${ctx.review.head}:${p}`).catch(() => '')));
        const res = await ctx.agent({
          prompt: ctx.prompt('verify', { finding: JSON.stringify(claim, null, 1) }),
          schema: SCHEMAS.verify,
          cacheKey: ['verify', claim, blobs],
        });
        return { finding_id: id, ...res.output };
      });
      return { results };
    },
  },

  summary: {
    n: 13, needs: ['provenance'], uses: ['files', 'units', 'story', 'history', 'risk', 'blast', 'scope', 'checklist', 'codex', 'verify'], agent: true,
    async run(ctx) {
      const stages = STAGES.summary.uses.filter((s) => ctx.output(s)).map((s) => `stage-${s}.json`);
      const res = await ctx.agent({ prompt: ctx.prompt('summary', { stages: stages.join(', ') || 'none' }), schema: SCHEMAS.summary });
      return res.output;
    },
  },
};

// checks the paths, lines and patches of the Codex findings
async function checkFindings(ctx, worktree, runs) {
  const head = ctx.review.head;
  const lineCount = new Map();
  const lines = async (file) => {
    if (!lineCount.has(file)) lineCount.set(file, ctx.git('show', `${head}:${file}`).then((t) => t.split('\n').length, () => 0));
    return lineCount.get(file);
  };
  const valid = async (file, range) => {
    const n = await lines(file);
    return n > 0 && range.length >= 1 && range[0] >= 1 && range[0] <= n && (range[1] ?? range[0]) >= range[0];
  };
  const commitOf = (file, line) => (ctx.provenance[file]?.additions ?? []).find(([s, e]) => line >= s && line <= e)?.[2] ?? null;

  const findings = [];
  for (const r of runs) {
    for (const f of r.findings) {
      const walkthrough = [];
      let dropped = 0;
      for (const s of f.walkthrough) {
        if (await valid(s.file, s.lines)) walkthrough.push({ ...s, commit: s.commit ?? commitOf(s.file, s.lines[0]) });
        else dropped++;
      }
      let fix_applies = false, fix_error = null;
      if (f.fix.patch.trim()) {
        const patch = f.fix.patch.endsWith('\n') ? f.fix.patch : f.fix.patch + '\n';
        const res = await run('git', ['apply', '--check', '-'], { cwd: worktree, input: patch, allowFail: true });
        fix_applies = res.code === 0;
        fix_error = fix_applies ? null : res.stderr.trim().slice(0, 500);
      }
      const last = walkthrough.at(-1);
      const dup = last && findings.find((g) => g.walkthrough.at(-1)?.file === last.file && Math.abs(g.walkthrough.at(-1).lines[0] - last.lines[0]) <= 5);
      if (dup) continue;
      findings.push({ ...f, walkthrough, dropped_steps: dropped, fix_applies, fix_error, session: r.session });
    }
  }
  findings.forEach((f, i) => (f.id = `F${i + 1}`));
  const related = [];
  for (const r of runs) for (const x of r.related_code) if (await valid(x.file, x.lines)) related.push(x);
  return { findings, related_code: related, sessions: runs.map((r) => r.session) };
}
