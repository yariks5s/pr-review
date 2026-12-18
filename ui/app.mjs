// routing, data, live updates and the shared parts of the UI
import * as views from './views.mjs';
import * as findUI from './find.mjs';

export const $ = (id) => document.getElementById(id);
export function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' || k === 'title' || k.startsWith('data-') || k === 'href' || k === 'target' || k === 'rel') node.setAttribute(k, v);
    else node[k] = v;
  }
  for (const c of children.flat(Infinity)) if (c != null && c !== false) node.append(c instanceof Node ? c : String(c));
  return node;
}
export const badge = (text, cls = text) => h('span', { className: `badge ${cls}` }, text);
export const short = (sha) => (sha ?? '').slice(0, 8);

export async function api(method, path, body) {
  // the server takes POST and PUT only as JSON, which a form on another site cannot send; so they always carry a JSON body
  const write = method === 'POST' || method === 'PUT';
  const res = await fetch(path, { method, headers: write ? { 'content-type': 'application/json' } : {}, body: write ? JSON.stringify(body ?? {}) : undefined });
  const out = await res.json();
  if (!res.ok) throw new Error(out.error);
  return out;
}

export function toast(text, ms = 3500) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// app state; views read it and call app.go() to navigate
export const S = {
  id: null, data: null, results: {}, config: null,
  tab: 'overview', args: [],
  files: new Map(), // path -> file contents and provenance
  selection: [],     // [{path, side, start, end}]
  style: localStorage.getItem('diffStyle') ?? 'split',
  ctrl: false, mouse: { x: 0, y: 0 },
};

for (const key of ['tree', 'side']) {
  const w = localStorage.getItem(`width:${key}`);
  if (w) document.documentElement.style.setProperty(`--${key}-w`, w);
}

export const link = (tab, ...args) => `#/r/${S.id}/${tab}${args.filter((a) => a != null).map((a) => `/${encodeURIComponent(a)}`).join('')}`;
export const go = (tab, ...args) => (location.hash = link(tab, ...args));

// the file that was open last in the Files tab, per review
export function lastFile() {
  try { return localStorage.getItem(`lastFile:${S.id}`); } catch { return null; }
}
export function setLastFile(path) {
  try { if (path) localStorage.setItem(`lastFile:${S.id}`, path); else localStorage.removeItem(`lastFile:${S.id}`); } catch {}
}
// the scroll position of each open file, so that a return to it is where the reviewer left it
export const scrolls = new Map(); // "review:path" -> scrollTop

export async function fileData(path) {
  if (!S.files.has(path)) S.files.set(path, api('GET', `/api/reviews/${S.id}/file?path=${encodeURIComponent(path)}`).catch((err) => { S.files.delete(path); throw err; }));
  return S.files.get(path);
}

// indexes over the data and the results
export function index() {
  const d = S.data, r = S.results;
  const hunks = new Map(), unitOf = new Map(), riskOf = new Map();
  for (const f of d.files) for (const hk of f.hunks) hunks.set(hk.id, { ...hk, path: f.path });
  for (const u of r.units?.units ?? []) for (const id of u.hunks) unitOf.set(id, u);
  for (const x of r.risk?.hunks ?? []) riskOf.set(x.hunk_id, x);
  const commitIndex = new Map(d.commits.map((c, i) => [c.sha, i]));
  const verdict = new Map((r.verify?.results ?? []).map((x) => [x.finding_id, x]));
  return { hunks, unitOf, riskOf, commitIndex, verdict, viewed: new Set(d.viewed) };
}

// markdown-lite with code links: `path:line`, path:line in plain text, and `:line` or (:line) for the last path
const PATH = '(?:[\\w.+-]+/)*[\\w+-][\\w.+-]*\\.[A-Za-z]\\w*';
const INLINE = new RegExp([
  '<q ref="([^"]+)">([\\s\\S]*?)</q>', // 1 ref, 2 quote
  '`([^`]+)`', // 3 code
  '\\*\\*([^*]+)\\*\\*', // 4 bold
  '(https://github\\.com/[^\\s<)]+)', // 5 link
  `(${PATH}):(\\d+)(?:-(\\d+))?`, // 6 path, 7 start, 8 end
  '\\(:(\\d+)(?:-(\\d+))?\\)', // 9 start, 10 end of the last path
].join('|'), 'g');
const CODE_REF = new RegExp(`^(${PATH})(?::(\\d+)(?:-(\\d+))?)?$`);

export function md(text, checks = []) {
  let lastPath = null;
  const codeLink = (path, start, end, label) => {
    lastPath = path;
    return h('a', { className: 'coderef', title: `Open ${path}:${start} in the Files tab`, onclick: () => openSource(path, start, 'head', [start, end ?? start]) }, h('code', {}, label));
  };
  const inline = (str) => {
    const out = [];
    let last = 0;
    for (const m of str.matchAll(INLINE)) {
      if (m.index > last) out.push(str.slice(last, m.index));
      last = m.index + m[0].length;
      if (m[1] != null) {
        const bad = checks.find((c) => c.ref === m[1] && c.quote === m[2])?.ok === false;
        out.push(h('span', { className: `qref${bad ? ' bad' : ''}`, title: `${m[1]}${bad ? ' — the quote is not in this source' : ''}` }, `“${m[2]}”`));
      } else if (m[3] != null) {
        const ref = CODE_REF.exec(m[3]);
        const bare = /^:(\d+)(?:-(\d+))?$/.exec(m[3]);
        if (ref && (ref[2] || ref[1].includes('/'))) out.push(codeLink(ref[1], +(ref[2] ?? 1), ref[3] && +ref[3], m[3]));
        else if (bare && lastPath) out.push(codeLink(lastPath, +bare[1], bare[2] && +bare[2], m[3]));
        else out.push(h('code', {}, m[3]));
      } else if (m[4] != null) out.push(h('b', {}, m[4]));
      else if (m[5] != null) out.push(h('a', { href: m[5], target: '_blank', rel: 'noopener' }, m[5]));
      else if (m[6] != null) out.push(codeLink(m[6], +m[7], m[8] && +m[8], m[0]));
      else if (m[9] != null && lastPath) out.push('(', codeLink(lastPath, +m[9], m[10] && +m[10], `:${m[9]}${m[10] ? `-${m[10]}` : ''}`), ')');
      else out.push(m[0]);
    }
    out.push(str.slice(last));
    return out;
  };
  const node = h('div', { className: 'md' });
  text.split('```').forEach((block, i) => {
    if (i % 2) return node.append(h('pre', {}, block.replace(/^\w*\n/, '')));
    for (const para of block.split(/\n{2,}/)) {
      const lines = para.split('\n').filter((l) => l.trim());
      if (!lines.length) continue;
      if (lines.every((l) => /^\s*[-*] /.test(l))) node.append(h('ul', {}, lines.map((l) => h('li', {}, inline(l.replace(/^\s*[-*] /, ''))))));
      else node.append(h('p', {}, lines.flatMap((l, j) => [j ? h('br') : '', ...inline(l)])));
    }
  });
  return node;
}

// opens code in the Files tab; a short path from an AI answer is resolved first
// a GitHub comment as GitHub rendered it, with only plain tags and http(s) links kept
const DROP = new Set(['script', 'style', 'iframe', 'frame', 'object', 'embed', 'form', 'input', 'button', 'textarea', 'select', 'svg', 'math', 'template', 'link', 'meta', 'base', 'noscript', 'source']);
const KEEP = new Set('a b blockquote br code dd del details div dl dt em h1 h2 h3 h4 h5 h6 hr i img kbd li ol p picture pre s span strong sub summary sup table tbody td th thead tr ul'.split(' '));
const ATTRS = { a: ['href', 'title'], img: ['src', 'alt', 'width', 'height', 'align', 'title'], details: ['open'], td: ['colspan', 'rowspan', 'align'], th: ['colspan', 'rowspan', 'align'] };
const httpUrl = (v) => { try { const u = new URL(v, 'https://github.com/'); return /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; } };
export function ghBody(c) {
  // a comment collected before the HTML was collected: drop the HTML comments and tags of the markdown
  if (c.html == null) return md(c.body.replace(/<!--[\s\S]*?-->/g, '').replace(/<\/?(?:details|summary|picture|source|img|dl|dd|dt|br|div|span|p|sub|sup|b|i|a)\b[^>]*>/gi, ''));
  const t = document.createElement('template');
  t.innerHTML = c.html;
  for (const el of t.content.querySelectorAll('*')) {
    const tag = el.localName;
    if (DROP.has(tag)) { el.remove(); continue; }
    if (!KEEP.has(tag)) { el.replaceWith(...el.childNodes); continue; }
    for (const { name } of [...el.attributes]) if (!ATTRS[tag]?.includes(name)) el.removeAttribute(name);
    for (const name of ['href', 'src']) {
      if (!el.hasAttribute(name)) continue;
      const url = httpUrl(el.getAttribute(name));
      if (url) el.setAttribute(name, url); else el.removeAttribute(name);
    }
    if (tag === 'a') Object.assign(el, { target: '_blank', rel: 'noopener noreferrer' });
  }
  return h('div', { className: 'md ghbody' }, t.content);
}

export async function openSource(path, line = 1, rev = 'head', range = null) {
  const [start, end] = range ?? [line, line];
  const target = `L${start}${end > start ? `-${end}` : ''}`;
  let paths = S.data.files.some((f) => f.path === path) ? [path] : S.data.files.filter((f) => f.path.endsWith(`/${path}`)).map((f) => f.path);
  if (paths.length !== 1) {
    try { paths = (await api('GET', `/api/reviews/${S.id}/resolve?path=${encodeURIComponent(path)}`)).paths; } catch (err) { return toast(err.message); }
  }
  if (!paths.length) return toast(`There is no ${path} at the PR head.`);
  if (paths.length === 1) return go('files', paths[0], target);
  // several files end with this path: let the reviewer choose
  const p = $('popover');
  p.replaceChildren(h('div', { className: 'ranges' }, `${paths.length} files end with ${path}:`),
    ...paths.map((x) => h('div', {}, h('a', { className: 'mono', onclick: () => { p.hidden = true; go('files', x, target); } }, x))));
  p.style.left = `${Math.min(S.mouse.x + 10, innerWidth - 400)}px`;
  p.style.top = `${Math.min(S.mouse.y + 10, innerHeight - 260)}px`;
  p.hidden = false;
}

// a thread of questions and answers; `compact` for notes inside the diff
export function threadNode(t, { compact = false } = {}) {
  const box = h('div', { className: compact ? '' : 'card' });
  const by = t.messages.some((m) => m.source === 'agent') ? t.backend : 'analysis';
  const title = t.kind === 'finding' ? `Codex · ${t.anchor.finding}` : t.kind === 'file' ? `File · ${t.anchor.file.split('/').pop()}` : t.kind === 'pr' ? 'The whole PR' : t.anchor.ranges.map((r) => `${r.path}:${r.start}-${r.end}`).join(', ');
  if (!compact) box.append(h('div', { className: 'head' }, h('span', { className: 't' }, title), badge(by, 'unknown')));
  const old = t.anchor.outdated;
  if (old) box.append(h('div', { className: 'outdated' }, `The code changed after this question. It was about ${old.ranges.map((r) => `${r.path.split('/').pop()}:${r.start}-${r.end}`).join(', ')} at ${short(old.head)}.`));
  if (t.kind === 'finding' && t.anchor.head && t.anchor.head !== S.data.review.head) box.append(h('div', { className: 'outdated' }, `About a bug that the analysis of ${short(t.anchor.head)} found.`));
  const busy = t.messages.some((m) => m.status === 'running');
  for (const [i, m] of t.messages.entries()) {
    const body = m.role === 'user' ? h('div', {}, h('b', {}, 'Q: '), m.text)
      : m.status === 'running' ? h('div', { id: `msg-${m.id}`, className: 'muted' }, m.text || 'Thinking…')
      : m.status === 'failed' ? h('div', { className: 'error' }, m.text)
      : md(m.text, m.checks ?? []);
    // an instant answer from the analysis can go to the AI for a deeper one
    const question = t.messages[i - 1]?.text;
    const deeper = m.source === 'analysis' && !busy && i === t.messages.length - 1 && h('div', { className: 'row', style: 'margin-top:4px' },
      badge('from the analysis', 'done'),
      h('button', { className: 'small', onclick: async () => { try { await api('POST', `/api/threads/${t.id}`, { question }); await reload(); } catch (err) { toast(err.message); } } }, 'Ask the AI for more'));
    // what the answer cost: its time, and what the agent read and ran
    const cost = m.stats && h('div', { className: 'muted', style: 'font-size:11px' }, [`${m.stats.seconds} s`, m.stats.reads && `${m.stats.reads} ${m.stats.reads === 1 ? 'file' : 'files'} read`, m.stats.commands && `${m.stats.commands} ${m.stats.commands === 1 ? 'command' : 'commands'}`].filter(Boolean).join(' · '));
    box.append(h('div', { className: `msg ${m.role}` }, body, deeper || '', cost || ''));
  }
  const input = h('input', { className: 'grow', placeholder: 'Ask a follow-up question', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Enter') send(); } });
  const send = async () => {
    if (!input.value.trim()) return;
    try { await api('POST', `/api/threads/${t.id}`, { question: input.value.trim() }); input.value = ''; await reload(); } catch (err) { toast(err.message); }
  };
  box.append(h('div', { className: 'row', style: 'margin-top:6px' }, input, h('button', { className: 'small', onclick: send }, 'Ask'),
    h('button', { className: 'small', onclick: async () => { await api('DELETE', `/api/threads/${t.id}`); await reload(); } }, 'Delete')));
  return box;
}

// the popover over a selection of lines: questions and a draft comment
const quick = () => S.config?.quick ?? [];
// a cancel, an Escape, a sent question or a saved draft ends the selection, and its lines lose the mark
function dropSelection() {
  $('popover').hidden = true;
  S.selection = [];
  views.clearSelection();
}
export function showPopover() {
  const p = $('popover');
  if (!S.selection.length) return void (p.hidden = true);
  const ask = async (question) => {
    if (!question.trim()) return;
    try {
      const thread = await api('POST', `/api/reviews/${S.id}/threads`, { ranges: S.selection, question });
      dropSelection();
      toast(thread.messages.some((m) => m.source === 'analysis') ? 'Answered from the analysis, next to the code.' : 'The answer appears next to the code.');
      await reload();
    } catch (err) { toast(err.message); }
  };
  const text = h('textarea', { placeholder: 'Ask a question, or write a review comment', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Escape') dropSelection(); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ask(text.value); } });
  const last = S.selection.at(-1);
  p.replaceChildren(
    h('div', { className: 'ranges' }, S.selection.map((r) => `${r.path}:${r.start}${r.end > r.start ? `-${r.end}` : ''}${r.side === 'deletions' ? ' (old)' : ''}`).join(', '),
      h('div', {}, 'Ctrl or Cmd adds a range, also in another file.')),
    h('div', { className: 'quick', title: 'These answers come from the analysis at once. Then "Ask the AI for more" gives a deeper answer.' }, quick().map((q) => h('button', { className: 'small', onclick: () => ask(q) }, `⚡ ${q}`))),
    text,
    h('div', { className: 'row', style: 'margin-top:6px;justify-content:flex-end' },
      h('button', { onclick: dropSelection }, 'Cancel'),
      h('button', { title: `A draft comment on ${last.path}:${last.start}-${last.end}`, onclick: async () => {
        if (!text.value.trim()) return toast('Write the comment first.');
        try { await api('POST', `/api/reviews/${S.id}/drafts`, { ...last, text: text.value }); dropSelection(); toast('Draft saved.'); await reload(); } catch (err) { toast(err.message); }
      } }, 'Draft comment'),
      h('button', { className: 'primary', onclick: () => ask(text.value) }, 'Ask')));
  p.style.left = `${Math.min(S.mouse.x + 10, innerWidth - 400)}px`;
  p.style.top = `${Math.min(S.mouse.y + 10, innerHeight - 260)}px`;
  p.hidden = false;
  text.focus();
}

export function onSelect(range) {
  if (S.ctrl) S.selection = [...S.selection.filter((r) => !(r.path === range.path && r.side === range.side && r.start === range.start)), range];
  else S.selection = [range];
  showPopover();
}

// start page
async function showStart() {
  for (const id of ['status', 'gh', 'export', 'ask', 'more', 'menu', 'notice']) $(id).hidden = true;
  $('title').textContent = '';
  $('meta').textContent = '';
  document.title = 'prreview';
  const rows = await api('GET', '/api/reviews');
  const pipelines = () => h('select', { title: 'quick: no Codex review; bugs: only the units and the Codex review' }, (S.config?.pipelines ?? ['full']).map((p) => h('option', { value: p, selected: p === 'full' }, p)));
  const start = (form, error, body) => async (e) => {
    e.preventDefault();
    error.textContent = '';
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
    const button = form.querySelector('button');
    button.disabled = true;
    try { const { id } = await api('POST', '/api/reviews', body()); location.hash = `#/r/${id}/pipeline`; } catch (err) { error.textContent = err.message; button.disabled = false; }
  };
  const url = h('input', { className: 'grow', placeholder: 'https://github.com/owner/repo/pull/123, owner/repo#123 or 123', autofocus: true });
  const prPipeline = pipelines(), prError = h('div', { className: 'error' });
  const prForm = h('form', { className: 'row' }, url, prPipeline, h('button', { className: 'primary' }, 'Start review'));
  prForm.onsubmit = start(prForm, prError, () => ({ url: url.value, pipeline: prPipeline.value }));
  const field = (placeholder, value = '') => h('input', { placeholder, value, style: 'min-width:120px' });
  const dir = field('/path/to/repository'), base = field('base, for example master', 'master'), head = field('head, for example my-branch');
  const localPipeline = pipelines(), localError = h('div', { className: 'error' });
  const localForm = h('form', { className: 'row' }, h('span', { className: 'grow row' }, dir, base, head), localPipeline, h('button', {}, 'Start review'));
  localForm.onsubmit = start(localForm, localError, () => ({ dir: dir.value, base: base.value, head: head.value, pipeline: localPipeline.value }));
  $('main').replaceChildren(h('div', { className: 'page' }, h('div', { className: 'inner' },
    h('h2', {}, 'Start a review'),
    prForm, prError,
    h('details', { style: 'margin-top:10px' }, h('summary', { className: 'muted' }, 'A local branch, with no GitHub data'), h('div', { style: 'margin-top:8px' }, localForm, localError)),
    h('p', { className: 'muted' }, 'The analysis runs in the background. The pipeline page shows its progress, and the browser shows a notification when it is ready.'),
    h('h2', { style: 'margin-top:24px' }, 'Reviews'),
    rows.length ? h('table', {}, h('tr', {}, h('th', {}, 'Pull request'), h('th', {}, 'Status'), h('th', {}, 'Updated'), h('th', {})),
      rows.map((r) => h('tr', {},
        h('td', {}, h('a', { href: `#/r/${r.id}/overview` }, r.title ?? r.key), h('div', { className: 'muted mono' }, r.key), r.error ? h('div', { className: 'error' }, r.error) : ''),
        h('td', {}, badge(r.status === 'running' && r.progress ? r.progress : r.status, r.status)),
        h('td', { className: 'muted' }, r.updated_at),
        h('td', {}, h('button', { className: 'small', onclick: async () => { if (confirm(`Delete the review of ${r.key}?`)) { await api('DELETE', `/api/reviews/${r.id}`); showStart(); } } }, 'Delete')))))
      : h('p', { className: 'muted' }, 'No reviews yet.'))));
}

function renderHeader() {
  const r = S.data.review;
  $('title').textContent = r.title ?? r.key;
  document.title = `${r.title ?? r.key} · prreview`;
  const add = S.data.files.reduce((n, f) => n + f.additions, 0), del = S.data.files.reduce((n, f) => n + f.deletions, 0);
  $('meta').replaceChildren(r.source.number ? `${r.source.owner}/${r.source.repo} #${r.source.number}` : 'local branch', ` · ${S.data.files.length} files · `,
    h('span', { className: 'plus' }, `+${add}`), ' ', h('span', { className: 'minus' }, `−${del}`));
  // the status shows only when it asks for attention
  Object.assign($('status'), { hidden: r.status === 'done', className: `badge ${r.status}`, textContent: r.status === 'running' && r.progress ? r.progress : r.status, title: r.error ?? '' });
  $('gh').hidden = !r.source.number;
  if (r.source.number) $('gh').href = `https://github.com/${r.source.owner}/${r.source.repo}/pull/${r.source.number}`;
  $('ask').hidden = false;
  $('more').hidden = false;
  const drafts = S.data.drafts.filter((d) => !d.exported_at).length;
  Object.assign($('export'), { hidden: !(drafts && r.source.number), textContent: `Export ${drafts} ${drafts === 1 ? 'draft' : 'drafts'}`, title: 'Make a pending GitHub review from the drafts' });
  renderNotice();
}

// the actions that a review needs less often
function showMenu() {
  const m = $('menu');
  if (!m.hidden) return void (m.hidden = true);
  const busy = ['running', 'queued'].includes(S.data.review.status);
  const item = (label, hint, fn) => h('button', { onclick: () => { m.hidden = true; fn(); } }, h('span', {}, label), hint ? h('span', { className: 'muted' }, hint) : '');
  m.replaceChildren(
    item(busy ? 'Cancel the analysis' : 'Analyze again', busy ? '' : 'new commits, cached stages', analyzeAgain),
    item('Share…', 'HTML, Markdown, JSON', () => shareDialog()),
    item(S.style === 'split' ? 'Unified view' : 'Split view', '', toggleStyle),
    item('Open a file…', 'Ctrl+P', () => quickOpen()),
    item('Pipeline', 'stages, cost, traces', () => go('pipeline')));
  const b = $('more').getBoundingClientRect();
  Object.assign(m.style, { top: `${b.bottom + 4}px`, right: `${innerWidth - b.right}px` });
  m.hidden = false;
}

async function analyzeAgain() {
  const busy = ['running', 'queued'].includes(S.data.review.status);
  try {
    if (busy) await api('POST', `/api/reviews/${S.id}/cancel`, {});
    else await api('POST', `/api/reviews/${S.id}/run`, { pipeline: S.data.run?.pipeline.split(':')[0] ?? 'full' });
  } catch (err) { toast(err.message); }
}

function toggleStyle() {
  S.style = S.style === 'split' ? 'unified' : 'split';
  localStorage.setItem('diffStyle', S.style);
  route();
}

// new commits after the analysis, and results that are still of an older head
function renderNotice() {
  const r = S.data.review;
  const busy = ['running', 'queued'].includes(r.status);
  const stale = Object.entries(S.data.heads ?? {}).filter(([, head]) => head && head !== r.head);
  const update = (label) => h('button', { className: 'small primary', onclick: async () => {
    try { await api('POST', `/api/reviews/${S.id}/run`, { pipeline: S.data.run?.pipeline.split(':')[0] ?? 'full' }); S.upstream = null; } catch (err) { toast(err.message); }
  } }, label);
  const parts = [];
  const newer = S.upstream?.newer && !busy;
  if (newer) parts.push(h('div', {}, h('b', {}, 'New commits'), ` since the analysis: ${short(r.head)} → ${short(S.upstream.head)}.`, update('Update the analysis')));
  if (S.upstream?.error) parts.push(h('div', { className: 'muted' }, `Cannot check for new commits: ${S.upstream.error}`));
  if (stale.length) {
    const heads = [...new Set(stale.map(([, head]) => short(head)))].join(', ');
    parts.push(h('div', { title: stale.map(([s]) => s).join(', ') }, `${busy ? 'Updating' : 'Not updated'}: ${stale.length} ${stale.length === 1 ? 'result is' : 'results are'} from ${heads}. They show only the hunks that did not change.`, busy || newer ? '' : update('Analyze again')));
  }
  $('notice').hidden = !parts.length;
  $('notice').replaceChildren(...parts);
}

// a push of the author after the analysis
async function checkUpstream() {
  const id = S.id;
  if (!id || !S.data?.review.head) return;
  const res = await api('GET', `/api/reviews/${id}/upstream`).catch((err) => ({ error: err.message }));
  if (S.id !== id) return;
  S.upstream = res;
  renderNotice();
}
setInterval(() => { if (!document.hidden) checkUpstream(); }, 180000);

export async function reload() {
  const [data, results] = await Promise.all([api('GET', `/api/reviews/${S.id}`), api('GET', `/api/reviews/${S.id}/results`)]);
  const moved = data.review.head !== S.data?.review.head;
  if (moved) S.files.clear();
  S.data = data;
  S.results = results;
  renderHeader();
  if (moved) checkUpstream();
  await views[S.tab]?.(app, { refresh: true });
}

async function route() {
  $('popover').hidden = true;
  const m = /^#\/r\/(\d+)(?:\/(\w+))?((?:\/[^/]*)*)$/.exec(location.hash);
  if (!m) return showStart();
  const id = +m[1];
  S.tab = m[2] ?? 'overview';
  S.args = (m[3] ?? '').split('/').slice(1).map(decodeURIComponent);
  if (id !== S.id) {
    S.id = id;
    S.data = null;
    S.files.clear();
    S.selection = [];
    const [data, results] = await Promise.all([api('GET', `/api/reviews/${id}`), api('GET', `/api/reviews/${id}/results`)]);
    S.data = data;
    S.results = results;
    S.upstream = null;
    checkUpstream();
  }
  renderHeader();
  if (!S.data.review.head && S.tab !== 'pipeline') {
    $('main').replaceChildren(h('div', { className: 'empty' }, S.data.review.status === 'failed' ? h('span', { className: 'error' }, S.data.review.error) : `Analysis: ${S.data.review.progress ?? S.data.review.status}…`, h('div', {}, h('a', { href: link('pipeline') }, 'Open the pipeline'))));
    return;
  }
  await (views[S.tab] ?? views.overview)(app, { refresh: false });
}

// a question about a whole file or the whole PR; file: the path to offer, or null
const SUGGEST = {
  file: ['What does this file do in the PR?', 'What can the changes in this file break?', 'What should I check first in this file?'],
  pr: ['What is the riskiest part of this PR?', 'Is anything missing from this PR?', 'Where else in the code base should this change be made?'],
};
export function askDialog({ file = null, question = '' } = {}) {
  if (!S.id) return;
  const p = $('palette');
  let scope = file ? 'file' : 'pr';
  const close = () => { p.hidden = true; p.replaceChildren(); };
  const text = h('textarea', { placeholder: 'Your question', value: question, style: 'min-height:90px', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Escape') close(); if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) send(); } });
  const chips = h('div', { className: 'quick' });
  const drawChips = () => chips.replaceChildren(...SUGGEST[scope].map((q) => h('button', { className: 'small', onclick: () => { text.value = q; text.focus(); } }, q)));
  const radio = (value, label) => h('label', { className: 'row', style: 'gap:6px;cursor:pointer' },
    h('input', { type: 'radio', name: 'scope', checked: scope === value, onchange: () => { scope = value; drawChips(); } }), label);
  const send = async () => {
    const question = text.value.trim();
    if (!question) return toast('Write the question first.');
    try {
      await api('POST', `/api/reviews/${S.id}/threads`, scope === 'file' ? { file, question } : { scope: 'pr', question });
      close();
      toast(scope === 'file' ? 'The answer appears in the side panel of the file.' : 'The answer appears on the Overview tab.');
      if (scope === 'pr' && S.tab !== 'overview') go('overview'); else await reload();
    } catch (err) { toast(err.message); }
  };
  p.replaceChildren(h('div', { className: 'box', style: 'padding:12px' },
    h('div', { className: 'row', style: 'margin-bottom:8px' }, h('b', { className: 'grow' }, 'Ask the AI'),
      h('button', { className: 'small', onclick: close }, 'Close')),
    h('div', { className: 'row', style: 'gap:16px;margin-bottom:8px' },
      file ? radio('file', h('span', {}, 'This file: ', h('span', { className: 'mono' }, file.split('/').pop()))) : '',
      radio('pr', 'The whole PR and the code base')),
    chips, text,
    h('div', { className: 'row', style: 'justify-content:flex-end;margin-top:8px' }, h('span', { className: 'muted grow', style: 'font-size:12px' }, 'Ctrl+Enter to ask'), h('button', { className: 'primary', onclick: send }, 'Ask'))));
  // a click on the backdrop closes; a handler that returns false would cancel the clicks on the radio labels
  p.onclick = (e) => { if (e.target === p) close(); };
  p.hidden = false;
  drawChips();
  text.focus();
}

// share: an HTML report, a Markdown summary or the data; nothing leaves the machine until the reviewer sends it
export function shareDialog() {
  if (!S.id) return;
  const p = $('palette');
  const close = () => { p.hidden = true; p.replaceChildren(); };
  const threads = h('input', { type: 'checkbox', checked: true });
  const diff = h('input', { type: 'checkbox', checked: true });
  const url = (ext, download) => `/api/reviews/${S.id}/report.${ext}?threads=${threads.checked ? 1 : 0}&diff=${diff.checked ? 1 : 0}${download ? '&download=1' : ''}`;
  const out = h('div');
  const copyMarkdown = async () => {
    const text = await (await fetch(url('md'))).text();
    try {
      await navigator.clipboard.writeText(text);
      toast('The Markdown summary is in the clipboard.');
    } catch {
      // the clipboard needs a secure page; then the text is shown to copy by hand
      const area = h('textarea', { value: text, style: 'min-height:200px;font-family:monospace;font-size:12px', onkeydown: (e) => e.stopPropagation() });
      out.replaceChildren(h('div', { className: 'muted', style: 'margin:8px 0 4px' }, 'Copy the text:'), area);
      area.select();
    }
  };
  const action = (label, note, onclick) => h('div', { className: 'row', style: 'padding:6px 0;border-top:1px solid var(--line)' },
    h('div', { className: 'grow' }, h('b', {}, label), h('div', { className: 'muted', style: 'font-size:12px' }, note)), onclick);
  p.replaceChildren(h('div', { className: 'box', style: 'padding:12px' },
    h('div', { className: 'row', style: 'margin-bottom:8px' }, h('b', { className: 'grow' }, 'Share the analysis'), h('button', { className: 'small', onclick: close }, 'Close')),
    h('div', { className: 'row', style: 'gap:16px;margin-bottom:8px' },
      h('label', { className: 'row', style: 'gap:6px;cursor:pointer' }, threads, 'Questions and answers'),
      h('label', { className: 'row', style: 'gap:6px;cursor:pointer' }, diff, 'The diff of each file')),
    action('HTML report', 'One file with no external parts. Anyone can open it in a browser.',
      h('span', { className: 'row' }, h('button', { className: 'small', onclick: () => window.open(url('html'), '_blank', 'noopener') }, 'Open'), h('button', { className: 'small primary', onclick: () => (location.href = url('html', true)) }, 'Download'))),
    action('Markdown summary', 'The goal, the bugs, the risks and the questions, for a PR comment, Slack or an issue.',
      h('span', { className: 'row' }, h('button', { className: 'small', onclick: copyMarkdown }, 'Copy'), h('button', { className: 'small', onclick: () => (location.href = url('md', true)) }, 'Download'))),
    action('Data (JSON)', 'All the stage outputs, the commits, the files and the threads.',
      h('button', { className: 'small', onclick: () => (location.href = url('json', true)) }, 'Download')),
    out,
    h('div', { className: 'muted', style: 'font-size:12px;margin-top:8px' }, 'The files hold the code of the PR and the AI answers. prreview does not send them anywhere: you choose where they go.')));
  p.onclick = (e) => { if (e.target === p) close(); };
  p.hidden = false;
}

// quick open (Ctrl+P): any file of the repository at the PR head
export function quickOpen() {
  if (!S.id) return;
  const p = $('palette');
  let results = [], active = 0, timer = null, seq = 0;
  const list = h('div', { className: 'results' });
  const input = h('input', { placeholder: 'Open a file of the repository by name or path', spellcheck: false });
  const close = () => { p.hidden = true; p.replaceChildren(); };
  const open = (path) => { close(); go('files', path); };
  const draw = () => list.replaceChildren(...(results.length ? results.map((r, i) => h('div', { className: `result${i === active ? ' on' : ''}`, onmousedown: (e) => { e.preventDefault(); open(r.path); } },
    h('span', { className: 'mono' }, r.path.split('/').pop()), h('span', { className: 'muted mono ellipsis grow' }, ` ${r.path.slice(0, r.path.lastIndexOf('/') + 1)}`),
    r.recent ? badge('recent', 'unknown') : '', r.changed ? badge('changed', 'done') : r.related ? badge('related', 'running') : ''))
    : [h('div', { className: 'muted', style: 'padding:8px 12px' }, input.value.trim() ? 'No file matches.' : 'Type a name, a path, or letters of it, for example "fpd".')]));
  // with no query: the recent files, then the changed files
  const recent = () => {
    let tabs = [];
    try { tabs = JSON.parse(localStorage.getItem(`tabs:${S.id}`) ?? '[]'); } catch {}
    const list = [...tabs].reverse().map((path) => ({ path, changed: S.data.files.some((f) => f.path === path), recent: true }));
    return [...list, ...S.data.files.filter((f) => !tabs.includes(f.path)).map((f) => ({ path: f.path, changed: true }))];
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) { results = recent(); active = 0; return draw(); }
    timer = setTimeout(async () => {
      const mine = ++seq;
      const res = await api('GET', `/api/reviews/${S.id}/find?q=${encodeURIComponent(q)}`).catch((err) => (toast(err.message), { paths: [] }));
      if (mine !== seq) return;
      results = res.paths;
      active = 0;
      draw();
    }, 60);
  });
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') close();
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = Math.max(0, Math.min(results.length - 1, active + (e.key === 'ArrowDown' ? 1 : -1)));
      draw();
      list.querySelector('.on')?.scrollIntoView({ block: 'nearest' });
    }
    if (e.key === 'Enter' && results[active]) open(results[active].path);
  });
  input.addEventListener('blur', () => setTimeout(close, 150));
  results = recent();
  p.replaceChildren(h('div', { className: 'box' }, input, list));
  p.hidden = false;
  draw();
  input.focus();
}

export const app = { S, h, $, api, badge, short, toast, md, ghBody, go, link, fileData, index, openSource, threadNode, onSelect, showPopover, reload, quickOpen, askDialog, shareDialog, lastFile, setLastFile, scrolls };

// live updates
let pending = null;
const scheduleReload = () => {
  clearTimeout(pending);
  pending = setTimeout(() => reload().catch((err) => toast(err.message)), 400);
};
const events = new EventSource('/api/events');
events.onmessage = (e) => {
  const ev = JSON.parse(e.data);
  if (!S.id) {
    if (ev.type === 'review' && location.hash.length <= 2) showStart();
    return;
  }
  if (ev.type === 'delta') {
    const node = findDeep(`msg-${ev.messageId}`);
    if (node) {
      node.textContent = (node.dataset.started ? node.textContent : '') + ev.delta;
      node.dataset.started = '1';
    }
    return;
  }
  if (ev.type === 'trace') return ev.reviewId === S.id && views.onTrace?.(app, ev);
  if (ev.type === 'review' && ev.id === S.id && S.data) {
    const was = S.data.review.status;
    Object.assign(S.data.review, { status: ev.status, progress: ev.progress, error: ev.error });
    renderHeader();
    if (ev.status === 'done' && was === 'running' && document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      new Notification('prreview', { body: `${ev.title ?? ev.key} is ready` });
    }
    if (ev.status !== was) scheduleReload();
    return;
  }
  if (ev.reviewId === S.id && (ev.type === 'thread' || (ev.type === 'stage' && ['done', 'cached', 'failed', 'skipped', 'cancelled'].includes(ev.status)))) scheduleReload();
  if (ev.reviewId === S.id && ev.type === 'stage' && S.tab === 'pipeline') scheduleReload();
};

// an element by id, also inside the shadow roots of the renderer
const deepCache = new Map();
function findDeep(id) {
  const cached = deepCache.get(id);
  if (cached?.isConnected) return cached;
  const walk = (root) => {
    const direct = root.getElementById?.(id);
    if (direct) return direct;
    for (const n of root.querySelectorAll('*')) if (n.shadowRoot) { const f = walk(n.shadowRoot); if (f) return f; }
    return null;
  };
  const found = walk(document);
  if (found) deepCache.set(id, found);
  return found;
}

// the actions of the right-click menu and of their keys
const codeActions = {
  symbol: (word, kind) => views.goSymbol(app, word, kind),
  find: (text) => views.findInView(app, text),
  search: (text) => views.openSearch(app, text),
  ask: (word) => askDialog({ question: word ? `What is \`${word}\`, and how does this PR change or use it?` : '' }),
};
const inCode = (e) => e.composedPath().some((n) => n.classList?.contains('diffhost'));
addEventListener('contextmenu', (e) => {
  if (!S.id || !inCode(e)) return;
  const at = findUI.wordAt(e);
  if (!at) return;
  e.preventDefault();
  S.word = at.word;
  $('tip').hidden = true;
  findUI.showMenu(app, e, at, codeActions);
});
addEventListener('keydown', (e) => {
  S.ctrl = e.ctrlKey || e.metaKey;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'p' && S.id) { e.preventDefault(); return quickOpen(); }
  if (mod && e.shiftKey && e.key.toLowerCase() === 'f' && S.id) { e.preventDefault(); return views.openSearch(app); }
  if (mod && !e.shiftKey && e.key.toLowerCase() === 'f' && S.id && views.findInView(app)) return e.preventDefault();
  if (e.key === 'F3' && S.id) { e.preventDefault(); return findUI.findNext(e.shiftKey ? -1 : 1); }
  if (e.key === 'F12' && S.id && S.word) { e.preventDefault(); return codeActions.symbol(S.word, mod ? 'implementations' : e.shiftKey ? 'references' : 'definitions'); }
  if (e.target.closest?.('input, textarea, select')) return;
  if (e.key === 'Escape' && !$('ctx').hidden) { $('ctx').hidden = true; return; }
  if (e.key === 'Escape' && !$('popover').hidden) { if (S.selection.length) dropSelection(); else $('popover').hidden = true; return; }
  if (e.key === 'Escape' && findUI.FIND.open) { findUI.closeFind(); return; }
  if (e.key === 'Escape') $('menu').hidden = true;
  if (e.key === 't' && !e.ctrlKey && !e.metaKey && !e.altKey && S.id) { e.preventDefault(); return quickOpen(); }
  if ((e.key === 'c' || e.key === '?') && S.selection.length) { e.preventDefault(); return showPopover(); }
  views.onKey?.(app, e);
});
addEventListener('keyup', (e) => (S.ctrl = e.ctrlKey || e.metaKey));
addEventListener('mousemove', (e) => (S.mouse = { x: e.clientX, y: e.clientY }));
addEventListener('mousedown', (e) => {
  S.ctrl = e.ctrlKey || e.metaKey;
  if (!e.composedPath().includes($('ctx'))) $('ctx').hidden = true;
  // F12 and its variants act on the name that was clicked last
  if (e.button === 0 && inCode(e)) S.word = findUI.wordAt(e)?.word ?? null;
  const path = e.composedPath();
  if (!$('popover').hidden && !path.includes($('popover')) && !path.some((n) => n.classList?.contains('diffhost'))) $('popover').hidden = true;
});
$('ask').addEventListener('click', () => askDialog({ file: S.tab === 'files' ? S.args[0] ?? S.data?.files[0]?.path ?? null : null }));
$('more').addEventListener('click', (e) => { e.stopPropagation(); showMenu(); });
addEventListener('click', (e) => { if (!e.composedPath().includes($('menu'))) $('menu').hidden = true; });
$('export').addEventListener('click', async () => {
  const n = S.data.drafts.filter((d) => !d.exported_at).length;
  if (!confirm(`Make a pending GitHub review with ${n} draft ${n === 1 ? 'comment' : 'comments'}? It stays pending until you submit it on GitHub.`)) return;
  try {
    const res = await api('POST', `/api/reviews/${S.id}/export`);
    toast(`Pending review ${res.id} with ${res.comments} ${res.comments === 1 ? 'comment' : 'comments'}. Submit it on GitHub.`, 8000);
    await reload();
  } catch (err) { toast(err.message, 8000); }
});
addEventListener('hashchange', () => route().catch((err) => toast(err.message)));
api('GET', '/api/config').then((c) => (S.config = c)).finally(() => route().catch((err) => toast(err.message)));
