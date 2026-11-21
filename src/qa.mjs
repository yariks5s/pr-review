// questions about selected code, and follow-up questions about a Codex finding
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitIn } from './git.mjs';
import { json, now } from './db.mjs';
import { APP, loadConfig } from './config.mjs';
import { ensureWorktree } from './repo.mjs';
import { makeSources } from './evidence.mjs';
import { runAgent } from './agents.mjs';
import { latestOutputs, loadReview, stageSettings } from './pipeline.mjs';

const render = (name, vars) => readFileSync(join(APP, 'prompts', `${name}.md`), 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

// <q ref="...">text</q> -> evidence items
export function quotesOf(text) {
  return [...text.matchAll(/<q ref="([^"]+)">([\s\S]*?)<\/q>/g)].map(([, ref, quote]) => {
    const type = /^[0-9a-f]{7,40}$/.test(ref) ? 'commit'
      : /#discussion_r\d+|#issuecomment-\d+|#pullrequestreview-\d+/.test(ref) ? 'review_thread'
      : ref === 'pr' ? 'pr_body'
      : /\/issues\/\d+/.test(ref) ? 'issue'
      : 'code';
    return { type, ref, quote };
  });
}

function qaSettings(config) {
  const b = config[config.qa.backend];
  return { backend: config.qa.backend, bin: b.bin, model: config.qa.model ?? b.models?.ask ?? b.model, effort: config.qa.effort ?? b.effort, timeoutMs: b.timeout_min * 60000 };
}

export class Questions {
  constructor({ db, home, notify, pipelines }) {
    Object.assign(this, { db, home, notify, pipelines });
  }

  thread(id) {
    const t = this.db.prepare('SELECT * FROM thread WHERE id = ?').get(id);
    if (!t) return null;
    const messages = this.db.prepare('SELECT * FROM message WHERE thread_id = ? ORDER BY id').all(id).map((m) => ({ ...m, checks: json(m.checks) }));
    return { ...t, anchor: json(t.anchor), messages };
  }

  // selection: {ranges: [{path, side, start, end}]} or {finding: "F1"}
  start(reviewId, selection, question) {
    const config = loadConfig(this.home);
    const finding = selection.finding ? latestOutputs(this.db, reviewId).codex?.findings.find((f) => f.id === selection.finding) : null;
    if (selection.finding && !finding?.session) throw Object.assign(new Error('the finding has no Codex session'), { status: 400 });
    const backend = finding ? 'codex' : config.qa.backend;
    const id = Number(this.db.prepare('INSERT INTO thread (review_id, kind, anchor, backend, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      reviewId, finding ? 'finding' : 'code', JSON.stringify(selection), backend, finding?.session ?? null, now()).lastInsertRowid);
    this.ask(id, question, true);
    return id;
  }

  // posts the question and runs the agent in the background
  ask(threadId, question, first = false) {
    const t = this.thread(threadId);
    if (t.messages.some((m) => m.status === 'running')) throw Object.assign(new Error('the previous answer is not ready'), { status: 409 });
    this.db.prepare("INSERT INTO message (thread_id, role, text, status, created_at) VALUES (?, 'user', ?, 'done', ?)").run(threadId, question, now());
    const answerId = Number(this.db.prepare("INSERT INTO message (thread_id, role, text, status, created_at) VALUES (?, 'assistant', '', 'running', ?)").run(threadId, now()).lastInsertRowid);
    this.notify({ type: 'thread', threadId, reviewId: t.review_id });
    this.answer(t, question, first, answerId).catch((err) => {
      this.db.prepare("UPDATE message SET text = ?, status = 'failed' WHERE id = ?").run(err.message, answerId);
      this.notify({ type: 'thread', threadId, reviewId: t.review_id });
    });
    return answerId;
  }

  async answer(t, question, first, answerId) {
    const config = loadConfig(this.home);
    const { review, files } = loadReview(this.db, t.review_id);
    const cwd = await ensureWorktree(this.db, this.home, config, review);
    const bundle = this.pipelines.writeBundle(t.review_id);
    const finding = t.kind === 'finding';
    const prompt = finding || !first ? render('followup', { question }) : render('ask', { ...(await this.context(review, files, t.anchor.ranges)), question });
    const settings = finding ? stageSettings(config, 'codex') : qaSettings(config);
    let text = '';
    const res = await runAgent({
      ...settings, prompt, system: render('system', { bundle }), cwd, addDirs: [bundle], tools: 'read',
      resume: t.session_id ?? undefined, keepSession: true,
      onDelta: (delta) => {
        text += delta;
        this.notify({ type: 'delta', threadId: t.id, messageId: answerId, delta });
      },
    });
    if (!t.session_id && res.sessionId) this.db.prepare('UPDATE thread SET session_id = ? WHERE id = ?').run(res.sessionId, t.id);
    const final = res.text || text;
    const sources = makeSources({
      commits: review.commits, github: review.github,
      readFile: (p) => gitIn(review.repo_dir)('show', `${review.head}:${p}`).catch(() => null),
    });
    const checks = [];
    for (const q of quotesOf(final)) checks.push({ ...q, ...(await sources.check(q)) });
    this.db.prepare("UPDATE message SET text = ?, status = 'done', checks = ? WHERE id = ?").run(final, JSON.stringify(checks), answerId);
    this.notify({ type: 'thread', threadId: t.id, reviewId: t.review_id });
  }

  // the selected code, and what the analysis knows about it
  async context(review, files, ranges) {
    const git = gitIn(review.repo_dir);
    const outputs = latestOutputs(this.db, review.id);
    const prov = outputs.provenance ?? {};
    const units = outputs.units?.units ?? [];
    const commits = new Map(review.commits.map((c) => [c.sha, c]));
    const selection = [], hunkIds = new Set(), shas = new Set(), threads = [];
    for (const r of ranges) {
      const f = files.find((x) => x.path === r.path);
      const rev = r.side === 'deletions' ? review.base : review.head;
      const content = await git('show', `${rev}:${r.side === 'deletions' ? f?.oldPath ?? r.path : r.path}`).catch(() => '');
      const lines = content.split('\n').slice(r.start - 1, r.end);
      selection.push(`${r.path}:${r.start}-${r.end} (${r.side === 'deletions' ? 'old version' : 'PR head'})\n\`\`\`\n${lines.join('\n')}\n\`\`\``);
      for (const h of f?.hunks ?? []) {
        const [s, n] = r.side === 'deletions' ? [h.oldStart, h.oldLines] : [h.newStart, h.newLines];
        if (r.start <= s + n && r.end >= s) hunkIds.add(h.id);
      }
      for (const [s, e, sha] of prov[r.path]?.[r.side] ?? []) if (r.start <= e && r.end >= s) shas.add(sha);
      for (const t of review.github?.threads ?? []) {
        const l = t.line ?? t.originalLine;
        if (t.path === r.path && l && l >= r.start - 3 && l <= r.end + 3) threads.push(t);
      }
    }
    const cards = units.filter((u) => u.hunks.some((h) => hunkIds.has(h)));
    const context = [
      `Hunks: ${[...hunkIds].join(', ') || 'none (the selection is outside the diff)'}`,
      cards.length ? `Intent cards:\n${JSON.stringify(cards, null, 1)}` : 'Intent cards: none',
      shas.size ? `Commits that made the selected lines:\n${[...shas].map((s) => commits.get(s)).filter(Boolean).map((c) => `${c.sha.slice(0, 10)} ${c.subject}\n${c.body}`).join('\n\n')}` : 'Commits: the PR did not change the selected lines',
      threads.length ? `Review threads near the selection:\n${JSON.stringify(threads, null, 1)}` : 'Review threads: none',
    ].join('\n\n');
    return { selection: selection.join('\n\n'), context };
  }
}
