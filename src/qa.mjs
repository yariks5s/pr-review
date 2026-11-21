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
import { findUsers, functionName, isTest } from './blast.mjs';

const render = (name, vars) => readFileSync(join(APP, 'prompts', `${name}.md`), 'utf8').replace(/\{\{(\w+)\}\}/g, (m, k) => (k in vars ? String(vars[k]) : m));

// the quick questions of the UI; the analysis answers them at once, with no AI call
export const QUICK = {
  why: 'Why did the author make this change?',
  break: 'What can this break?',
  callers: 'Who calls this?',
  tested: 'Is this tested?',
  explain: 'Explain this code.',
};
const quickKey = (question) => Object.keys(QUICK).find((k) => QUICK[k] === question.trim()) ?? null;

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

const sourcesOf = (review) => makeSources({
  commits: review.commits, github: review.github,
  readFile: (p) => gitIn(review.repo_dir)('show', `${review.head}:${p}`).catch(() => null),
});

async function checkQuotes(review, text) {
  const sources = sourcesOf(review);
  const checks = [];
  for (const q of quotesOf(text)) checks.push({ ...q, ...(await sources.check(q)) });
  return checks;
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
  async start(reviewId, selection, question) {
    const config = loadConfig(this.home);
    const finding = selection.finding ? latestOutputs(this.db, reviewId).codex?.findings.find((f) => f.id === selection.finding) : null;
    if (selection.finding && !finding?.session) throw Object.assign(new Error('the finding has no Codex session'), { status: 400 });
    const backend = finding ? 'codex' : config.qa.backend;
    const id = Number(this.db.prepare('INSERT INTO thread (review_id, kind, anchor, backend, session_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      reviewId, finding ? 'finding' : 'code', JSON.stringify(selection), backend, finding?.session ?? null, now()).lastInsertRowid);
    const key = !finding && quickKey(question);
    if (!key) {
      this.ask(id, question);
      return id;
    }
    const { review, files } = loadReview(this.db, reviewId);
    const text = await this.instant(key, await this.facts(review, files, selection.ranges));
    const insert = this.db.prepare('INSERT INTO message (thread_id, role, text, status, checks, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    insert.run(id, 'user', question, 'done', null, 'user', now());
    insert.run(id, 'assistant', text, 'done', JSON.stringify(await checkQuotes(review, text)), 'analysis', now());
    this.notify({ type: 'thread', threadId: id, reviewId });
    return id;
  }

  // posts the question and runs the agent in the background
  ask(threadId, question) {
    const t = this.thread(threadId);
    if (t.messages.some((m) => m.status === 'running')) throw Object.assign(new Error('the previous answer is not ready'), { status: 409 });
    this.db.prepare("INSERT INTO message (thread_id, role, text, status, source, created_at) VALUES (?, 'user', ?, 'done', 'user', ?)").run(threadId, question, now());
    const answerId = Number(this.db.prepare("INSERT INTO message (thread_id, role, text, status, source, created_at) VALUES (?, 'assistant', '', 'running', 'agent', ?)").run(threadId, now()).lastInsertRowid);
    this.notify({ type: 'thread', threadId, reviewId: t.review_id });
    this.answer(t, question, answerId).catch((err) => {
      this.db.prepare("UPDATE message SET text = ?, status = 'failed' WHERE id = ?").run(err.message, answerId);
      this.notify({ type: 'thread', threadId, reviewId: t.review_id });
    });
    return answerId;
  }

  // `t` is the thread before this question
  async answer(t, question, answerId) {
    const config = loadConfig(this.home);
    const { review, files } = loadReview(this.db, t.review_id);
    const cwd = await ensureWorktree(this.db, this.home, config, review);
    const bundle = this.pipelines.writeBundle(t.review_id);
    const finding = t.kind === 'finding';
    let prompt;
    if (finding || t.session_id) prompt = render('followup', { question });
    else {
      // a new AI session gets the context pack and what the thread already says
      const earlier = t.messages.filter((m) => m.status === 'done').map((m) => `${m.role === 'user' ? 'Q' : `A (${m.source === 'analysis' ? 'from the analysis' : 'AI'})`}: ${m.text}`);
      const history = earlier.length ? `## Earlier in this thread\n\n${earlier.join('\n\n')}` : '';
      prompt = render('ask', { ...this.context(review, files, await this.facts(review, files, t.anchor.ranges)), history, question });
    }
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
    this.db.prepare("UPDATE message SET text = ?, status = 'done', checks = ? WHERE id = ?").run(final, JSON.stringify(await checkQuotes(review, final)), answerId);
    this.notify({ type: 'thread', threadId: t.id, reviewId: t.review_id });
  }

  // what the analysis and git know about the selected ranges
  async facts(review, files, ranges) {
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
    const items = [];
    for (const r of ranges) {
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
      const prCommits = [...new Set(fromPr.map(([, , sha]) => sha))].map((sha) => commits.get(sha)).filter(Boolean);
      // lines that the PR did not write: the commits that wrote them before
      const earlier = prLines.size < r.end - r.start + 1 && content
        ? (await blameCommits(git, rev, filePath, r.start, Math.min(r.end, content.split('\n').length)).catch(() => [])).filter((c) => !commits.has(c.sha)).slice(0, 5)
        : [];
      const words = new Set(selected.match(/[A-Za-z_]\w{3,}/g) ?? []);
      const shownRange = aroundRange(content, r.start, r.end);
      // the function that contains the selection: the hunk header, else the nearest definition line above
      const headLine = content.split('\n')[shownRange[0] + 1] ?? '';
      const enclosing = functionName(hunks[0]?.header ?? '') ?? (isHead(headLine) ? functionName(headLine) : null);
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
        if (body) callees.push({ name, file: def.file, line: def.line, body });
      }
      items.push({
        r, f, old, filePath, content, hunks, selected, shownRange, prCommits, earlier, words, enclosing, callees,
        cards: units.filter((u) => u.hunks.some((id) => hunks.some((h) => h.id === id))),
        risks: hunks.filter((h) => risk.has(h.id)).map((h) => risk.get(h.id)),
        threads: (review.github?.threads ?? []).filter((t) => {
          const l = t.line ?? t.originalLine;
          return t.path === r.path && l && l >= r.start - 3 && l <= r.end + 3;
        }),
        touching: findings.filter((x) => x.walkthrough.some((s) => s.file === r.path && s.lines[0] <= r.end && (s.lines[1] ?? s.lines[0]) >= r.start)),
        // the symbols that the selection defines come first
        symbols: (out.blast?.symbols ?? []).filter((x) => (words.has(x.name) || x.name === enclosing) && (x.users.length || x.too_common))
          .sort((a, b) => defines(b, r) - defines(a, r)).slice(0, 5),
        related: (out.codex?.related_code ?? []).filter((x) => (x.symbol && words.has(x.symbol)) || x.file === r.path).slice(0, 8),
      });
    }
    return { review, files, out, units, verdict, findings, desc, items, git };
  }

  // the context pack for the AI: an overview that all questions of the review share, then the facts about the selection
  context(review, files, facts) {
    const { out, units, verdict, findings, desc } = facts;
    const pr = review.github?.pr;
    const where = (f) => (f.walkthrough[0] ? `${f.walkthrough[0].file}:${f.walkthrough[0].lines[0]}` : '');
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

    const selection = facts.items.map((x, i) => {
      const { r, f, old } = x;
      const lang = (r.path.split('.').pop() ?? '').replace(/[^\w]/g, '');
      const authors = [
        ...x.prCommits.map((c) => `- PR commit ${c.sha.slice(0, 10)} (${c.author}, ${c.date.slice(0, 10)}): ${c.subject}${c.body ? `\n  ${clip(c.body, 600).replace(/\n/g, '\n  ')}` : ''}`),
        ...x.earlier.map((c) => `- ${c.ranges.map(([a, b]) => (a === b ? a : `${a}-${b}`)).join(', ')}: ${c.sha.slice(0, 10)} (${c.author}, ${c.date})${c.boundary ? ' or older' : ''}: ${c.summary}; not changed by the PR`),
      ];
      return [
        `## Selection ${i + 1}: ${r.path}:${r.start}-${r.end} (${old ? 'old version, before the PR' : 'PR head'})`,
        f ? `File: ${f.status === 'A' ? 'added' : f.status === 'D' ? 'deleted' : f.status === 'R' ? `renamed from ${f.oldPath}` : 'modified'} by the PR${desc.get(f.path) ? `. ${desc.get(f.path).summary}` : ''}` : 'File: not changed by the PR.',
        `### Code around the selection (lines with > are selected)\n\`\`\`${lang}\n${around(x.content, r.start, r.end)}\n\`\`\``,
        x.callees.length ? `### Functions that the selection calls\n${x.callees.map((c) => `${c.name} at ${c.file}:${c.line}\n\`\`\`${lang}\n${c.body}\n\`\`\``).join('\n\n')}` : '',
        x.hunks.length ? `### Diff of the hunks here\n\`\`\`diff\n${x.hunks.map((h) => `@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${h.header}\n${clip(h.lines.join('\n'), 12000)}`).join('\n')}\n\`\`\`` : '### Diff of the hunks here\nThe PR does not change these lines.',
        x.cards.length ? `### Intent cards\n${x.cards.map((u) => [`${u.unit_id} ${u.title} (${u.kind}). What: ${u.what} Why [${u.why_source}]: ${u.why ?? 'unknown'}`,
          ...u.evidence.map((e) => `  quote from ${e.type} ${e.ref}: "${e.quote}"`), ...u.questions_for_author.map((q) => `  open question: ${q}`)].join('\n')).join('\n')}` : '',
        x.risks.length ? `### Risk\n${x.risks.map((k) => `- ${k.hunk_id}: ${k.score}/100, ${[...k.reasons, ...k.signals].join('; ')}`).join('\n')}` : '',
        `### Who wrote these lines\n${authors.join('\n') || 'Unknown.'}`,
        x.threads.length ? `### Review threads here\n${x.threads.map((t) => `- line ${t.line ?? t.originalLine} (${t.resolved ? 'resolved' : 'open'})\n${t.comments.map((c) => `  ${c.author} (${c.url}): ${clip(c.body, 500).replace(/\n/g, ' ')}`).join('\n')}`).join('\n')}` : '',
        x.touching.length ? `### Bugs that touch these lines\n${x.touching.map((b) => [`${b.id} (${b.severity}, ${verdict.get(b.id)?.verdict ?? 'not verified'}): ${b.title}. ${b.summary}`,
          ...b.walkthrough.map((s, j) => `  ${j + 1}. ${s.file}:${s.lines.join('-')} ${s.explanation}`), `  Fix: ${b.fix.explanation}`].join('\n')).join('\n')}` : '',
        x.symbols.length ? `### Users of the symbols in the selection\n${x.symbols.map((s) => `- ${s.name}: ${s.users.length} users${s.users.slice(0, 10).map((u) => `\n  ${u.file}:${u.line}${u.function ? ` in ${u.function}` : ''}${u.test ? ' (test)' : ''}`).join('')}`).join('\n')}` : '',
        x.related.length ? `### Related code that the Codex review found\n${x.related.map((c) => `- ${c.file}:${c.lines.join('-')} (${c.relation}): ${c.why_relevant}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
    }).join('\n\n');
    return { overview, selection };
  }

  // the answer to a quick question, built from the analysis with no AI call
  async instant(key, facts) {
    const { out, verdict, desc, review, files, git } = facts;
    const loc = (file, a, b) => `\`${file}:${a}${b && b !== a ? `-${b}` : ''}\``;
    const sha = (s) => `\`${s.slice(0, 10)}\``;
    const bug = (b) => `**${b.id}** (${b.severity}, ${verdict.get(b.id)?.verdict ?? 'not verified'}): ${b.title}. ${b.summary}`;
    const sections = [];
    for (const x of facts.items) {
      const { r } = x;
      const head = facts.items.length > 1 ? [`### ${loc(r.path, r.start, r.end)}`] : [];
      const lines = [];
      if (key === 'why') {
        const level = ['stated', 'inferred'].find((l) => x.cards.some((u) => u.why_source === l)) ?? 'unknown';
        if (facts.items[0] === x) lines.push(`Motivation: ${level}`);
        if (!x.cards.length) lines.push(x.hunks.length ? 'The units stage did not run, so there is no intent card yet.' : 'The PR does not change these lines.');
        for (const u of x.cards) {
          lines.push(`**${u.unit_id} · ${u.title}** (why: ${u.why_source})`, u.why ?? 'The analysis found no evidence of the motivation.');
          lines.push(...u.evidence.map((e) => `- <q ref="${e.type === 'pr_body' ? 'pr' : e.ref}">${e.quote}</q>`));
          if (u.responds_to_review?.length) lines.push(`- Responds to review: ${u.responds_to_review.join(', ')}`);
          lines.push(...u.questions_for_author.map((q) => `- Open question for the author: ${q}`));
        }
        if (x.prCommits.length) lines.push('**PR commits that wrote these lines**', ...x.prCommits.map((c) => `- ${sha(c.sha)} ${c.subject}`));
        if (x.earlier.length) lines.push('**Lines that the PR did not change**', ...x.earlier.map((c) => `- ${c.ranges.map(([a, b]) => loc(r.path, a, b)).join(', ')}: ${sha(c.sha)} ${c.summary} (${c.author}, ${c.date})`));
      }
      if (key === 'break') {
        if (x.risks.length) lines.push(...x.risks.map((k) => `**${k.hunk_id}**: risk ${k.score}/100, ${[...k.reasons, ...k.signals].join('; ')}`));
        if (x.touching.length) lines.push('**Bugs in these lines**', ...x.touching.map((b) => `- ${bug(b)}`));
        const elsewhere = facts.findings.filter((b) => !x.touching.includes(b) && b.walkthrough.some((s) => s.file === r.path));
        if (elsewhere.length) lines.push('**Other bugs in this file**', ...elsewhere.map((b) => `- ${bug(b)}`));
        const unchanged = x.symbols.flatMap((s) => s.users.filter((u) => !u.changed && !u.test).map((u) => ({ ...u, symbol: s.name })));
        if (unchanged.length) lines.push(`**${unchanged.length} uses that the PR does not change** (they can see the new behavior)`, ...unchanged.slice(0, 8).map((u) => `- ${loc(u.file, u.line)} uses \`${u.symbol}\`${u.function ? ` in \`${u.function}\`` : ''}`));
        const flags = x.cards.flatMap((u) => [
          ...(out.scope?.not_mentioned ?? []).filter((s) => s.unit_id === u.unit_id).map((s) => `${u.unit_id} is not in the PR description: ${s.reason}`),
          ...(out.scope?.unrelated ?? []).filter((s) => s.unit_id === u.unit_id).map((s) => `${u.unit_id} looks unrelated to the goal: ${s.reason}`),
        ]);
        if (flags.length) lines.push('**Scope**', ...flags.map((t) => `- ${t}`));
        if (!lines.length) lines.push(x.hunks.length ? 'The analysis found no risk signals, bugs or unchanged users for these lines.' : 'The PR does not change these lines, and the analysis found no bug in them.');
      }
      if (key === 'callers') {
        const known = x.symbols.filter((s) => s.users.length || s.too_common);
        // the functions that the selection defines; else the function around the selection
        const defined = definedNames(x.selected).filter((n) => !known.some((s) => s.name === n));
        const targets = defined.length || known.some((s) => defines(s, r)) ? defined : x.enclosing && !known.some((s) => s.name === x.enclosing) ? [x.enclosing] : [];
        for (const name of targets.slice(0, 3)) {
          const found = await findUsers(git, review.head, name);
          const hits = found.hits.filter((h) => !(h.file === x.filePath && h.line >= r.start && h.line <= r.end) && !isHead(h.text) && !definedNames(h.text).includes(name));
          known.push({ name, users: hits.map((h) => ({ ...h, test: isTest(h.file) })), too_common: found.total > 300, total: found.total, second: [] });
        }
        for (const s of known) {
          if (s.too_common) { lines.push(`**\`${s.name}\`**: too common for a text search (${s.total} matches).`); continue; }
          lines.push(`**\`${s.name}\`**: ${s.users.length} ${s.users.length === 1 ? 'user' : 'users'} (text search at the PR head)`, ...s.users.slice(0, 12).map((u) => `- ${loc(u.file, u.line)}${u.function ? ` in \`${u.function}\`` : ''}${u.test ? ' (test)' : ''}`));
          if (s.users.length > 12) lines.push(`- and ${s.users.length - 12} more`);
          for (const second of (s.second ?? []).slice(0, 3)) lines.push(`- via \`${second.function}\`: ${second.users.slice(0, 4).map((u) => loc(u.file, u.line)).join(', ')}`);
        }
        const callers = x.related.filter((c) => c.relation === 'caller');
        if (callers.length) lines.push('**Callers that the Codex review found**', ...callers.map((c) => `- ${loc(c.file, c.lines[0], c.lines[1])}: ${c.why_relevant}`));
        if (!lines.length) lines.push(`The text search found no users of the symbols in the selection${x.enclosing ? ` or of \`${x.enclosing}\`` : ''}.`);
      }
      if (key === 'tested') {
        const tests = x.symbols.flatMap((s) => s.users.filter((u) => u.test).map((u) => ({ ...u, symbol: s.name })));
        if (tests.length) lines.push('**Tests that use the symbols** (text search)', ...tests.slice(0, 10).map((u) => `- ${loc(u.file, u.line)} uses \`${u.symbol}\``));
        const prTests = files.filter((f) => isTest(f.path) || desc.get(f.path)?.kind === 'test');
        if (prTests.length) lines.push('**Tests that the PR adds or changes**', ...prTests.map((f) => `- ${loc(f.path, 1)} (+${f.additions} -${f.deletions})${desc.get(f.path) ? `: ${desc.get(f.path).summary}` : ''}`));
        const steps = (out.story?.steps ?? []).filter((s) => x.cards.some((u) => s.units.includes(u.unit_id)));
        const testUnits = facts.units.filter((u) => u.kind === 'test' && steps.some((s) => s.units.includes(u.unit_id)));
        if (testUnits.length) lines.push('**Test units in the same story step**', ...testUnits.map((u) => `- ${u.unit_id} · ${u.title}`));
        const ci = (review.extra?.ci ?? []).find((c) => c.sha === review.head);
        if (ci?.failed.length) lines.push(`**CI at the head**: ${ci.failed.length} of ${ci.total} checks failed: ${ci.failed.slice(0, 6).map((c) => `[${c.name}](${c.url})`).join(', ')}`);
        if (!tests.length && !prTests.length) lines.push('No test found: the text search found no test that uses the symbols, and the PR adds or changes no test file.');
      }
      if (key === 'explain') {
        if (x.f && desc.get(x.f.path)) lines.push(`**The file in this PR**: ${desc.get(x.f.path).summary}`);
        if (!x.f) lines.push('**The file**: the PR does not change it.');
        if (x.enclosing) lines.push(`**Where**: inside \`${x.enclosing}\``);
        for (const u of x.cards) lines.push(`**${u.unit_id} · ${u.title}**: ${u.what}`);
        const steps = (out.story?.steps ?? []).filter((s) => x.cards.some((u) => s.units.includes(u.unit_id)));
        for (const s of steps) lines.push(`**In the story**: ${s.title}. ${s.explanation}`);
        if (x.callees.length) lines.push(`**It calls**: ${x.callees.map((c) => `\`${c.name}\` at ${loc(c.file, c.line)}`).join(', ')}`);
        if (lines.length <= 1) lines.push('The analysis has no description of this code.');
      }
      sections.push(joinMd([...head, ...lines]));
    }
    return sections.join('\n\n');
  }
}

// markdown blocks: list items stay in one list
const joinMd = (lines) => lines.reduce((acc, l, i) => acc + (i === 0 ? '' : l.startsWith('- ') && lines[i - 1].startsWith('- ') ? '\n' : '\n\n') + l, '');
// how strongly a symbol belongs to a range: 1 if the range defines it
const defines = (s, r) => (s.defined_in ?? []).some((d) => d.file === r.path && d.line >= r.start && d.line <= r.end) ? 1 : 0;

const clip = (text, n) => (text.length > n ? `${text.slice(0, n)}…` : text);
const range = (a, b) => Array.from({ length: Math.max(0, b - a + 1) }, (_, i) => a + i);

// the names of the functions that code defines on its own lines: `name(args) {`, also with the body on the same line
export const definedNames = (code) => [...new Set(code.split('\n').flatMap((l) => [...l.matchAll(/([A-Za-z_]\w*)\s*\([^()]*\)\s*(?:const|override|final|noexcept|\s)*(?:->\s*[\w:<>&*\s]+)?\{/g)]
  .map((m) => m[1]).filter((n) => !/^(if|for|while|switch|catch|return|sizeof|decltype)$/.test(n))))];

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
