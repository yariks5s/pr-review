// runs the stages of a pipeline as a graph, with a cache and a record for each stage
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP, loadConfig, loadPipelines } from './config.mjs';
import { Cancelled, gitIn } from './git.mjs';
import { json, now } from './db.mjs';
import { ensureCommit, ensureWorktree } from './repo.mjs';
import { makeSources } from './evidence.mjs';
import { runAgent } from './agents.mjs';
import { writeBundle, writeStageOutput } from './bundle.mjs';
import { STAGES } from './stages.mjs';
import { applyAnchors, planAnchors } from './anchors.mjs';

const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const DONE = ['done', 'cached'];

export function stageSettings(config, name) {
  const s = config.stages[name] ?? {};
  const backend = s.backend ?? (name === 'codex' ? 'codex' : config.backend);
  const b = config[backend];
  return { backend, bin: b.bin, model: s.model ?? b.models?.[name] ?? b.model, effort: s.effort ?? b.effort, timeoutMs: (s.timeout_min ?? b.timeout_min) * 60000 };
}

function renderPrompt(file, vars) {
  return readFileSync(file, 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));
}

class Semaphore {
  constructor(n) { this.n = n; this.waiting = []; }
  async acquire() {
    if (this.n > 0) return void this.n--;
    await new Promise((r) => this.waiting.push(r));
  }
  release() {
    const next = this.waiting.shift();
    if (next) next(); else this.n++;
  }
}

// the review row with parsed JSON columns, and its files
export function loadReview(db, id) {
  const r = db.prepare('SELECT * FROM review WHERE id = ?').get(id);
  if (!r) return null;
  const review = { ...r, source: json(r.source), commits: json(r.commits, []), github: json(r.github), extra: json(r.extra, {}) };
  const files = db.prepare('SELECT * FROM file WHERE review_id = ? ORDER BY path').all(id).map((f) => ({
    path: f.path, oldPath: f.old_path, status: f.status, additions: f.additions, deletions: f.deletions, binary: !!f.is_binary, hunks: json(f.hunks),
  }));
  return { review, files };
}

const NEWEST = `SELECT stage, output, head FROM stage_run WHERE id IN (SELECT MAX(id) FROM stage_run WHERE review_id = ? AND status IN ('done', 'cached') GROUP BY stage)`;

// stage -> output of the newest successful run; an output of an older head loses the hunks that the diff does not have now
// the line provenance of an older head points at wrong lines, so it is left out
export function latestOutputs(db, reviewId) {
  const head = db.prepare('SELECT head FROM review WHERE id = ?').get(reviewId)?.head;
  const rows = db.prepare(NEWEST).all(reviewId).filter((r) => !(r.stage === 'provenance' && r.head && r.head !== head));
  const out = Object.fromEntries(rows.map((r) => [r.stage, json(r.output)]));
  return fitToDiff(out, new Set(db.prepare('SELECT hunks FROM file WHERE review_id = ?').all(reviewId).flatMap((f) => json(f.hunks).map((h) => h.id))));
}

// stage -> the head of its newest successful output
export const outputHeads = (db, reviewId) => Object.fromEntries(db.prepare(NEWEST).all(reviewId).map((r) => [r.stage, r.head]));

// the outputs with only the hunks in `ids`, and the units and steps that still have hunks
export function fitToDiff(out, ids) {
  const r = { ...out };
  if (r.units) {
    const units = r.units.units.map((u) => ({ ...u, hunks: u.hunks.filter((h) => ids.has(h)) })).filter((u) => u.hunks.length);
    const has = new Set(units.map((u) => u.unit_id));
    r.units = { ...r.units, units };
    if (r.story) r.story = { ...r.story, steps: r.story.steps.map((s) => ({ ...s, units: s.units.filter((u) => has.has(u)) })).filter((s) => s.units.length) };
    if (r.scope) r.scope = { ...r.scope, not_mentioned: r.scope.not_mentioned.filter((x) => has.has(x.unit_id)), unrelated: r.scope.unrelated.filter((x) => has.has(x.unit_id)) };
  }
  if (r.risk) r.risk = { ...r.risk, hunks: r.risk.hunks.filter((x) => ids.has(x.hunk_id)) };
  if (r.summary) r.summary = { ...r.summary, top_risks: r.summary.top_risks.map((x) => ({ ...x, hunks: x.hunks.filter((h) => ids.has(h)) })) };
  return r;
}

export const repoName = (review) => (review.source.number ? `${review.source.owner}/${review.source.repo}` : `local:${review.source.dir}`);

export class Pipelines {
  constructor({ db, home, notify }) {
    Object.assign(this, { db, home, notify });
    this.queue = Promise.resolve();
    this.controllers = new Map();
  }

  bundleDir(reviewId) {
    return join(this.home, 'bundles', String(reviewId));
  }

  // writes the bundle from the stored data; `include(stage)` selects the stage outputs; returns the bundle path
  writeBundle(reviewId, include = () => true) {
    const { review, files } = loadReview(this.db, reviewId);
    const { provenance, collect, ...rest } = latestOutputs(this.db, reviewId);
    const outputs = Object.fromEntries(Object.entries(rest).filter(([stage]) => include(stage)));
    writeBundle(this.bundleDir(reviewId), { review, files, provenance, outputs });
    return this.bundleDir(reviewId);
  }

  setReview(id, fields) {
    const keys = Object.keys(fields);
    this.db.prepare(`UPDATE review SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...Object.values(fields), now(), id);
    this.notify({ type: 'review', id });
  }

  enqueue(reviewId, opts = {}) {
    this.setReview(reviewId, { status: 'queued', progress: null, error: null });
    const job = this.queue.then(() => this.execute(reviewId, opts)).catch((err) => {
      this.controllers.delete(reviewId);
      this.setReview(reviewId, { status: 'failed', progress: null, error: `pipeline: ${err.stack ?? err.message}` });
    });
    this.queue = job;
    return job;
  }

  cancel(reviewId) {
    this.controllers.get(reviewId)?.abort();
  }

  async execute(reviewId, { pipeline = 'full', only = null, force = false }) {
    const db = this.db;
    const config = loadConfig(this.home);
    const pipelines = loadPipelines(config);
    let entries;
    if (only) {
      if (!STAGES[only]) throw new Error(`no such stage: ${only}`);
      entries = [pipelines[pipeline]?.find((e) => e.stage === only) ?? { stage: only }];
    } else {
      entries = pipelines[pipeline];
      if (!entries) return this.setReview(reviewId, { status: 'failed', error: `no such pipeline: ${pipeline}` });
    }
    const controller = new AbortController();
    this.controllers.set(reviewId, controller);
    const runId = Number(db.prepare('INSERT INTO pipeline_run (review_id, pipeline, status, started_at) VALUES (?, ?, ?, ?)').run(reviewId, only ? `${pipeline}:${only}` : pipeline, 'running', now()).lastInsertRowid);
    const rowOf = {};
    for (const e of entries) rowOf[e.stage] = Number(db.prepare("INSERT INTO stage_run (run_id, review_id, stage, status) VALUES (?, ?, ?, 'pending')").run(runId, reviewId, e.stage).lastInsertRowid);
    this.setReview(reviewId, { status: 'running', progress: 'starting', error: null });

    const inRun = new Set(entries.map((e) => e.stage));
    const results = {}; // stage -> {status, output}
    const promises = {};
    const semaphore = new Semaphore(config.max_parallel_agents);
    let state = loadReview(db, reviewId);
    let worktree = null, bundle = null;
    const running = new Set();
    const showProgress = (text) => this.setReview(reviewId, { progress: text ?? ([...running].join(', ') || 'finishing') });

    const output = (name) => (results[name] ? (DONE.includes(results[name].status) ? results[name].output : null) : latestOutputs(db, reviewId)[name] ?? null);

    const updateRow = (name, fields) => {
      const keys = Object.keys(fields);
      db.prepare(`UPDATE stage_run SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...Object.values(fields), rowOf[name]);
      this.notify({ type: 'stage', reviewId, stage: name, id: rowOf[name], status: fields.status });
    };

    const runOne = async (entry) => {
      const name = entry.stage;
      const def = STAGES[name];
      // wait for the stages of this run that this stage needs or uses
      await Promise.all([...def.needs, ...def.uses].filter((d) => inRun.has(d)).map((d) => promises[d]));
      if (controller.signal.aborted) return (results[name] = { status: 'cancelled' }), updateRow(name, { status: 'cancelled' });
      const missing = def.needs.filter((d) => (d === 'collect' ? !(inRun.has('collect') ? DONE.includes(results.collect?.status) : state.review.head) : !output(d)));
      if (missing.length) {
        results[name] = { status: 'skipped' };
        return updateRow(name, { status: 'skipped', error: `needs ${missing.join(', ')}` });
      }

      const settings = def.agent ? stageSettings(config, name) : { backend: 'none' };
      const promptFile = def.agent ? entry.prompt ?? join(APP, 'prompts', `${name}.md`) : null;
      const inputHash = name === 'collect' ? null : hash({
        name, base: state.review.base, head: state.review.head, entry, settings: { ...settings, bin: undefined },
        prompt: promptFile && existsSync(promptFile) ? readFileSync(promptFile, 'utf8') : null,
        system: def.agent ? readFileSync(join(APP, 'prompts', 'system.md'), 'utf8') : null,
        inputs: [...def.needs, ...def.uses].filter((d) => d !== 'collect').map((d) => [d, output(d) && hash(output(d))]),
        // outputs refer to hunks by id, so a cached output must have the same ids
        files: state.files.map((f) => [f.path, f.hunks.map((h) => [h.id, h.hash])]),
      });
      running.add(name);
      updateRow(name, { status: 'running', started_at: now(), backend: settings.backend, model: settings.model ?? null, input_hash: inputHash });
      showProgress();

      const prev = !force && inputHash && db.prepare(`SELECT output FROM stage_run WHERE review_id = ? AND stage = ? AND input_hash = ? AND status IN ('done', 'cached') ORDER BY id DESC LIMIT 1`).get(reviewId, name, inputHash);
      if (prev) {
        results[name] = { status: 'cached', output: json(prev.output) };
        updateRow(name, { status: 'cached', output: prev.output, finished_at: now(), head: state.review.head });
      } else {
        const usage = { calls: 0, tokens_in: 0, tokens_out: 0, cost_usd: null };
        const trace = { messages: [], reads: [], commands: [] };
        const eventsPath = join(this.home, 'events', String(reviewId), `${rowOf[name]}.jsonl`);
        const ctx = {
          home: this.home, config, entry, signal: controller.signal, repoName: repoName(state.review),
          get review() { return state.review; },
          get files() { return state.files; },
          get git() { return gitIn(state.review.repo_dir); },
          get provenance() { return output('provenance') ?? {}; },
          output,
          // the output of an older head, for a stage that updates it; a forced run starts again
          previous: (stage) => {
            const head = outputHeads(db, reviewId)[stage];
            return !force && head && head !== state.review.head ? latestOutputs(db, reviewId)[stage] ?? null : null;
          },
          progress: (text) => showProgress(`${name}: ${text}`),
          saveCollected: async (data) => {
            await this.saveCollected(reviewId, data);
            state = loadReview(db, reviewId);
          },
          worktree: () => (worktree ??= ensureWorktree(db, this.home, config, state.review)),
          sources: () => (ctx._sources ??= makeSources({
            commits: state.review.commits, github: state.review.github,
            readFile: (p) => ctx.git('show', `${state.review.head}:${p}`).catch(() => ctx.git('show', `${state.review.base}:${p}`).catch(() => null)),
          })),
          prompt: (template, vars) => {
            const all = { bundle: this.bundleDir(reviewId), ...vars };
            const file = template === name ? promptFile : join(APP, 'prompts', `${template}.md`);
            return { system: renderPrompt(join(APP, 'prompts', 'system.md'), all), text: renderPrompt(file, all) };
          },
          agent: async ({ prompt, schema, tools = 'read', cacheKey = null }) => {
            const key = cacheKey && hash([cacheKey, settings.backend, settings.model, settings.effort, prompt, schema]);
            const hit = key && !force && db.prepare('SELECT output FROM llm_cache WHERE key = ?').get(key);
            if (hit) return json(hit.output);
            const cwd = await ctx.worktree();
            // an output of a stage of this run that did not finish yet is stale
            bundle ??= this.writeBundle(reviewId, (stage) => !inRun.has(stage) || DONE.includes(results[stage]?.status));
            await semaphore.acquire();
            let res;
            try {
              res = await runAgent({
                ...settings, prompt: prompt.text, system: prompt.system, schema, cwd, addDirs: [bundle], tools,
                signal: controller.signal, eventsPath,
                onEvent: (item) => {
                  if (item.kind === 'read') trace.reads.push(item.text);
                  else if (item.kind === 'command') trace.commands.push(item.text);
                  else trace.messages.push(item);
                  this.notify({ type: 'trace', reviewId, stage: name, id: rowOf[name], item });
                },
              });
            } finally {
              semaphore.release();
            }
            usage.calls++;
            usage.tokens_in += res.usage.input;
            usage.tokens_out += res.usage.output;
            if (res.cost != null) usage.cost_usd = (usage.cost_usd ?? 0) + res.cost;
            updateRow(name, { ...usage, trace: JSON.stringify(trace) });
            const kept = { output: res.output, text: res.text, sessionId: res.sessionId };
            if (key) db.prepare('INSERT OR REPLACE INTO llm_cache VALUES (?, ?, ?)').run(key, JSON.stringify(kept), now());
            return kept;
          },
        };
        try {
          const out = await def.run(ctx);
          results[name] = { status: 'done', output: out };
          updateRow(name, { status: 'done', output: JSON.stringify(out), finished_at: now(), head: state.review.head, ...usage, trace: JSON.stringify(trace), events_path: existsSync(eventsPath) ? eventsPath : null });
        } catch (err) {
          const cancelled = err instanceof Cancelled;
          results[name] = { status: cancelled ? 'cancelled' : 'failed', error: err.message };
          updateRow(name, { status: results[name].status, error: err.message, finished_at: now(), ...usage, trace: JSON.stringify(trace), events_path: existsSync(eventsPath) ? eventsPath : null });
        }
      }
      running.delete(name);
      if (bundle && DONE.includes(results[name].status) && !['collect', 'provenance'].includes(name)) writeStageOutput(bundle, name, results[name].output);
      showProgress();
    };

    for (const e of entries) promises[e.stage] = runOne(e).catch((err) => {
      results[e.stage] = { status: 'failed', error: err.message };
      updateRow(e.stage, { status: 'failed', error: err.message, finished_at: now() });
    });
    await Promise.all(Object.values(promises));
    this.controllers.delete(reviewId);

    const failed = entries.filter((e) => results[e.stage]?.status === 'failed').map((e) => e.stage);
    const base = ['collect', 'provenance'].filter((s) => inRun.has(s) && results[s]?.status === 'failed');
    const status = controller.signal.aborted ? 'cancelled' : base.length ? 'failed' : 'done';
    const error = base.length ? results[base[0]].error : failed.length ? `failed stages: ${failed.join(', ')}` : null;
    db.prepare('UPDATE pipeline_run SET status = ?, finished_at = ?, head = ? WHERE id = ?').run(status, now(), state.review.head, runId);
    this.setReview(reviewId, { status, progress: null, error });
  }

  async saveCollected(reviewId, { repo, data, hunks, github, extra, title }) {
    const db = this.db;
    const { review: old, files: oldFiles } = loadReview(db, reviewId);
    const from = { base: old.base, head: old.head }, to = { base: data.base, head: data.head };
    const oldPath = (p) => oldFiles.find((f) => f.path === p)?.oldPath ?? p;
    const moved = old.head && (from.base !== to.base || from.head !== to.head);
    // a force push can leave the old commits with no ref
    if (moved && old.source.number) for (const sha of [from.base, from.head]) await ensureCommit(repo.repoDir, sha);
    const anchors = moved ? await planAnchors(db, gitIn(repo.repoDir), reviewId, from, to, oldPath) : null;
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM file WHERE review_id = ?').run(reviewId);
      const insert = db.prepare('INSERT INTO file VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      for (const f of data.files) insert.run(reviewId, f.path, f.oldPath, f.status, f.additions, f.deletions, +f.binary, JSON.stringify(hunks.get(f.path).hunks));
      db.prepare('UPDATE review SET title = ?, repo_dir = ?, base_ref = ?, base = ?, head = ?, commits = ?, github = ?, extra = ? WHERE id = ?').run(
        title, repo.repoDir, repo.baseRef, data.base, data.head, JSON.stringify(data.commits), github && JSON.stringify(github), JSON.stringify(extra), reviewId);
      if (anchors) applyAnchors(db, anchors);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
