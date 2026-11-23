// the shared forms of an analysis: a self-contained HTML report, a Markdown summary, and the data as JSON
import { gitIn } from './git.mjs';
import { json } from './db.mjs';
import { latestOutputs, loadReview } from './pipeline.mjs';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// markdown-lite to HTML; all text is escaped first, so the output holds no markup from the PR or the AI
function mdHtml(text) {
  const inline = (s) => esc(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/&lt;q ref=&quot;([^&]*)&quot;&gt;([\s\S]*?)&lt;\/q&gt;/g, '<q title="$1">$2</q>')
    .replace(/(https:\/\/github\.com\/[^\s<)"]+)/g, '<a href="$1">$1</a>');
  return String(text ?? '').split('```').map((block, i) => (i % 2
    ? `<pre>${esc(block.replace(/^\w*\n/, ''))}</pre>`
    : block.split(/\n{2,}/).filter((p) => p.trim()).map((p) => {
      const lines = p.split('\n').filter((l) => l.trim());
      return lines.every((l) => /^\s*[-*] /.test(l)) ? `<ul>${lines.map((l) => `<li>${inline(l.replace(/^\s*[-*] /, ''))}</li>`).join('')}</ul>` : `<p>${lines.map(inline).join('<br>')}</p>`;
    }).join(''))).join('');
}

const diffHtml = (lines) => `<pre class="diff">${lines.map((l) => `<span class="${l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : ''}">${esc(l)}</span>`).join('\n')}</pre>`;
const badge = (text, cls = '') => `<span class="badge ${esc(cls)}">${esc(text)}</span>`;

export async function buildReport(db, reviewId, questions) {
  const { review, files } = loadReview(db, reviewId);
  const r = latestOutputs(db, reviewId);
  const git = gitIn(review.repo_dir);
  const gh = review.github?.pr;
  const repo = review.source.number ? `${review.source.owner}/${review.source.repo}` : null;
  const lineUrl = (path, a, b) => (repo ? `https://github.com/${repo}/blob/${review.head}/${path}#L${a}${b && b !== a ? `-L${b}` : ''}` : null);
  const verdict = new Map((r.verify?.results ?? []).map((x) => [x.finding_id, x]));
  const findings = r.codex?.findings ?? [];
  const live = findings.filter((f) => verdict.get(f.id)?.verdict !== 'refuted');
  const refuted = findings.filter((f) => verdict.get(f.id)?.verdict === 'refuted');
  const units = r.units?.units ?? [];
  const unitOf = new Map(units.flatMap((u) => u.hunks.map((h) => [h, u])));
  const risk = new Map((r.risk?.hunks ?? []).map((x) => [x.hunk_id, x]));
  const desc = new Map((r.files?.files ?? []).map((f) => [f.path, f]));
  const threads = db.prepare('SELECT id FROM thread WHERE review_id = ? ORDER BY id').all(reviewId).map((t) => questions.thread(t.id));
  const run = db.prepare('SELECT * FROM pipeline_run WHERE review_id = ? ORDER BY id DESC LIMIT 1').get(reviewId);
  const stages = run ? db.prepare('SELECT stage, status, backend, model FROM stage_run WHERE run_id = ? ORDER BY id').all(run.id) : [];
  const shown = new Map();
  const show = async (path) => {
    if (!shown.has(path)) shown.set(path, await git('show', `${review.head}:${path}`).catch(() => ''));
    return shown.get(path);
  };
  const title = gh ? `#${gh.number} ${gh.title}` : review.title;
  const unexplained = units.filter((u) => u.why_source === 'unknown');
  const fails = (r.checklist?.items ?? []).filter((x) => x.verdict === 'fail');
  const questionsForAuthor = [...(r.summary?.questions_for_author ?? []), ...units.flatMap((u) => u.questions_for_author.map((q) => `${u.unit_id}: ${q}`))];
  return { review, files, r, git, gh, repo, lineUrl, verdict, findings, live, refuted, units, unitOf, risk, desc, threads, run, stages, show, title, unexplained, fails, questionsForAuthor };
}

export function reportJson(rep) {
  const { review, files, r, threads, stages } = rep;
  return {
    review: { key: review.key, title: review.title, base: review.base, head: review.head, source: review.source, analyzed_at: review.updated_at },
    pr: review.github?.pr ?? null, commits: review.commits,
    files: files.map(({ hunks, ...f }) => ({ ...f, hunks: hunks.map(({ lines, ...h }) => h) })),
    results: r, stages, threads,
  };
}

export function reportMarkdown(rep) {
  const { review, gh, lineUrl, live, refuted, verdict, r, unexplained, fails, questionsForAuthor, units } = rep;
  const loc = (path, a, b) => {
    const text = `\`${path}:${a}${b && b !== a ? `-${b}` : ''}\``;
    const url = lineUrl(path, a, b);
    return url ? `[${text}](${url})` : text;
  };
  const out = [
    `## prreview analysis of ${gh ? `#${gh.number}: ${gh.title}` : review.title}`,
    `Head \`${review.head.slice(0, 10)}\`, analyzed ${review.updated_at} UTC.`,
    r.summary ? `**Goal:** ${r.summary.goal}` : '',
    `### Bugs (${live.length})`,
    live.length ? live.map((f) => [
      `- **${f.id}** ${f.severity}, ${verdict.get(f.id)?.verdict ?? 'not verified'}: ${f.title}${f.walkthrough[0] ? ` at ${loc(f.walkthrough[0].file, f.walkthrough[0].lines[0], f.walkthrough[0].lines[1])}` : ''}`,
      `  ${f.summary}`,
      `  Trigger: ${f.trigger.replace(/\n/g, ' ')}`,
      `  Path: ${f.walkthrough.map((s) => loc(s.file, s.lines[0], s.lines[1])).join(' → ')}`,
      `  Fix: ${f.fix.explanation}${f.fix.patch.trim() ? ` (${f.fix_applies ? 'the patch applies' : 'the patch does not apply'})` : ''}`,
    ].join('\n')).join('\n') : r.codex ? 'None found.' : 'The Codex review did not run.',
    refuted.length ? `${refuted.length} more findings were refuted by the verification.` : '',
    r.summary?.top_risks?.length ? `### Top risks\n${r.summary.top_risks.map((x) => `- ${x.text}`).join('\n')}` : '',
    unexplained.length || r.scope?.not_mentioned?.length || r.scope?.unrelated?.length ? `### Changes to explain\n${[
      ...unexplained.map((u) => `- ${u.unit_id} · ${u.title}: no stated or inferred motivation`),
      ...(r.scope?.not_mentioned ?? []).map((x) => `- ${x.unit_id} · ${units.find((u) => u.unit_id === x.unit_id)?.title ?? ''}: not in the description (${x.reason})`),
      ...(r.scope?.unrelated ?? []).map((x) => `- ${x.unit_id} · ${units.find((u) => u.unit_id === x.unit_id)?.title ?? ''}: looks unrelated to the goal (${x.reason})`),
    ].join('\n')}` : '',
    fails.length ? `### Failed checklist items\n${fails.map((x) => `- ${x.item} ${x.explanation}`).join('\n')}` : '',
    questionsForAuthor.length ? `### Questions for the author\n${questionsForAuthor.map((q) => `- ${q}`).join('\n')}` : '',
    r.story?.steps?.length ? `<details><summary>The PR as a story</summary>\n\n${r.story.steps.map((s, i) => `${i + 1}. **${s.title}.** ${s.explanation}`).join('\n')}\n\n</details>` : '',
    '_Made with prreview. The findings come from AI review stages: check them before you act on them._',
  ];
  return out.filter(Boolean).join('\n\n') + '\n';
}

export async function reportHtml(rep, { threads: withThreads = true, diff: withDiff = true } = {}) {
  const { review, files, r, gh, lineUrl, live, refuted, verdict, units, unitOf, risk, desc, threads, stages, show, title, unexplained, fails, questionsForAuthor } = rep;
  const link = (path, a, b) => {
    const text = `${path}:${a}${b && b !== a ? `-${b}` : ''}`;
    const url = lineUrl(path, a, b);
    return url ? `<a class="mono" href="${esc(url)}">${esc(text)}</a>` : `<span class="mono">${esc(text)}</span>`;
  };
  const excerpt = async (path, a, b) => {
    const lines = (await show(path)).split('\n');
    const from = Math.max(1, a - 2), to = Math.min(lines.length, (b ?? a) + 2);
    return `<pre class="code">${Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i).map((n) => `<span class="${n >= a && n <= (b ?? a) ? 'hl' : ''}">${String(n).padStart(5)}  ${esc(lines[n - 1] ?? '')}</span>`).join('\n')}</pre>`;
  };
  const bug = async (f) => {
    const v = verdict.get(f.id);
    const steps = [];
    for (const [i, s] of f.walkthrough.entries()) steps.push(`<li><div>${link(s.file, s.lines[0], s.lines[1])} — ${mdHtml(s.explanation)}</div>${await excerpt(s.file, s.lines[0], s.lines[1])}</li>`);
    return `<div class="card"><h3>${esc(f.id)} · ${esc(f.title)} ${badge(f.severity, f.severity)} ${badge(v?.verdict ?? 'not verified', v?.verdict ?? '')} ${badge(`confidence ${f.confidence}`)}</h3>
      ${mdHtml(f.summary)}<h4>Trigger</h4><pre class="wrap">${esc(f.trigger)}</pre>
      ${v ? `<h4>Verification</h4>${mdHtml(v.reasons)}` : ''}
      <h4>Path through the code</h4><ol class="steps">${steps.join('')}</ol>
      <h4>Fix</h4>${mdHtml(f.fix.explanation)}${f.fix.patch.trim() ? `${badge(f.fix_applies ? 'the patch applies' : 'the patch does not apply', f.fix_applies ? 'verified' : 'major')}${diffHtml(f.fix.patch.split('\n'))}` : ''}
      ${f.fix.test ? `<details><summary>Test for the fix</summary><pre class="wrap">${esc(f.fix.test)}</pre></details>` : ''}</div>`;
  };
  const card = (u) => `<div class="card"><h3>${esc(u.unit_id)} · ${esc(u.title)} ${badge(u.kind)} ${badge(`why: ${u.why_source}`, u.why_source)}</h3>
    ${mdHtml(u.what)}${u.why ? `<p><b>Why:</b> ${esc(u.why)}</p>` : '<p class="muted">Motivation unknown.</p>'}
    ${u.evidence.map((e) => `<blockquote>${esc(e.quote)}<cite>${esc(e.type)} ${esc(e.ref)}</cite></blockquote>`).join('')}
    ${u.responds_to_review?.length ? `<p>Responds to review: ${u.responds_to_review.map((x, i) => `<a href="${esc(x)}">thread ${i + 1}</a>`).join(', ')}</p>` : ''}
    ${u.questions_for_author.length ? `<ul>${u.questions_for_author.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}</div>`;
  const fileSection = (f) => {
    const d = desc.get(f.path);
    const fileRisk = r.risk?.files?.[f.path];
    const hunks = withDiff ? f.hunks.map((h) => {
      const u = unitOf.get(h.id), k = risk.get(h.id);
      return `<div class="hunk"><div class="muted">${esc(h.id)} · ${link(f.path, h.newStart, h.newStart + Math.max(h.newLines, 1) - 1)}${u ? ` · ${esc(u.unit_id)} ${esc(u.title)}` : ''}${k ? ` · risk ${k.score}: ${esc(k.reasons.join('; '))}` : ''}</div>${diffHtml([`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@ ${h.header}`, ...h.lines])}</div>`;
    }).join('') : '';
    return `<details${withDiff ? '' : ' open'}><summary><span class="mono">${esc(f.status)} ${esc(f.path)}</span> <span class="add">+${f.additions}</span> <span class="del">−${f.deletions}</span>${fileRisk != null ? ` ${badge(`risk ${fileRisk}`)}` : ''}${d ? ` — ${esc(d.summary)}` : ''}</summary>${hunks}</details>`;
  };
  const threadHtml = (t) => {
    const anchor = (t.kind === 'file' ? `File ${t.anchor.file}` : t.kind === 'pr' ? 'The whole PR' : t.kind === 'finding' ? `Finding ${t.anchor.finding}` : t.anchor.ranges.map((x) => `${x.path}:${x.start}-${x.end}`).join(', '))
      + (t.anchor.outdated ? ' (outdated: the code changed after the question)' : '');
    return `<div class="card"><h3>${esc(anchor)}</h3>${t.messages.filter((m) => m.status === 'done').map((m) => (m.role === 'user' ? `<p class="q"><b>Q:</b> ${esc(m.text)}</p>` : `<div class="a">${badge(m.source === 'analysis' ? 'from the analysis' : t.backend)}${mdHtml(m.text)}</div>`)).join('')}</div>`;
  };
  const bugs = [];
  for (const f of live) bugs.push(await bug(f));
  const refutedHtml = [];
  for (const f of refuted) refutedHtml.push(await bug(f));
  const sections = [
    `<section><h2>Summary</h2>${r.summary ? `${mdHtml(r.summary.goal)}${r.summary.top_risks.length ? `<h3>Top risks</h3><ul>${r.summary.top_risks.map((x) => `<li>${mdHtml(x.text)}</li>`).join('')}</ul>` : ''}` : '<p class="muted">The summary stage did not run.</p>'}
      ${questionsForAuthor.length ? `<h3>Questions for the author</h3><ul>${questionsForAuthor.map((q) => `<li>${esc(q)}</li>`).join('')}</ul>` : ''}</section>`,
    `<section><h2>Bugs (${live.length})</h2>${bugs.join('') || `<p class="muted">${r.codex ? 'The Codex review found no bugs.' : 'The Codex review did not run.'}</p>`}
      ${refuted.length ? `<details><summary>Refuted by the verification (${refuted.length})</summary>${refutedHtml.join('')}</details>` : ''}</section>`,
    r.story ? `<section><h2>The PR as a story</h2><ol>${r.story.steps.map((s) => `<li><b>${esc(s.title)}.</b> ${mdHtml(s.explanation)} <span class="muted">${esc(s.units.join(', '))}</span></li>`).join('')}</ol></section>` : '',
    units.length ? `<section><h2>Change units and their motivation</h2>${units.map(card).join('')}</section>` : '',
    unexplained.length || r.scope?.not_mentioned?.length || r.scope?.unrelated?.length ? `<section><h2>Changes to explain</h2><ul>${[
      ...unexplained.map((u) => `<li>${esc(u.unit_id)} · ${esc(u.title)}: motivation unknown</li>`),
      ...(r.scope?.not_mentioned ?? []).map((x) => `<li>${esc(x.unit_id)}: not in the description. ${esc(x.reason)}</li>`),
      ...(r.scope?.unrelated ?? []).map((x) => `<li>${esc(x.unit_id)}: looks unrelated to the goal. ${esc(x.reason)}</li>`),
    ].join('')}</ul></section>` : '',
    r.checklist?.items?.length ? `<section><h2>Checklist</h2><table>${r.checklist.items.map((x) => `<tr><td>${badge(x.verdict, x.verdict)}</td><td>${mdHtml(x.item)}<div class="muted">${esc(x.explanation)}</div></td></tr>`).join('')}</table>${fails.length ? '' : ''}</section>` : '',
    `<section><h2>Files (${files.length})</h2>${files.map(fileSection).join('')}</section>`,
    r.history?.story?.length ? `<section><h2>How the PR was built</h2><ul>${r.history.story.map((x) => `<li>${badge(x.kind.replace('_', ' '))} ${esc(x.text)}${x.unverified ? ' <span class="muted">(no source passed the check)</span>' : ''}</li>`).join('')}</ul></section>` : '',
    r.blast?.symbols?.some((s) => s.users.length) ? `<section><h2>Blast radius</h2>${r.blast.symbols.filter((s) => s.users.length).map((s) => `<details><summary><span class="mono">${esc(s.name)}</span> · ${s.users.length} users</summary><ul>${s.users.slice(0, 30).map((u) => `<li>${link(u.file, u.line)}${u.function ? ` in <span class="mono">${esc(u.function)}</span>` : ''}${u.test ? ' (test)' : ''}</li>`).join('')}</ul></details>`).join('')}</section>` : '',
    withThreads && threads.length ? `<section><h2>Questions and answers (${threads.length})</h2>${threads.map(threadHtml).join('')}</section>` : '',
  ];
  const models = [...new Set(stages.filter((s) => s.backend && s.backend !== 'none').map((s) => `${s.backend}${s.model ? ` ${s.model}` : ''}`))].join(', ');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · prreview</title>
<style>
:root { color-scheme: light dark; --bg: #fff; --fg: #17181c; --muted: #666a75; --line: #dfe2e7; --panel: #f6f7f9; --add: #1a7f37; --del: #cf222e; --accent: #0969da; --hl: #fff3c4; }
@media (prefers-color-scheme: dark) { :root { --bg: #0d0d0f; --fg: #ececf0; --muted: #9a9ca8; --line: #2a2b31; --panel: #141518; --add: #4ac26b; --del: #f47067; --accent: #4c9aff; --hl: #3a3010; } }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 1100px; padding: 24px 16px 60px; background: var(--bg); color: var(--fg); font: 14px/1.5 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
a { color: var(--accent); }
h1 { font-size: 22px; margin: 0 0 4px; } h2 { font-size: 18px; margin: 32px 0 10px; border-bottom: 1px solid var(--line); padding-bottom: 4px; } h3 { font-size: 15px; margin: 0 0 6px; } h4 { margin: 12px 0 4px; font-size: 13px; color: var(--muted); }
.muted { color: var(--muted); } .mono, code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
pre { background: var(--panel); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; overflow-x: auto; white-space: pre; margin: 6px 0; }
pre.wrap { white-space: pre-wrap; overflow-wrap: anywhere; }
.diff .add, .add { color: var(--add); } .diff .del, .del { color: var(--del); } .code .hl { background: var(--hl); display: inline-block; min-width: 100%; }
.card { border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; margin: 10px 0; }
.badge { display: inline-block; padding: 0 7px; border-radius: 9px; font-size: 11px; line-height: 18px; border: 1px solid var(--line); color: var(--muted); font-weight: 400; vertical-align: middle; }
.badge.verified, .badge.stated, .badge.pass { color: var(--add); } .badge.major, .badge.critical, .badge.fail, .badge.refuted { color: var(--del); }
blockquote { margin: 6px 0; padding: 2px 10px; border-left: 3px solid var(--line); color: var(--muted); } cite { display: block; font-size: 11px; font-style: normal; }
details { border: 1px solid var(--line); border-radius: 6px; padding: 6px 10px; margin: 6px 0; } summary { cursor: pointer; }
.hunk { margin: 8px 0; } .steps li { margin-bottom: 8px; } table { border-collapse: collapse; width: 100%; } td { border-bottom: 1px solid var(--line); padding: 6px; vertical-align: top; }
q { quotes: "“" "”"; background: var(--panel); } .q { margin: 6px 0; } .a { margin: 6px 0 12px; }
footer { margin-top: 40px; font-size: 12px; color: var(--muted); }
</style></head><body>
<h1>${esc(title)}</h1>
<div class="muted">${gh ? `<a href="${esc(gh.url)}">${esc(gh.url)}</a> · by ${esc(gh.author)} into ${esc(gh.base)} · ` : ''}head <span class="mono">${esc(review.head.slice(0, 10))}</span> · ${review.commits.length} commits · ${files.length} files · <span class="add">+${files.reduce((n, f) => n + f.additions, 0)}</span> <span class="del">−${files.reduce((n, f) => n + f.deletions, 0)}</span> · analyzed ${esc(review.updated_at)} UTC</div>
${sections.filter(Boolean).join('\n')}
<footer>Made with prreview${models ? ` (${esc(models)})` : ''}. The findings and explanations come from AI review stages: check them before you act on them.</footer>
</body></html>
`;
}

export const reportName = (review, ext) => `prreview-${(review.source.number ? `${review.source.repo}-${review.source.number}` : review.title).replace(/[^\w.-]+/g, '_').slice(0, 80)}.${ext}`;
