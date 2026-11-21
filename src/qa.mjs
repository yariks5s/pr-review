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
import { blameCommits } from './blame.mjs';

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
      ...settings, prompt, system: render('qa-system', { bundle }), cwd, addDirs: [bundle], tools: 'read',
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

  // the context pack: an overview that all questions of the review share, then the facts about the selection
  async context(review, files, ranges) {
    const git = gitIn(review.repo_dir);
    const out = latestOutputs(this.db, review.id);
    const prov = out.provenance ?? {};
    const units = out.units?.units ?? [];
    const verdict = new Map((out.verify?.results ?? []).map((r) => [r.finding_id, r]));
    const findings = (out.codex?.findings ?? []).filter((f) => verdict.get(f.id)?.verdict !== 'refuted');
    const commits = new Map(review.commits.map((c) => [c.sha, c]));
    const desc = new Map((out.files?.files ?? []).map((f) => [f.path, f]));
    const risk = new Map((out.risk?.hunks ?? []).map((r) => [r.hunk_id, r]));
    const shown = new Map();
    const show = (rev, path) => {
      const key = `${rev}:${path}`;
      if (!shown.has(key)) shown.set(key, git('show', key).catch(() => null));
      return shown.get(key);
    };
    const pr = review.github?.pr;
    const where = (f) => f.walkthrough[0] ? `${f.walkthrough[0].file}:${f.walkthrough[0].lines[0]}` : '';
    const overview = [
      '## PR',
      pr ? `#${pr.number} ${pr.title} (by ${pr.author}, into ${pr.base})\n\n${clip(pr.body || '(no description)', 1500)}` : `Local review: ${review.title}`,
      out.summary ? `Goal: ${out.summary.goal}` : '',
      '## Changed files',
      files.slice(0, 80).map((f) => `- ${f.path} (${f.status}, +${f.additions} -${f.deletions})${desc.get(f.path) ? `: ${desc.get(f.path).summary}` : ''}`).join('\n') + (files.length > 80 ? `\n- and ${files.length - 80} more files` : ''),
      '## Change units',
      units.map((u) => `- ${u.unit_id} [why: ${u.why_source}] ${u.title}${u.why ? `: ${u.why}` : ''}`).join('\n') || 'The units stage did not run.',
      '## Bugs found by the Codex review',
      findings.slice(0, 10).map((f) => [`- ${f.id} (${f.severity}, ${verdict.get(f.id)?.verdict ?? 'not verified'}) ${f.title} at ${where(f)}`,
        `  ${clip(f.summary, 700)}`, `  Trigger: ${clip(f.trigger, 500).replace(/\n/g, ' ')}`,
        `  Locations: ${f.walkthrough.map((s) => `${s.file}:${s.lines.join('-')}`).join(', ')}`,
        verdict.get(f.id) ? `  Verification: ${clip(verdict.get(f.id).reasons, 400)}` : ''].filter(Boolean).join('\n')).join('\n') || (out.codex ? 'None.' : 'The Codex review did not run.'),
    ].filter(Boolean).join('\n\n');

    const parts = [];
    for (const [i, r] of ranges.entries()) {
      const f = files.find((x) => x.path === r.path);
      const old = r.side === 'deletions';
      const rev = old ? review.base : review.head;
      const filePath = old ? f?.oldPath ?? r.path : r.path;
      const content = (await show(rev, filePath)) ?? '';
      const hunks = (f?.hunks ?? []).filter((h) => {
        const [s, n] = old ? [h.oldStart, h.oldLines] : [h.newStart, h.newLines];
        return r.start <= s + n && r.end >= s;
      });
      const selected = content.split('\n').slice(r.start - 1, r.end).join('\n');
      const fromPr = (prov[r.path]?.[r.side] ?? []).filter(([s, e]) => r.start <= e && r.end >= s);
      const prLines = new Set(fromPr.flatMap(([s, e]) => range(Math.max(s, r.start), Math.min(e, r.end))));
      const cards = units.filter((u) => u.hunks.some((id) => hunks.some((h) => h.id === id)));
      const authors = [
        ...[...new Set(fromPr.map(([, , sha]) => sha))].map((sha) => commits.get(sha)).filter(Boolean)
          .map((c) => `- PR commit ${c.sha.slice(0, 10)} (${c.author}, ${c.date.slice(0, 10)}): ${c.subject}${c.body ? `\n  ${clip(c.body, 600).replace(/\n/g, '\n  ')}` : ''}`),
      ];
      // lines that the PR did not write: the commits that wrote them before
      if (prLines.size < r.end - r.start + 1 && content) {
        const before = await blameCommits(git, rev, filePath, r.start, Math.min(r.end, content.split('\n').length)).catch(() => []);
        for (const c of before.filter((c) => !commits.has(c.sha)).slice(0, 5)) {
          authors.push(`- ${c.ranges.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(', ')}: ${c.sha.slice(0, 10)} (${c.author}, ${c.date})${c.boundary ? ' or older' : ''}: ${c.summary}; not changed by the PR`);
        }
      }
      const threads = (review.github?.threads ?? []).filter((t) => {
        const l = t.line ?? t.originalLine;
        return t.path === r.path && l && l >= r.start - 3 && l <= r.end + 3;
      });
      const touching = findings.filter((x) => x.walkthrough.some((s) => s.file === r.path && s.lines[0] <= r.end && (s.lines[1] ?? s.lines[0]) >= r.start));
      const words = new Set(selected.match(/[A-Za-z_][\w]{3,}/g) ?? []);
      const symbols = (out.blast?.symbols ?? []).filter((x) => words.has(x.name) && x.users.length).slice(0, 5);
      const related = (out.codex?.related_code ?? []).filter((x) => (x.symbol && words.has(x.symbol)) || x.file === r.path).slice(0, 8);
      const lang = (r.path.split('.').pop() ?? '').replace(/[^\w]/g, '');
      // the functions that the selection calls, when the PR defines them or they are in the same file
      const shownRange = aroundRange(content, r.start, r.end);
      const callees = [];
      for (const name of calledNames(selected)) {
        if (callees.length >= 3) break;
        const sym = (out.blast?.symbols ?? []).find((x) => x.name === name);
        const defs = [...(sym?.defined_in ?? []).filter((d) => d.how === 'defined in an added line').map((d) => ({ file: d.file, line: d.line })),
          ...findDefinitions(content, name).map((line) => ({ file: filePath, line }))];
        const def = defs.find((d) => !(d.file === filePath && d.line >= shownRange[0] && d.line <= shownRange[1]));
        if (!def) continue;
        const text = def.file === filePath ? content : (await show(review.head, def.file)) ?? '';
        const body = functionAt(text, def.line);
        if (body) callees.push(`${name} at ${def.file}:${def.line}\n\`\`\`${lang}\n${body}\n\`\`\``);
      }
      parts.push([
        `## Selection ${i + 1}: ${r.path}:${r.start}-${r.end} (${old ? 'old version, before the PR' : 'PR head'})`,
        f ? `File: ${f.status === 'A' ? 'added' : f.status === 'D' ? 'deleted' : f.status === 'R' ? `renamed from ${f.oldPath}` : 'modified'} by the PR${desc.get(f.path) ? `. ${desc.get(f.path).summary}` : ''}` : 'File: not changed by the PR.',
        `### Code around the selection (lines with > are selected)\n\`\`\`${lang}\n${around(content, r.start, r.end)}\n\`\`\``,
        callees.length ? `### Functions that the selection calls\n${callees.join('\n\n')}` : '',
        hunks.length ? `### Diff of the hunks here\n\`\`\`diff\n${hunks.map((h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${h.header}\n${clip(h.lines.join('\n'), 12000)}`).join('\n')}\n\`\`\`` : '### Diff of the hunks here\nThe PR does not change these lines.',
        cards.length ? `### Intent cards\n${cards.map((u) => [`${u.unit_id} ${u.title} (${u.kind}). What: ${u.what} Why [${u.why_source}]: ${u.why ?? 'unknown'}`,
          ...u.evidence.map((e) => `  quote from ${e.type} ${e.ref}: "${e.quote}"`), ...u.questions_for_author.map((q) => `  open question: ${q}`)].join('\n')).join('\n')}` : '',
        hunks.some((h) => risk.has(h.id)) ? `### Risk\n${hunks.filter((h) => risk.has(h.id)).map((h) => `- ${h.id}: ${risk.get(h.id).score}/100, ${[...risk.get(h.id).reasons, ...risk.get(h.id).signals].join('; ')}`).join('\n')}` : '',
        `### Who wrote these lines\n${authors.join('\n') || 'Unknown.'}`,
        threads.length ? `### Review threads here\n${threads.map((t) => `- line ${t.line ?? t.originalLine} (${t.resolved ? 'resolved' : 'open'})\n${t.comments.map((c) => `  ${c.author} (${c.url}): ${clip(c.body, 500).replace(/\n/g, ' ')}`).join('\n')}`).join('\n')}` : '',
        touching.length ? `### Bugs that touch these lines\n${touching.map((x) => [`${x.id} (${x.severity}, ${verdict.get(x.id)?.verdict ?? 'not verified'}): ${x.title}. ${x.summary}`,
          ...x.walkthrough.map((s, j) => `  ${j + 1}. ${s.file}:${s.lines.join('-')} ${s.explanation}`), `  Fix: ${x.fix.explanation}`].join('\n')).join('\n')}` : '',
        symbols.length ? `### Users of the symbols in the selection\n${symbols.map((x) => `- ${x.name}: ${x.users.length} users${x.users.slice(0, 10).map((u) => `\n  ${u.file}:${u.line}${u.function ? ` in ${u.function}` : ''}${u.test ? ' (test)' : ''}`).join('')}`).join('\n')}` : '',
        related.length ? `### Related code that the Codex review found\n${related.map((x) => `- ${x.file}:${x.lines.join('-')} (${x.relation}): ${x.why_relevant}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n'));
    }
    return { overview, selection: parts.join('\n\n') };
  }
}

const clip = (text, n) => (text.length > n ? `${text.slice(0, n)}…` : text);
const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);

// the names of the functions that code calls: `name(` or `name<template args>(`
export const calledNames = (code) => [...new Set([...code.matchAll(/([A-Za-z_]\w{3,})\s*(?:<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>)?\s*\(/g)].map((m) => m[1]))];

const isHead = (l) => /^[A-Za-z_~]/.test(l) && !/[;,]\s*$/.test(l) && !/^(public|private|protected):/.test(l);
const numbered = (lines, s, e, mark = () => false) => range(s, e).map((n) => `${mark(n) ? '>' : ' '} ${String(n).padStart(5)} | ${lines[n - 1] ?? ''}`).join('\n');

// the lines to show around a selection: from the definition line above to the closing line below
export function aroundRange(content, start, end) {
  const lines = content.split('\n');
  let s = Math.max(1, start - 25), e = Math.min(lines.length, end + 25);
  for (let i = start; i >= Math.max(1, start - 150); i--) if (isHead(lines[i - 1] ?? '')) { s = Math.max(1, i - 2); break; }
  for (let i = end + 1; i <= Math.min(lines.length, end + 150); i++) {
    if (/^[}\]]/.test(lines[i - 1] ?? '')) { e = i; break; }
    if (isHead(lines[i - 1] ?? '')) { e = i - 1; break; }
  }
  if (e - s > 240) [s, e] = [Math.max(s, start - 60), Math.min(e, end + 60)];
  return [s, e];
}

// the selected lines inside their function; lines with > are selected
export function around(content, start, end) {
  const [s, e] = aroundRange(content, start, end);
  return numbered(content.split('\n'), s, e, (n) => n >= start && n <= end);
}

// lines that define a function or a class `name` (not calls: no control keyword, no `;` at the end)
export function findDefinitions(content, name) {
  const re = new RegExp(`^\\s*(?!(?:return|if|while|for|switch|else|case|throw|co_return|delete|new)\\b)(?:[\\w:<>,*&~\\[\\]]+\\s+)*(?:\\w+::)*${name}\\s*\\([^;]*$|^\\s*(?:class|struct|def|function)\\s+${name}\\b`);
  return content.split('\n').flatMap((l, i) => (re.test(l) ? [i + 1] : []));
}

// a function from its definition line to the brace that closes it, at most 120 lines
export function functionAt(content, line) {
  const lines = content.split('\n');
  let depth = 0, opened = false, end = Math.min(lines.length, line + 119);
  for (let n = line; n <= Math.min(lines.length, line + 119); n++) {
    for (const ch of (lines[n - 1] ?? '').replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\/\/.*$/g, '')) {
      if (ch === '{') { depth++; opened = true; }
      else if (ch === '}') depth--;
    }
    if (opened && depth <= 0) { end = n; break; }
    if (!opened && /;\s*$/.test(lines[n - 1] ?? '')) return null; // a declaration, not a definition
  }
  return opened ? numbered(lines, line, end) : null;
}
