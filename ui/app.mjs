// routing, data, live updates and the shared parts of the UI
import { mountView } from './diff.mjs';
import * as views from './views.mjs';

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
  const res = await fetch(path, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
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

export const TABS = [
  ['overview', 'Overview'], ['files', 'Files'], ['walkthrough', 'Walkthrough'], ['bugs', 'Bugs'],
  ['history', 'History'], ['rounds', 'Since my review'], ['blast', 'Blast radius'], ['pipeline', 'Pipeline'],
];

export const link = (tab, ...args) => `#/r/${S.id}/${tab}${args.filter((a) => a != null).map((a) => `/${encodeURIComponent(a)}`).join('')}`;
export const go = (tab, ...args) => (location.hash = link(tab, ...args));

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

// markdown-lite: paragraphs, code, bold, links, `path:line` links and <q ref> quotes with their check
export function md(text, checks = []) {
  const esc = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const okOf = (ref, quote) => checks.find((c) => c.ref === ref && c.quote === quote)?.ok;
  const quotes = [];
  let src = text.replace(/<q ref="([^"]+)">([\s\S]*?)<\/q>/g, (_, ref, quote) => `\u0000${quotes.push({ ref, quote }) - 1}\u0000`);
  const blocks = src.split(/```/);
  const out = blocks.map((b, i) => {
    if (i % 2) return `<pre>${esc(b.replace(/^\w*\n/, ''))}</pre>`;
    return esc(b).split(/\n{2,}/).map((p) => `<p>${p
      .replace(/`([^`]+)`/g, (_, c) => {
        const m = /^([\w./+-]+):(\d+)(?:-(\d+))?$/.exec(c);
        return m ? `<a data-src="${m[1]}" data-line="${m[2]}"><code>${c}</code></a>` : `<code>${c}</code>`;
      })
      .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
      .replace(/(https:\/\/github\.com\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>')
      .replace(/\n/g, '<br>')}</p>`).join('');
  }).join('');
  const node = h('div', { className: 'md' });
  node.innerHTML = out.replace(/\u0000(\d+)\u0000/g, (_, i) => {
    const q = quotes[+i];
    const ok = okOf(q.ref, q.quote);
    return `<span class="qref${ok === false ? ' bad' : ''}" title="${esc(q.ref)}${ok === false ? ' — the quote is not in this source' : ''}">“${esc(q.quote)}”</span>`;
  });
  node.querySelectorAll('a[data-src]').forEach((a) => a.addEventListener('click', () => openSource(a.dataset.src, +a.dataset.line)));
  return node;
}

// full-file viewer in a modal, at the head or the base
export async function openSource(path, line = 1, rev = 'head', highlight = null) {
  const modal = $('modal');
  const host = h('div', { className: 'diffhost' });
  const close = () => { view?.destroy(); modal.hidden = true; modal.replaceChildren(); };
  modal.replaceChildren(h('div', { className: 'box' },
    h('div', { className: 'bar' }, h('b', { className: 'mono grow ellipsis' }, `${path}:${line}`), badge(rev === 'base' ? 'base' : 'PR head', 'unknown'),
      h('button', { onclick: () => openSource(path, line, rev === 'base' ? 'head' : 'base') }, rev === 'base' ? 'Show the PR head' : 'Show the base'),
      h('button', { onclick: close }, 'Close')),
    host));
  modal.hidden = false;
  modal.onclick = (e) => e.target === modal && close();
  let view = null;
  try {
    const { content } = await api('GET', `/api/reviews/${S.id}/source?path=${encodeURIComponent(path)}&rev=${rev}`);
    const end = highlight?.[1] ?? line;
    const css = `${Array.from({ length: Math.max(1, end - (highlight?.[0] ?? line) + 1) }, (_, i) => `[data-line="${(highlight?.[0] ?? line) + i}"]`).join(',')}{background: light-dark(#fff3c4, #3a3010) !important}`;
    view = mountView(host, { kind: 'file', name: path, contents: content }, { css });
    setTimeout(() => view.scrollTo(line), 150);
  } catch (err) {
    host.replaceChildren(h('div', { className: 'empty error' }, err.message));
  }
}

// a thread of questions and answers; `compact` for notes inside the diff
export function threadNode(t, { compact = false } = {}) {
  const box = h('div', { className: compact ? '' : 'card' });
  if (!compact) box.append(h('div', { className: 'head' }, h('span', { className: 't' }, t.kind === 'finding' ? `Codex · ${t.anchor.finding}` : t.anchor.ranges.map((r) => `${r.path}:${r.start}-${r.end}`).join(', ')), badge(t.backend, 'unknown')));
  for (const m of t.messages) {
    const body = m.role === 'user' ? h('div', {}, h('b', {}, 'Q: '), m.text)
      : m.status === 'running' ? h('div', { id: `msg-${m.id}`, className: 'muted' }, m.text || 'Thinking…')
      : m.status === 'failed' ? h('div', { className: 'error' }, m.text)
      : md(m.text, m.checks ?? []);
    box.append(h('div', { className: `msg ${m.role}` }, body));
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
export const QUICK = ['Why did the author make this change?', 'What can this break?', 'Who calls this?', 'Is this tested?', 'Explain this code.'];
export function showPopover() {
  const p = $('popover');
  if (!S.selection.length) return void (p.hidden = true);
  const ask = async (question) => {
    if (!question.trim()) return;
    try {
      await api('POST', `/api/reviews/${S.id}/threads`, { ranges: S.selection, question });
      p.hidden = true;
      toast('The answer appears next to the code.');
      await reload();
    } catch (err) { toast(err.message); }
  };
  const text = h('textarea', { placeholder: 'Ask a question, or write a review comment', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Escape') p.hidden = true; if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) ask(text.value); } });
  const last = S.selection.at(-1);
  p.replaceChildren(
    h('div', { className: 'ranges' }, S.selection.map((r) => `${r.path}:${r.start}${r.end > r.start ? `-${r.end}` : ''}${r.side === 'deletions' ? ' (old)' : ''}`).join(', '),
      h('div', {}, 'Ctrl or Cmd adds a range, also in another file.')),
    h('div', { className: 'quick' }, QUICK.map((q) => h('button', { className: 'small', onclick: () => ask(q) }, q))),
    text,
    h('div', { className: 'row', style: 'margin-top:6px;justify-content:flex-end' },
      h('button', { onclick: () => { S.selection = []; p.hidden = true; } }, 'Cancel'),
      h('button', { title: `A draft comment on ${last.path}:${last.start}-${last.end}`, onclick: async () => {
        if (!text.value.trim()) return toast('Write the comment first.');
        try { await api('POST', `/api/reviews/${S.id}/drafts`, { ...last, text: text.value }); p.hidden = true; toast('Draft saved.'); await reload(); } catch (err) { toast(err.message); }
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
  $('tabs').hidden = true;
  for (const id of ['status', 'gh', 'style', 'export', 'again']) $(id).hidden = true;
  $('title').textContent = '';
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
  Object.assign($('status'), { hidden: false, className: `badge ${r.status}`, textContent: r.status === 'running' && r.progress ? r.progress : r.status, title: r.error ?? '' });
  $('gh').hidden = !r.source.number;
  if (r.source.number) $('gh').href = `https://github.com/${r.source.owner}/${r.source.repo}/pull/${r.source.number}`;
  const busy = ['running', 'queued'].includes(r.status);
  Object.assign($('again'), { hidden: false, textContent: busy ? 'Cancel analysis' : 'Analyze again', className: `small${busy ? '' : ' primary'}`, title: busy ? 'Stop the running analysis' : 'Get the newest commits and run the pipeline again. Unchanged stages come from the cache.' });
  const drafts = S.data.drafts.filter((d) => !d.exported_at).length;
  Object.assign($('export'), { hidden: !(drafts && r.source.number), textContent: `Export ${drafts} drafts`, title: 'Make a pending GitHub review from the drafts' });
  $('style').hidden = false;
  $('style').textContent = S.style === 'split' ? 'Unified view' : 'Split view';
  const findings = (S.results.codex?.findings ?? []).filter((f) => index().verdict.get(f.id)?.verdict !== 'refuted').length;
  const counts = { bugs: findings || null, files: S.data.files.length, threads: null };
  $('tabs').hidden = false;
  $('tabs').replaceChildren(...TABS.map(([tab, label]) => h('a', { href: link(tab), className: S.tab === tab ? 'on' : '' }, label, counts[tab] ? h('span', { className: 'count' }, counts[tab]) : '')));
}

export async function reload() {
  const [data, results] = await Promise.all([api('GET', `/api/reviews/${S.id}`), api('GET', `/api/reviews/${S.id}/results`)]);
  if (data.review.head !== S.data?.review.head) S.files.clear();
  S.data = data;
  S.results = results;
  renderHeader();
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
  }
  renderHeader();
  if (!S.data.review.head && S.tab !== 'pipeline') {
    $('main').replaceChildren(h('div', { className: 'empty' }, S.data.review.status === 'failed' ? h('span', { className: 'error' }, S.data.review.error) : `Analysis: ${S.data.review.progress ?? S.data.review.status}…`, h('div', {}, h('a', { href: link('pipeline') }, 'Open the pipeline'))));
    return;
  }
  await (views[S.tab] ?? views.overview)(app, { refresh: false });
}

export const app = { S, h, $, api, badge, short, toast, md, go, link, fileData, index, openSource, threadNode, onSelect, showPopover, reload };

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

addEventListener('keydown', (e) => {
  S.ctrl = e.ctrlKey || e.metaKey;
  if (e.target.closest?.('input, textarea, select')) return;
  if (e.key === 'Escape') { $('popover').hidden = true; if (!$('modal').hidden) $('modal').querySelector('button:last-child')?.click(); return; }
  if ((e.key === 'c' || e.key === '?') && S.selection.length) { e.preventDefault(); return showPopover(); }
  views.onKey?.(app, e);
});
addEventListener('keyup', (e) => (S.ctrl = e.ctrlKey || e.metaKey));
addEventListener('mousemove', (e) => (S.mouse = { x: e.clientX, y: e.clientY }));
addEventListener('mousedown', (e) => {
  S.ctrl = e.ctrlKey || e.metaKey;
  const path = e.composedPath();
  if (!$('popover').hidden && !path.includes($('popover')) && !path.some((n) => n.classList?.contains('diffhost'))) $('popover').hidden = true;
});
$('again').addEventListener('click', async () => {
  const busy = ['running', 'queued'].includes(S.data.review.status);
  try {
    if (busy) await api('POST', `/api/reviews/${S.id}/cancel`, {});
    else await api('POST', `/api/reviews/${S.id}/run`, { pipeline: S.data.run?.pipeline.split(':')[0] ?? 'full' });
    if (!busy) location.hash = link('pipeline');
  } catch (err) { toast(err.message); }
});
$('export').addEventListener('click', async () => {
  const n = S.data.drafts.filter((d) => !d.exported_at).length;
  if (!confirm(`Make a pending GitHub review with ${n} draft comments? It stays pending until you submit it on GitHub.`)) return;
  try {
    const res = await api('POST', `/api/reviews/${S.id}/export`);
    toast(`Pending review ${res.id} with ${res.comments} comments. Submit it on GitHub.`, 8000);
    await reload();
  } catch (err) { toast(err.message, 8000); }
});
$('style').addEventListener('click', () => {
  S.style = S.style === 'split' ? 'unified' : 'split';
  localStorage.setItem('diffStyle', S.style);
  route();
});
addEventListener('hashchange', () => route().catch((err) => toast(err.message)));
api('GET', '/api/config').then((c) => (S.config = c)).finally(() => route().catch((err) => toast(err.message)));
