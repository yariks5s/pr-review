// the tabs of a review page
import { commitColor, mountView, prefetch, rangeCss, riskColor } from './diff.mjs';
import { patchOf, splitByStep } from './steps.mjs';

const ON = { view: null, key: null }; // the current diff view and the key handler of the tab

const kindBadge = (k) => k && `<span class="badge">${k}</span>`;
const fileOfHunk = (id) => id.slice(0, id.lastIndexOf('#'));
const lineRange = (hk, side) => (side === 'deletions' ? [hk.oldStart, hk.oldStart + Math.max(hk.oldLines, 1) - 1] : [hk.newStart, hk.newStart + Math.max(hk.newLines, 1) - 1]);

// a drag handle that sets the width of the pane before it ('tree') or after it ('side')
function gutter(app, key) {
  const g = app.h('div', { className: 'gutter', title: 'Drag to resize. Double-click to reset.' });
  g.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    g.setPointerCapture(e.pointerId);
    g.classList.add('on');
    const pane = key === 'tree' ? g.previousElementSibling : g.nextElementSibling;
    const start = e.clientX, width = pane.getBoundingClientRect().width;
    const move = (ev) => {
      const dx = ev.clientX - start;
      const w = Math.max(160, Math.min(innerWidth * 0.6, key === 'tree' ? width + dx : width - dx));
      document.documentElement.style.setProperty(`--${key}-w`, `${Math.round(w)}px`);
    };
    g.addEventListener('pointermove', move);
    g.addEventListener('pointerup', () => {
      g.removeEventListener('pointermove', move);
      g.classList.remove('on');
      localStorage.setItem(`width:${key}`, document.documentElement.style.getPropertyValue(`--${key}-w`));
    }, { once: true });
  });
  g.addEventListener('dblclick', () => {
    document.documentElement.style.removeProperty(`--${key}-w`);
    localStorage.removeItem(`width:${key}`);
  });
  return g;
}

function layout(app, ...parts) {
  ON.view?.destroy();
  ON.view = null;
  ON.key = null;
  app.$('main').replaceChildren(...parts);
}

function evidenceNode(app, e) {
  const { h } = app;
  const ref = e.type === 'commit' ? `commit ${e.ref.slice(0, 10)}` : e.type === 'code' ? e.ref : e.type === 'pr_body' ? 'PR description' : e.ref;
  const target = /^https:\/\//.test(e.ref) ? h('a', { href: e.ref, target: '_blank', rel: 'noopener' }, ref)
    : e.type === 'code' ? h('a', { onclick: () => { const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(e.ref); if (m) app.openSource(m[1], +m[2], 'head', [+m[2], +(m[3] ?? m[2])]); } }, ref) : ref;
  return h('div', {}, h('div', { className: 'muted', style: 'font-size:12px' }, e.type, ' · ', target), h('div', { className: `quote${e.reason ? ' bad' : ''}`, title: e.reason ?? '' }, e.quote));
}

function unitCard(app, u, { compact = false } = {}) {
  const { h, badge } = app;
  if (!u) return h('div', { className: 'muted' }, 'No intent card: the units stage did not run yet.');
  return h('div', { className: 'card' },
    h('div', { className: 'head' }, h('span', { className: 't' }, `${u.unit_id} · ${u.title}`), badge(u.kind, 'unknown'), badge(`why: ${u.why_source}`, u.why_source)),
    h('div', {}, u.what),
    u.why ? h('div', { style: 'margin-top:4px' }, h('b', {}, 'Why: '), u.why) : h('div', { className: 'muted', style: 'margin-top:4px' }, 'Motivation unknown.'),
    u.downgraded ? h('div', { className: 'muted', style: 'font-size:12px' }, 'The model said "stated", but no quote of the author passed the check.') : '',
    compact ? '' : u.evidence.map((e) => evidenceNode(app, e)),
    !compact && u.responds_to_review?.length ? h('div', { style: 'margin-top:4px' }, 'Responds to review: ', u.responds_to_review.map((url, i) => h('a', { href: url, target: '_blank', rel: 'noopener' }, `thread ${i + 1} `))) : '',
    !compact && u.questions_for_author?.length ? h('div', { style: 'margin-top:4px' }, h('b', {}, 'Questions for the author'), h('ul', {}, u.questions_for_author.map((q) => h('li', {}, q)))) : '');
}

function commitRow(app, c, i) {
  const { h, short } = app;
  const body = h('pre', { className: 'muted', hidden: true }, c.body || '(no message body)');
  return h('div', {},
    h('div', { className: `commit${c.baseMerge ? ' merge' : ''}`, style: 'cursor:pointer', onclick: () => (body.hidden = !body.hidden), title: c.baseMerge ? 'A merge of the base branch: only its conflict resolution belongs to the PR' : c.subject },
      h('span', { className: 'dot', style: `background:${commitColor(i)}` }), h('span', { className: 'mono muted' }, short(c.sha)), h('span', { className: 'subject' }, c.subject)),
    body);
}

// ---------- overview ----------

function squarify(items, x, y, w, hgt) {
  // items: [{value}] sorted by value desc; returns [{item, x, y, w, h}]
  const out = [];
  let rest = items.filter((i) => i.value > 0);
  const total = rest.reduce((n, i) => n + i.value, 0);
  const scale = (w * hgt) / (total || 1);
  const worst = (row, side) => {
    const s = row.reduce((n, i) => n + i.value * scale, 0);
    return Math.max(...row.map((i) => Math.max((side * side * i.value * scale) / (s * s), (s * s) / (side * side * i.value * scale))));
  };
  while (rest.length) {
    const side = Math.min(w, hgt);
    let row = [rest[0]];
    let i = 1;
    while (i < rest.length && worst([...row, rest[i]], side) <= worst(row, side)) row.push(rest[i++]);
    rest = rest.slice(i);
    const s = row.reduce((n, it) => n + it.value * scale, 0);
    const thick = s / side;
    let off = 0;
    for (const it of row) {
      const len = (it.value * scale) / thick;
      out.push(w >= hgt ? { item: it, x, y: y + off, w: thick, h: len } : { item: it, x: x + off, y, w: len, h: thick });
      off += len;
    }
    if (w >= hgt) { x += thick; w -= thick; } else { y += thick; hgt -= thick; }
  }
  return out;
}

function treemap(app) {
  const { S } = app;
  const scores = S.results.risk?.files ?? {};
  const items = S.data.files.map((f) => ({ value: f.additions + f.deletions || 1, f })).sort((a, b) => b.value - a.value);
  const W = 1060, H = 300;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', '100%');
  for (const r of squarify(items, 0, 0, W, H)) {
    const g = document.createElementNS(NS, 'g');
    g.style.cursor = 'pointer';
    g.addEventListener('click', () => app.go('files', r.item.f.path));
    const rect = document.createElementNS(NS, 'rect');
    Object.entries({ x: r.x + 1, y: r.y + 1, width: Math.max(0, r.w - 2), height: Math.max(0, r.h - 2), rx: 4, fill: scores[r.item.f.path] == null ? 'var(--panel2)' : riskColor(scores[r.item.f.path]), 'fill-opacity': 0.55 }).forEach(([k, v]) => rect.setAttribute(k, v));
    const title = document.createElementNS(NS, 'title');
    title.textContent = `${r.item.f.path}\n+${r.item.f.additions} −${r.item.f.deletions}\nrisk: ${scores[r.item.f.path] ?? 'not scored'}`;
    g.append(rect, title);
    if (r.w > 60 && r.h > 18) {
      const t = document.createElementNS(NS, 'text');
      t.setAttribute('x', r.x + 6); t.setAttribute('y', r.y + 15);
      t.textContent = r.item.f.path.split('/').pop().slice(0, Math.floor(r.w / 7));
      g.append(t);
    }
    svg.append(g);
  }
  return svg;
}

// the questions about the whole PR, with a field to ask one
function prQuestions(app) {
  const { S, h, api, toast } = app;
  const list = S.data.threads.filter((t) => t.kind === 'pr');
  const input = h('input', { className: 'grow', placeholder: 'Ask about the whole PR or the code base, for example: Is anything missing from this PR?', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Enter') send(); } });
  const send = async () => {
    if (!input.value.trim()) return;
    try { await api('POST', `/api/reviews/${S.id}/threads`, { scope: 'pr', question: input.value.trim() }); input.value = ''; await app.reload(); } catch (err) { toast(err.message); }
  };
  return h('div', { style: 'margin-top:14px' }, h('div', { className: 'row' }, input, h('button', { className: 'primary', onclick: send }, 'Ask')),
    list.length ? [h('h3', {}, 'Questions about the PR'), list.map((t) => app.threadNode(t))] : '');
}

export function overview(app) {
  const { S, h, badge, index } = app;
  const { review, github, files, commits, run } = S.data;
  const r = S.results;
  const ix = index();
  const firstHunk = (u) => u?.hunks[0];
  const unitLink = (id) => {
    const u = r.units?.units.find((x) => x.unit_id === id);
    return u ? h('a', { href: app.link('files', fileOfHunk(firstHunk(u)), firstHunk(u)) }, `${id} · ${u.title}`) : id;
  };
  const findings = r.codex?.findings ?? [];
  const live = findings.filter((f) => ix.verdict.get(f.id)?.verdict !== 'refuted');
  const failed = (run?.stages ?? []).filter((s) => s.status === 'failed');
  const add = files.reduce((n, f) => n + f.additions, 0), del = files.reduce((n, f) => n + f.deletions, 0);
  const notMentioned = r.scope?.not_mentioned ?? [], unrelated = r.scope?.unrelated ?? [];
  const unexplained = (r.units?.units ?? []).filter((u) => u.why_source === 'unknown');
  layout(app, h('div', { className: 'page' }, h('div', { className: 'inner' },
    h('div', { className: 'row' },
      github ? h('span', {}, `#${github.pr.number} by `, h('b', {}, github.pr.author), ` into ${github.pr.base}`) : h('span', { className: 'muted' }, 'local review'),
      h('span', { className: 'muted' }, `${commits.length} commits · ${files.length} files · `), h('span', { className: 'plus mono' }, `+${add}`), h('span', { className: 'minus mono' }, `−${del}`),
      (github?.pr.labels ?? []).map((l) => badge(l, 'unknown'))),
    failed.length ? h('div', { className: 'card', style: 'margin-top:10px' }, h('b', { className: 'error' }, `${failed.length} stages failed: `), failed.map((s) => s.stage).join(', '), ' · ', h('a', { href: app.link('pipeline') }, 'open the pipeline')) : '',
    prQuestions(app),
    h('h3', {}, 'Summary'),
    r.summary ? h('div', {}, h('p', {}, r.summary.goal),
      r.summary.top_risks.length ? h('div', {}, h('b', {}, 'Top risks'), h('ul', {}, r.summary.top_risks.map((x) => h('li', {}, x.text, ' ', x.hunks.filter((id) => ix.hunks.has(id)).map((id) => h('a', { href: app.link('files', fileOfHunk(id), id), className: 'mono', style: 'margin-left:6px' }, id)))))) : '',
      r.summary.questions_for_author.length ? h('div', {}, h('b', {}, 'Questions for the author'), h('ul', {}, r.summary.questions_for_author.map((q) => h('li', {}, q)))) : '')
      : h('p', { className: 'muted' }, 'The summary stage did not run yet.'),
    h('h3', {}, `Bugs (${live.length})`),
    r.codex ? (live.length ? h('ul', {}, live.map((f) => h('li', {}, badge(f.severity), ' ', badge(ix.verdict.get(f.id)?.verdict ?? 'not verified', ix.verdict.get(f.id)?.verdict ?? 'unknown'), ' ', h('a', { href: app.link('bugs', f.id) }, f.title))))
      : h('p', { className: 'muted' }, 'Codex found no bugs.')) : h('p', { className: 'muted' }, 'The Codex review did not run yet.'),
    findings.length > live.length ? h('p', { className: 'muted' }, `${findings.length - live.length} findings were refuted by the verification.`) : '',
    h('h3', {}, 'Story'),
    r.story ? h('ol', {}, r.story.steps.map((s, i) => h('li', {}, h('a', { href: app.link('walkthrough', i) }, s.title), s.mechanical ? h('span', { className: 'muted' }, ' (mechanical)') : '')))
      : h('p', { className: 'muted' }, 'The story stage did not run yet.'),
    h('h3', {}, 'Risk by file'),
    h('div', { className: 'legend' }, h('span', {}, 'size: changed lines'), h('span', {}, 'color: risk, green to red'), r.risk ? '' : h('span', {}, '(the risk stage did not run yet)')),
    treemap(app),
    h('h3', {}, 'Unexplained changes'),
    unexplained.length || notMentioned.length || unrelated.length ? h('ul', {},
      unexplained.map((u) => h('li', {}, badge('motivation unknown', 'unknown'), ' ', unitLink(u.unit_id))),
      notMentioned.map((x) => h('li', {}, badge('not in the description', 'inferred'), ' ', unitLink(x.unit_id), h('span', { className: 'muted' }, ` — ${x.reason}`))),
      unrelated.map((x) => h('li', {}, badge('unrelated to the goal', 'failed'), ' ', unitLink(x.unit_id), h('span', { className: 'muted' }, ` — ${x.reason}`))))
      : h('p', { className: 'muted' }, r.units ? 'Each change unit has a motivation.' : 'The units stage did not run yet.'),
    h('h3', {}, 'Checklist'),
    r.checklist ? (r.checklist.items.length ? h('table', {}, r.checklist.items.map((x) => h('tr', {}, h('td', {}, badge(x.verdict)), h('td', {}, app.md(x.item), h('div', { className: 'muted' }, x.explanation), x.evidence.map((e) => evidenceNode(app, e))))))
      : h('p', { className: 'muted' }, r.checklist.note)) : h('p', { className: 'muted' }, 'The checklist stage did not run yet.'))));
}

// ---------- files ----------

// the left panel: the changed files, or an explorer of the whole repository at the head
function treeNode(app, current) {
  const { S, h } = app;
  const mode = localStorage.getItem('treeMode') ?? 'changed';
  const setMode = (m) => { localStorage.setItem('treeMode', m); app.$('tree').replaceWith(treeNode(app, current)); };
  const tree = h('nav', { id: 'tree' },
    h('div', { className: 'treebar' },
      h('button', { className: `small${mode === 'changed' ? ' primary' : ''}`, onclick: () => setMode('changed') }, `Changed ${S.data.files.length}`),
      h('button', { className: `small${mode === 'all' ? ' primary' : ''}`, onclick: () => setMode('all') }, 'All files'),
      h('span', { className: 'grow' }),
      h('button', { className: 'small', title: 'Open any file of the repository (Ctrl+P or t)', onclick: () => app.quickOpen() }, '⌕ Open')));
  if (mode === 'all') explorer(app, tree, current);
  else changedFiles(app, tree, current);
  return tree;
}

function changedFiles(app, tree, current) {
  const { S, h, index } = app;
  const ix = index();
  const desc = new Map((S.results.files?.files ?? []).map((f) => [f.path, f]));
  const scores = S.results.risk?.files ?? {};
  const byDir = new Map();
  for (const f of S.data.files) {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(f);
  }
  for (const [dir, list] of byDir) {
    if (dir) tree.append(h('div', { className: 'dir mono' }, `${dir}/`));
    for (const f of list) {
      const left = f.hunks.filter((hk) => !ix.viewed.has(hk.hash)).length;
      const d = desc.get(f.path);
      tree.append(h('a', { className: `file${f.path === current ? ' on' : ''}`, href: app.link('files', f.path), title: `${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}${d ? `\n\n${d.summary}\n(${d.kind})` : ''}${scores[f.path] != null ? `\nrisk: ${scores[f.path]}` : ''}` },
        h('span', { className: 'dot', style: `background:${scores[f.path] == null ? 'var(--line)' : riskColor(scores[f.path])}` }),
        h('span', { className: `st ${f.status}` }, f.status),
        h('span', { className: 'name mono' }, f.path.split('/').pop()),
        left && left < f.hunks.length ? h('span', { className: 'unviewed', title: 'hunks not viewed' }, left) : left === 0 && f.hunks.length ? h('span', { className: 'muted', title: 'all hunks viewed' }, '✓') : '',
        h('span', { className: 'plus mono' }, `+${f.additions}`), h('span', { className: 'minus mono' }, `−${f.deletions}`)));
    }
  }
}

// the repository at the head; a directory loads when it opens, and the directories of the open file are open
const lsCache = new Map(); // "review:head:dir" -> entries
const expandedKey = (app) => `expanded:${app.S.id}`;
function explorer(app, tree, current) {
  const { S, h, api } = app;
  let open;
  try { open = new Set(JSON.parse(localStorage.getItem(expandedKey(app)) ?? '[]')); } catch { open = new Set(); }
  if (current) for (let i = current.indexOf('/'); i > 0; i = current.indexOf('/', i + 1)) open.add(current.slice(0, i));
  const save = () => { try { localStorage.setItem(expandedKey(app), JSON.stringify([...open])); } catch {} };
  const ls = (dir) => {
    const key = `${S.id}:${S.data.review.head}:${dir}`;
    if (!lsCache.has(key)) lsCache.set(key, api('GET', `/api/reviews/${S.id}/ls?dir=${encodeURIComponent(dir)}`).then((r) => r.entries).catch((err) => { lsCache.delete(key); throw err; }));
    return lsCache.get(key);
  };
  const render = async (dir, depth, into) => {
    let entries;
    try { entries = await ls(dir); } catch (err) { return into.append(h('div', { className: 'error', style: `padding-left:${12 + depth * 12}px` }, err.message)); }
    for (const e of entries) {
      const pad = `padding-left:${8 + depth * 12}px`;
      if (e.type === 'dir') {
        const children = h('div');
        const row = h('a', { className: 'file entry', style: pad, title: e.path },
          h('span', { className: 'chev' }, open.has(e.path) ? '▾' : '▸'), h('span', { className: `name mono${e.changed ? ' changed' : ''}` }, `${e.name}/`));
        row.addEventListener('click', async () => {
          if (open.has(e.path)) { open.delete(e.path); children.replaceChildren(); row.firstChild.textContent = '▸'; }
          else { open.add(e.path); row.firstChild.textContent = '▾'; await render(e.path, depth + 1, children); }
          save();
        });
        into.append(row, children);
        if (open.has(e.path)) await render(e.path, depth + 1, children);
      } else if (e.type === 'submodule') {
        into.append(h('div', { className: 'file entry muted', style: pad, title: `${e.path} is a submodule` }, h('span', { className: 'chev' }, ''), h('span', { className: 'name mono' }, `${e.name} (submodule)`)));
      } else {
        into.append(h('a', { className: `file entry${e.path === current ? ' on' : ''}`, style: pad, href: app.link('files', e.path), title: e.path },
          h('span', { className: 'chev' }, ''), h('span', { className: `name mono${e.changed ? ' changed' : ''}` }, e.name), e.changed ? h('span', { className: 'unviewed', title: 'changed by the PR' }, '●') : ''));
      }
    }
  };
  const body = h('div');
  tree.append(body);
  render('', 0, body).then(() => tree.querySelector('.file.on')?.scrollIntoView({ block: 'center' }));
}

// the open files above the editor, like the tabs of an editor
const tabsKey = (app) => `tabs:${app.S.id}`;
function openTabs(app, current) {
  const { h } = app;
  let tabs;
  try { tabs = JSON.parse(localStorage.getItem(tabsKey(app)) ?? '[]'); } catch { tabs = []; }
  if (current && !tabs.includes(current)) tabs = [...tabs, current].slice(-12);
  const save = () => { try { localStorage.setItem(tabsKey(app), JSON.stringify(tabs)); } catch {} };
  save();
  const strip = h('div', { className: 'tabsbar' });
  for (const path of tabs) {
    const changed = app.S.data.files.some((f) => f.path === path);
    strip.append(h('a', { className: `tab${path === current ? ' on' : ''}${changed ? '' : ' outside'}`, href: app.link('files', path), title: `${path}${changed ? '' : '\nnot changed in this PR'}` },
      h('span', { className: 'mono' }, path.split('/').pop()),
      h('span', { className: 'x', title: 'Close', onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        const i = tabs.indexOf(path);
        tabs = tabs.filter((p) => p !== path);
        save();
        if (path === current) {
          const next = tabs[Math.min(i, tabs.length - 1)] ?? app.S.data.files[0]?.path ?? null;
          app.setLastFile(next);
          app.go('files', next);
        }
        else strip.replaceWith(openTabs(app, current));
      } }, '×')));
  }
  return strip;
}


// notes inside the diff: question threads, drafts and GitHub threads of one file
function fileNotes(app, path, file) {
  const { S } = app;
  const notes = [];
  for (const t of S.data.threads.filter((t) => t.kind === 'code')) {
    const r = t.anchor.ranges.filter((x) => x.path === path).at(-1);
    if (r) notes.push({ key: `t${t.id}`, side: r.side, line: r.end, kind: 'thread', t });
  }
  for (const d of S.data.drafts.filter((d) => d.path === path)) notes.push({ key: `d${d.id}`, side: d.side, line: d.end_line, kind: 'draft', d });
  for (const [i, t] of (S.data.github?.threads ?? []).entries()) {
    if (t.path !== path || !(t.line ?? t.originalLine) || t.outdated) continue;
    notes.push({ key: `g${i}`, side: t.side === 'LEFT' ? 'deletions' : 'additions', line: t.line ?? t.originalLine, kind: 'github', t });
  }
  return notes.filter((n) => (n.side === 'deletions' ? file.old : file.new).split('\n').length >= n.line);
}

function renderNote(app, n) {
  const { h, md, api, threadNode, toast } = app;
  if (!n) return h('div');
  if (n.kind === 'thread') return h('div', { className: 'pr-note' }, h('div', { className: 'h' }, `Question · ${n.t.messages.some((m) => m.source === 'agent') ? n.t.backend : 'answered from the analysis'}`), threadNode(n.t, { compact: true }));
  if (n.kind === 'github') {
    return h('div', { className: 'pr-note' }, h('div', { className: 'h' }, 'GitHub thread', n.t.resolved ? ' · resolved' : ''),
      n.t.comments.map((c) => h('div', { style: 'margin:3px 0' }, h('b', {}, c.author ?? 'someone'), ': ', md(c.body.slice(0, 1200)), h('a', { href: c.url, target: '_blank', rel: 'noopener', style: 'font-size:12px' }, 'open'))));
  }
  const d = n.d;
  const box = h('div', { className: 'pr-note draft' });
  const old = d.outdated && JSON.parse(d.outdated);
  const show = () => box.replaceChildren(h('div', { className: 'h' }, `Draft comment · lines ${d.start_line}-${d.end_line}${d.exported_at ? ` · exported to review ${d.export_ref}` : ''}`),
    old ? h('div', { className: 'outdated' }, `The code changed after you wrote this draft on lines ${old.start}-${old.end} at ${app.short(old.head)}. Edit it to export it.`) : '', md(d.body),
    d.exported_at ? '' : h('div', { style: 'display:flex;gap:6px;justify-content:flex-end' },
      h('button', { onclick: async () => { await api('DELETE', `/api/drafts/${d.id}`); await app.reload(); } }, 'Delete'),
      h('button', { onclick: edit }, 'Edit')));
  const edit = () => {
    const ta = h('textarea', { value: d.body, onkeydown: (e) => e.stopPropagation() });
    box.replaceChildren(ta, h('div', { style: 'display:flex;gap:6px;justify-content:flex-end;margin-top:4px' }, h('button', { onclick: show }, 'Cancel'),
      h('button', { onclick: async () => { try { await api('PUT', `/api/drafts/${d.id}`, { text: ta.value }); await app.reload(); } catch (err) { toast(err.message); } } }, 'Save')));
  };
  show();
  return box;
}

// the questions about a whole file, with a button to ask one
function fileQuestions(app, path) {
  const { S, h } = app;
  const list = S.data.threads.filter((t) => t.kind === 'file' && t.anchor.file === path);
  return h('div', { style: 'margin:10px 0' },
    list.length ? [h('h3', {}, 'Questions about this file'), list.map((t) => app.threadNode(t))] : '',
    h('button', { className: 'small', onclick: () => app.askDialog({ file: path }) }, 'Ask about this file'));
}

// a collapsed section of the side panel; the open state of each kind of section is remembered
function section(app, key, title, count, body, open = false) {
  const { h } = app;
  const saved = localStorage.getItem(`section:${key}`);
  const node = h('details', { className: 'sec', open: saved == null ? open : saved === '1' }, h('summary', {}, title, count != null ? h('span', { className: 'muted' }, ` ${count}`) : ''), h('div', { className: 'sec-body' }, body));
  node.addEventListener('toggle', () => localStorage.setItem(`section:${key}`, node.open ? '1' : '0'));
  return node;
}

function sidePanel(app, path, hunk, file) {
  const { S, h, badge, index, api, short } = app;
  const ix = index();
  const side = h('aside', { id: 'side' });
  const add = (...children) => side.append(h('div', {}, ...children));
  const f = S.data.files.find((x) => x.path === path);
  const desc = (S.results.files?.files ?? []).find((x) => x.path === path);
  const fileThreads = fileQuestions(app, path);
  if (!hunk) {
    add(h('h3', {}, 'File'), desc ? h('div', {}, desc.summary, ' ', badge(desc.kind, 'unknown')) : h('div', { className: 'muted' }, 'No description yet.'),
      h('p', { className: 'muted', style: 'font-size:12px' }, 'Click a line to see its hunk. Select lines to ask a question.'), fileThreads);
    return side;
  }
  const hk = ix.hunks.get(hunk);
  const unit = ix.unitOf.get(hunk);
  const risk = ix.riskOf.get(hunk);
  const viewed = ix.viewed.has(hk.hash);
  const [ns, ne] = lineRange(hk, 'additions'), [os, oe] = lineRange(hk, 'deletions');
  const shas = [];
  for (const [sideName, [s, e]] of [['additions', [ns, ne]], ['deletions', [os, oe]]]) {
    for (const [a, b, sha] of file?.provenance[sideName] ?? []) if (a <= e && b >= s && !shas.includes(sha)) shas.push(sha);
  }
  const commits = shas.map((sha) => S.data.commits[ix.commitIndex.get(sha)] ?? { sha, subject: '?', body: '' });
  const ghThreads = (S.data.github?.threads ?? []).filter((t) => t.path === path && (t.line ?? t.originalLine) >= ns - 3 && (t.line ?? t.originalLine) <= ne + 3);
  const openThreads = ghThreads.filter((t) => !t.resolved).length;
  const blast = (S.results.blast?.symbols ?? []).filter((s) => s.defined_in.some((d) => d.file === path && d.line >= ns - 1 && d.line <= ne));
  const hunkText = file ? file.new.split('\n').slice(ns - 1, ne).join('\n') : '';
  const related = (S.results.codex?.related_code ?? []).filter((x) => x.symbol && hunkText.includes(x.symbol));
  const findings = (S.results.codex?.findings ?? []).filter((fd) => ix.verdict.get(fd.id)?.verdict !== 'refuted' && fd.walkthrough.some((s) => s.file === path && s.lines[0] <= ne && (s.lines[1] ?? s.lines[0]) >= ns));
  const threads = S.data.threads.filter((t) => t.kind === 'code' && t.anchor.ranges.some((r) => r.path === path && (r.side === 'deletions' ? r.start <= oe && r.end >= os : r.start <= ne && r.end >= ns)));
  const origin = h('div');
  const findOrigin = async () => {
    origin.replaceChildren(h('div', { className: 'muted' }, 'Looking…'));
    try {
      const list = await api('GET', `/api/reviews/${S.id}/origin?path=${encodeURIComponent(path)}&start=${os}&end=${oe}`);
      origin.replaceChildren(...list.map((o) => h('div', { style: 'margin:6px 0' },
        o.pr ? h('div', {}, h('a', { href: o.pr.url, target: '_blank', rel: 'noopener' }, `#${o.pr.number} ${o.pr.title}`), o.pr.intro ? h('div', { className: 'muted' }, o.pr.intro) : '') : '',
        h('div', { className: 'muted', style: 'font-size:12px' }, h('span', { className: 'mono' }, short(o.sha)), ` ${o.summary} · ${o.lines} lines`, o.boundary ? ' · shallow history boundary' : ''))));
      if (!list.length) origin.replaceChildren(h('div', { className: 'muted' }, 'No lines.'));
    } catch (err) { origin.replaceChildren(h('div', { className: 'error' }, err.message)); }
  };
  const details = unit && [
    h('div', {}, unit.what),
    unit.downgraded ? h('div', { className: 'muted', style: 'font-size:12px' }, 'The model said "stated", but no quote of the author passed the check.') : '',
    unit.evidence.map((e) => evidenceNode(app, e)),
    unit.responds_to_review?.length ? h('div', {}, 'Responds to review: ', unit.responds_to_review.map((url, i) => h('a', { href: url, target: '_blank', rel: 'noopener' }, `thread ${i + 1} `))) : '',
  ];
  add(
    // what matters first: the hunk, its purpose, its bugs
    h('div', { className: 'row', style: 'margin-top:10px' },
      h('span', { className: 'grow ellipsis', title: `${hunk}\nnew ${ns}-${ne}, old ${os}-${oe}${hk.header ? `\n${hk.header}` : ''}` }, h('b', {}, `Hunk ${f.hunks.findIndex((x) => x.id === hunk) + 1}`), h('span', { className: 'muted' }, ` of ${f.hunks.length} · lines ${hk.newLines ? `${ns}-${ne}` : `${os}-${oe} (old)`}`)),
      risk ? h('span', { className: 'badge', style: `background:${riskColor(risk.score)};color:#fff;border:none`, title: [...risk.reasons, ...risk.signals].join('\n') }, `risk ${risk.score}`) : '',
      h('button', { className: 'small', onclick: async () => { await api('POST', `/api/reviews/${S.id}/viewed`, { hash: hk.hash, viewed: !viewed }); await app.reload(); } }, viewed ? 'Viewed ✓' : 'Mark viewed')),
    unit ? h('div', { className: 'intent' },
      h('div', { className: 'row' }, h('b', { className: 'grow' }, unit.title), badge(unit.why_source, unit.why_source)),
      unit.why ? h('div', {}, unit.why) : h('div', { className: 'muted' }, 'Motivation unknown.'))
      : h('div', { className: 'muted', style: 'margin:8px 0' }, 'No intent card yet.'),
    findings.length ? h('div', { className: 'bugs-here' }, findings.map((fd) => h('div', {}, badge(fd.severity), ' ', h('a', { href: app.link('bugs', fd.id) }, fd.title)))) : '',
    threads.length ? threads.map((t) => app.threadNode(t)) : '',
    fileThreads,
    // the rest is collapsed
    unit ? section(app, 'intent', 'Intent details', unit.evidence.length ? `· ${unit.evidence.length} quotes` : null, details) : '',
    unit?.questions_for_author?.length ? section(app, 'questions', 'Questions for the author', unit.questions_for_author.length, h('ul', {}, unit.questions_for_author.map((q) => h('li', {}, q)))) : '',
    section(app, 'commits', 'Commits', commits.length ? `${commits.length} · ${commits.at(-1).subject}` : '0',
      commits.length ? commits.map((c) => commitRow(app, c, ix.commitIndex.get(c.sha) ?? 0)) : h('div', { className: 'muted' }, 'No commit found for these lines.')),
    ghThreads.length ? section(app, `github`, 'GitHub threads', `${ghThreads.length}${openThreads ? `, ${openThreads} open` : ''}`,
      ghThreads.map((t) => h('div', { className: 'card' }, h('div', { className: 'head' }, h('span', { className: 't' }, `line ${t.line ?? t.originalLine}`), t.resolved ? badge('resolved', 'done') : badge('open', 'running')),
        t.comments.map((c) => h('div', { style: 'margin:4px 0' }, h('b', {}, c.author ?? '?'), ' ', h('a', { href: c.url, target: '_blank', rel: 'noopener', className: 'muted' }, c.at?.slice(0, 10)), app.md(c.body.slice(0, 800)))))), openThreads > 0) : '',
    risk ? section(app, 'risk', 'Why this risk', null, h('ul', {}, [...risk.reasons, ...risk.signals.map((x) => `signal: ${x}`)].map((x) => h('li', {}, x)))) : '',
    f.status !== 'A' && hk.oldLines > 0 ? section(app, 'origin', 'Who wrote the replaced lines', null, [h('button', { className: 'small', onclick: findOrigin }, 'Find the PR'), origin]) : '',
    blast.length || related.length ? section(app, 'users', 'Users of the changed code', blast.reduce((n, s) => n + s.users.length, 0) + related.length, [
      blast.map((s) => h('div', { style: 'margin:4px 0' }, h('div', { className: 'row' }, h('b', { className: 'mono grow' }, s.name), h('a', { href: app.link('blast', s.name) }, 'graph')),
        s.users.slice(0, 6).map((u) => h('div', { className: 'mono ellipsis', style: 'font-size:12px' }, h('a', { onclick: () => app.openSource(u.file, u.line) }, `${u.file}:${u.line}`), u.test ? ' (test)' : '')),
        s.users.length > 6 ? h('div', { className: 'muted', style: 'font-size:12px' }, `and ${s.users.length - 6} more`) : '')),
      related.map((x) => h('div', { className: 'mono ellipsis', style: 'font-size:12px', title: x.why_relevant }, h('a', { onclick: () => app.openSource(x.file, x.lines[0], 'head', x.lines) }, `${x.file}:${x.lines.join('-')}`), ` ${x.relation} (Codex)`)),
    ]) : '');
  return side;
}

export async function files(app, { refresh }) {
  const { S, h, index } = app;
  const ix = index();
  let [path, target] = S.args;
  const lines = /^L(\d+)(?:-(\d+))?$/.exec(target ?? '');
  const range = lines && [+lines[1], +(lines[2] ?? lines[1])];
  // the Files tab with no file opens the file that was open last
  if (!path) path = app.lastFile() ?? undefined;
  // a link from an answer or the blast radius can point at a file that the PR does not change
  if (path && !S.data.files.some((f) => f.path === path)) return outsideFile(app, path, range);
  if (!path || !S.data.files.some((f) => f.path === path)) path = S.data.files[0]?.path;
  if (!path) return layout(app, h('div', { className: 'empty' }, 'The PR has no changed files.'));
  const hunkFromTarget = target && ix.hunks.has(target) ? target : null;

  // a refresh keeps the diff and replaces the tree and the side panel
  if (refresh && ON.view && ON.path === path && ON.style === S.style && S.data.review.head === ON.head && ON.target === target) {
    const file = await app.fileData(path);
    app.$('tree').replaceWith(treeNode(app, path));
    app.$('side').replaceWith(sidePanel(app, path, ON.hunk, file));
    ON.view.setNotes(fileNotes(app, path, file));
    return;
  }

  const f = S.data.files.find((x) => x.path === path);
  const desc = (S.results.files?.files ?? []).find((x) => x.path === path);
  const host = h('div', { className: 'diffhost' });
  const bar = h('div', { className: 'riskbar' });
  const center = h('section', { id: 'center' },
    openTabs(app, path),
    h('div', { className: 'filebar' }, h('span', { className: `st ${f.status}` }, f.status), h('b', { className: 'mono ellipsis' }, f.oldPath ? `${f.oldPath} → ${f.path}` : f.path),
      desc ? h('span', { className: 'muted ellipsis grow', title: desc.summary }, desc.summary) : h('span', { className: 'grow' }),
      h('button', { className: 'small', onclick: async () => { for (const hk of f.hunks) await app.api('POST', `/api/reviews/${S.id}/viewed`, { hash: hk.hash, viewed: true }); await app.reload(); } }, 'Mark file viewed'),
      f.status !== 'D' ? h('button', { className: 'small', title: 'Show the unchanged lines too', onclick: () => { S.wholeFile = !S.wholeFile; files(app, { refresh: false }); } }, S.wholeFile ? 'Changes only' : 'Whole file') : '',
      h('button', { className: 'small', onclick: () => app.askDialog({ file: path }) }, 'Ask about this file')),
    h('div', { className: 'diffwrap' }, host, bar));
  layout(app, treeNode(app, path), gutter(app, 'tree'), center, gutter(app, 'side'), h('aside', { id: 'side' }, h('div', { className: 'empty' }, 'Loading…')));
  Object.assign(ON, { path, style: S.style, head: S.data.review.head, hunk: hunkFromTarget, target });
  app.setLastFile(path);
  if (f.binary) return host.replaceChildren(h('div', { className: 'empty' }, 'Binary file.'));

  const file = await app.fileData(path);
  if (ON.path !== path) return;
  const prov = { additions: new Map(), deletions: new Map() };
  for (const s of ['additions', 'deletions']) for (const [a, b, sha] of file.provenance[s]) for (let l = a; l <= b; l++) prov[s].set(l, sha);
  const hunkAt = (side, line) => f.hunks.find((hk) => { const [s, e] = lineRange(hk, side); return line >= s && line <= e; });
  const viewedRanges = f.hunks.filter((hk) => ix.viewed.has(hk.hash)).flatMap((hk) => [{ side: 'additions', start: lineRange(hk, 'additions')[0], end: lineRange(hk, 'additions')[1], css: 'opacity:.55' }, { side: 'deletions', start: lineRange(hk, 'deletions')[0], end: lineRange(hk, 'deletions')[1], css: 'opacity:.55' }]);
  const stripeRanges = ['additions', 'deletions'].flatMap((s) => file.provenance[s].map(([a, b, sha]) => ({ side: s, start: a, end: b, css: `box-shadow: inset 3px 0 0 ${commitColor(ix.commitIndex.get(sha) ?? 0)}` })));
  const mark = 'background: light-dark(#fff3c4, #3a3010) !important';
  const selected = S.selection.filter((r) => r.path === path).map((r) => ({ ...r, css: mark }));
  const linked = range ? [{ side: 'additions', start: range[0], end: range[1], css: mark }] : [];
  // a linked line outside the hunks is hidden in the collapsed context, so the whole file is shown
  const outsideHunks = range && !f.hunks.some((hk) => range[0] <= hk.newStart + hk.newLines + 3 && range[1] >= hk.newStart - 3);
  const css = rangeCss([...stripeRanges, ...viewedRanges, ...selected, ...linked], 'diff', S.style);
  const tip = app.$('tip');
  const selectHunk = (id) => {
    ON.hunk = id;
    app.$('side').replaceWith(sidePanel(app, path, id, file));
  };
  ON.view = mountView(host, { kind: 'diff', name: f.path, oldName: f.oldPath ?? f.path, old: file.old, new: file.new }, {
    style: S.style, css, expand: S.wholeFile || outsideHunks, notes: fileNotes(app, path, file), renderNote: (n) => renderNote(app, n),
    onLineEnter: (l) => {
      const sha = prov[l.side].get(l.line);
      const c = sha && S.data.commits[ix.commitIndex.get(sha)];
      tip.hidden = !c;
      if (c && l.element) {
        const rect = l.element.getBoundingClientRect();
        tip.textContent = `${l.side === 'deletions' ? 'deleted' : 'added'} by ${app.short(c.sha)} ${c.subject}`;
        tip.style.left = `${Math.min(rect.left + 60, innerWidth - 300)}px`;
        tip.style.top = `${rect.bottom + 2}px`;
      }
    },
    onLineLeave: () => (tip.hidden = true),
    onLineClick: (l) => {
      const hk = hunkAt(l.side, l.line);
      if (hk) selectHunk(hk.id);
    },
    onSelect: app.onSelect,
  });
  const fi = S.data.files.indexOf(f);
  for (const next of S.data.files.slice(fi + 1).filter((x) => x.hunks.length && !x.binary).slice(0, 2)) app.fileData(next.path).then((d) => prefetch([{ kind: 'diff', name: next.path, oldName: next.oldPath ?? next.path, old: d.old, new: d.new }]));
  // the risk bar: one segment per hunk at its position in the new file
  const total = Math.max(1, file.new.split('\n').length, file.old.split('\n').length);
  for (const hk of f.hunks) {
    const risk = ix.riskOf.get(hk.id);
    bar.append(h('div', { title: `${hk.id}${risk ? ` · risk ${risk.score}: ${risk.reasons.join(', ')}` : ''}`, style: `top:${(100 * (hk.newStart - 1)) / total}%;height:${Math.max(0.6, (100 * Math.max(hk.newLines, 1)) / total)}%;background:${risk ? riskColor(risk.score) : 'var(--muted)'}`, onclick: () => { ON.view.scrollTo(hk.newStart + 2); selectHunk(hk.id); } }));
  }
  ON.key = (e) => {
    const cur = f.hunks.findIndex((hk) => hk.id === ON.hunk);
    if (e.key === 'j' || e.key === 'k') {
      const next = e.key === 'j' ? cur + 1 : cur - 1;
      const all = S.data.files.filter((x) => x.hunks.length);
      const fi = all.findIndex((x) => x.path === path);
      if (next >= 0 && next < f.hunks.length) { ON.view.scrollTo(f.hunks[next].newStart + 2); selectHunk(f.hunks[next].id); }
      else if (e.key === 'j' && all[fi + 1]) app.go('files', all[fi + 1].path, all[fi + 1].hunks[0].id);
      else if (e.key === 'k' && fi > 0) app.go('files', all[fi - 1].path, all[fi - 1].hunks.at(-1).id);
    }
    if (e.key === 'v' && ON.hunk) {
      const hk = ix.hunks.get(ON.hunk);
      app.api('POST', `/api/reviews/${S.id}/viewed`, { hash: hk.hash, viewed: !ix.viewed.has(hk.hash) }).then(() => app.reload());
    }
  };
  selectHunk(hunkFromTarget ?? (range && hunkAt('additions', range[0])?.id) ?? null);
  const goal = hunkFromTarget ? ix.hunks.get(hunkFromTarget).newStart + 2 : range ? range[0] : null;
  if (goal) setTimeout(() => ON.view?.scrollTo(goal), 150);
  else keepScroll(app, host, path);
}

// a file opened with no line goes back to where the reviewer left it
function keepScroll(app, host, path) {
  const key = `${app.S.id}:${path}`;
  const top = app.scrolls.get(key);
  if (top) for (const ms of [120, 400]) setTimeout(() => { if (host.isConnected) host.scrollTop = top; }, ms);
  setTimeout(() => host.addEventListener('scroll', () => app.scrolls.set(key, host.scrollTop), { passive: true }), 450);
}

// a file that the PR does not change, at the PR head, in the Files tab
async function outsideFile(app, path, range) {
  const { S, h, api, badge } = app;
  const host = h('div', { className: 'diffhost' });
  const center = h('section', { id: 'center' },
    openTabs(app, path),
    h('div', { className: 'filebar' }, h('b', { className: 'mono ellipsis' }, path), badge('not changed in this PR', 'unknown'), h('span', { className: 'grow' }),
      h('span', { className: 'muted' }, `PR head ${app.short(S.data.review.head)}`), h('button', { className: 'small', onclick: () => app.askDialog({ file: path }) }, 'Ask about this file')),
    h('div', { className: 'diffwrap' }, host));
  const side = h('aside', { id: 'side' }, h('h3', {}, 'File'), h('p', { className: 'muted' }, 'The PR does not change this file. The view shows it at the PR head.'),
    h('p', {}, h('a', { href: app.link('files', S.data.files[0]?.path) }, 'Back to the changed files')), fileQuestions(app, path));
  layout(app, treeNode(app, path), gutter(app, 'tree'), center, gutter(app, 'side'), side);
  Object.assign(ON, { path, target: range ? `L${range[0]}` : null });
  app.setLastFile(path);
  try {
    const { content } = await api('GET', `/api/reviews/${S.id}/source?path=${encodeURIComponent(path)}`);
    if (ON.path !== path) return;
    ON.view = mountView(host, { kind: 'file', name: path, contents: content }, {
      css: range ? rangeCss([{ side: 'additions', start: range[0], end: range[1], css: 'background: light-dark(#fff3c4, #3a3010) !important' }], 'file') : '',
      notes: fileNotes(app, path, { old: '', new: content }), renderNote: (n) => renderNote(app, n),
      onSelect: app.onSelect,
    });
    if (range) setTimeout(() => ON.view?.scrollTo(range[0]), 150);
    else keepScroll(app, host, path);
  } catch (err) {
    host.replaceChildren(h('div', { className: 'empty error' }, err.message));
  }
}

// ---------- walkthrough ----------

// the step and the file that were open last in the walkthrough, per review
const walkKey = (app) => `lastWalk:${app.S.id}`;
export function lastWalk(app) {
  try { return JSON.parse(localStorage.getItem(walkKey(app)) ?? 'null'); } catch { return null; }
}

// the files of step `n`
function stepPaths(app, n) {
  const { S } = app;
  const hunkIds = S.results.story.steps[n].units.flatMap((id) => S.results.units.units.find((u) => u.unit_id === id)?.hunks ?? []);
  return [...new Set(hunkIds.map(fileOfHunk))].filter((p) => S.data.files.some((x) => x.path === p));
}

// the diff of the hunks of `f` in step `n`: a file with hunks in several steps shows in each only the hunks of that step
function stepItem(app, n, f, file) {
  const { S } = app;
  const { own, total } = splitByStep(f, n, S.results.units.units, S.results.story.steps);
  return own.length < total
    ? { kind: 'diff', name: f.path, patch: patchOf({ ...f, hunks: f.hunks.map((hk) => ({ ...hk, lines: file.lines[hk.id] })) }, own) }
    : { kind: 'diff', name: f.path, oldName: f.oldPath ?? f.path, old: file.old, new: file.new };
}

export async function walkthrough(app, { refresh } = {}) {
  const { S, h, index } = app;
  const ix = index();
  const steps = S.results.story?.steps;
  if (!steps) return layout(app, h('div', { className: 'empty' }, 'The story stage did not run yet.'));
  // the tab with no step opens the step and the file that were open last
  const args = S.args.length ? S.args : (lastWalk(app) ?? []);
  const n = Math.min(Math.max(0, +(args[0] ?? 0)), steps.length - 1);
  const step = steps[n];
  const units = step.units.map((id) => S.results.units.units.find((u) => u.unit_id === id)).filter(Boolean);
  const paths = stepPaths(app, n);
  // "*" shows all files of the step in one view
  const all = args[1] === '*' && paths.length > 1;
  const path = all ? '*' : paths.includes(args[1]) ? args[1] : paths[0];
  const shown = all ? paths : path ? [path] : [];
  try { localStorage.setItem(walkKey(app), JSON.stringify([n, path ?? null])); } catch {}
  const viewKey = `walk|${n}|${path}|${S.style}|${S.data.review.head}`;
  // a refresh, for example a new answer, keeps the diff and its scroll position
  if (refresh && ON.view && ON.viewKey === viewKey && ON.notesFor) return ON.view.setNotes(ON.notesFor());

  const host = h('div', { className: 'diffhost' });
  const list = h('div', { className: 'steps' }, steps.map((s, i) => h('div', { className: `step${i === n ? ' on' : ''}`, onclick: () => app.go('walkthrough', i) },
    h('div', {}, h('b', {}, `${i + 1}. `), s.title), s.mechanical ? h('div', { className: 'muted', style: 'font-size:12px' }, 'mechanical, collapsed') : '')));
  const chip = (target, label, title) => h('button', { className: `small${target === path ? ' primary' : ''}`, title, onclick: () => app.go('walkthrough', n, target) }, label);
  const split = new Map(paths.map((p) => [p, splitByStep(S.data.files.find((x) => x.path === p), n, S.results.units.units, steps)]));
  const partial = (p) => split.get(p).own.length < split.get(p).total;
  const fileChip = (p) => chip(p, partial(p) ? `${p.split('/').pop()} (${split.get(p).own.length} of ${split.get(p).total} hunks)` : p.split('/').pop(), p);
  const rest = (p) => h('div', { className: 'muted', style: 'font-size:12px' },
    `${p.split('/').pop()}: this step shows ${split.get(p).own.length} of ${split.get(p).total} hunks.`,
    split.get(p).otherSteps.length ? [' The other hunks are in ', split.get(p).otherSteps.map((i, j) => [j ? ', ' : '', h('a', { onclick: () => app.go('walkthrough', i, p), title: steps[i].title }, `step ${i + 1}`)]), '.'] : '',
    ' ', h('a', { onclick: () => app.go('files', p) }, 'Whole diff'));
  const explain = h('div', { className: 'explain' },
    h('div', { className: 'row' }, h('b', { className: 'grow' }, `Step ${n + 1} of ${steps.length}: ${step.title}`),
      h('button', { className: 'small', disabled: n === 0, onclick: () => app.go('walkthrough', n - 1) }, '← p'), h('button', { className: 'small', disabled: n === steps.length - 1, onclick: () => app.go('walkthrough', n + 1) }, 'n →')),
    app.md(step.explanation),
    h('div', { className: 'row' }, units.map((u) => h('span', {}, app.badge(u.unit_id, 'unknown'), ' ', u.title, ' ', app.badge(`why: ${u.why_source}`, u.why_source)))),
    h('div', { className: 'row', style: 'margin-top:6px' },
      paths.length > 1 ? chip('*', `All files (${paths.length})`, 'Show all files of this step one below the other') : '',
      paths.map(fileChip)),
    shown.filter(partial).map(rest));
  layout(app, list, h('section', { id: 'center' }, explain, h('div', { className: 'diffwrap' }, host)));
  Object.assign(ON, { viewKey, notesFor: null });
  ON.key = (e) => {
    if (e.key === 'n' && n < steps.length - 1) app.go('walkthrough', n + 1);
    if (e.key === 'p' && n > 0) app.go('walkthrough', n - 1);
  };
  if (step.mechanical && args[1] == null) return host.replaceChildren(h('div', { className: 'empty' }, 'Mechanical changes are collapsed. ', h('a', { onclick: () => app.go('walkthrough', n, paths.length > 1 ? '*' : paths[0]) }, 'Show them')));
  if (!shown.length) return host.replaceChildren(h('div', { className: 'empty' }, 'This step has no hunks.'));

  const loaded = await Promise.all(shown.map(async (p) => ({ f: S.data.files.find((x) => x.path === p), file: await app.fileData(p) })));
  if (ON.viewKey !== viewKey) return;
  const own = loaded.map(({ f }) => f.hunks.filter((hk) => split.get(f.path).own.includes(hk.id)));
  // a note outside the shown hunks has no line to stay at
  const visible = (i, x) => !partial(loaded[i].f.path) || own[i].some((hk) => { const [a, b] = lineRange(hk, x.side); return x.line >= a && x.line <= b; });
  // per file: one note per unit at its first changed line, then the questions, drafts and GitHub threads
  const notesFor = () => loaded.flatMap(({ f, file }, i) => {
    const seen = new Set();
    const unitNotes = own[i].map((hk) => {
      const u = ix.unitOf.get(hk.id);
      if (!u || seen.has(u.unit_id)) return null;
      seen.add(u.unit_id);
      return hk.added.length ? { key: hk.id, side: 'additions', line: hk.added[0], u } : { key: hk.id, side: 'deletions', line: hk.deleted[0] ?? hk.oldStart, u };
    }).filter(Boolean);
    return [...unitNotes, ...fileNotes(app, f.path, file).filter((x) => visible(i, x))].map((x) => ({ ...x, file: f.path, key: `${f.path}|${x.key}` }));
  });
  ON.view = mountView(host, loaded.map(({ f, file }) => stepItem(app, n, f, file)), {
    style: S.style, notes: notesFor(), onSelect: app.onSelect,
    renderNote: (x) => (x?.u
      ? h('div', { className: 'pr-note step' }, h('div', { className: 'h' }, `${x.u.unit_id} · ${x.u.title} · why: ${x.u.why_source}`), h('div', {}, x.u.what), x.u.why ? h('div', {}, h('b', {}, 'Why: '), x.u.why) : '')
      : renderNote(app, x)),
  });
  ON.notesFor = notesFor;
  if (n + 1 < steps.length) for (const p of stepPaths(app, n + 1).slice(0, 2)) {
    const f = S.data.files.find((x) => x.path === p);
    if (!f.binary) app.fileData(p).then((d) => prefetch([stepItem(app, n + 1, f, d)]));
  }
  // back to the place where the reviewer left this step, else the first marked line
  const key = `${S.id}:walk:${n}:${path}`;
  if (app.scrolls.get(key)) keepScroll(app, host, `walk:${n}:${path}`);
  else {
    const firstOwn = own.findIndex((x) => x.length);
    if (firstOwn >= 0) setTimeout(() => ON.view?.scrollTo(own[firstOwn][0].added[0] ?? own[firstOwn][0].newStart, 'additions', loaded[firstOwn].f.path), 150);
    keepScroll(app, host, `walk:${n}:${path}`);
  }
}

// ---------- bugs ----------

// a draft with a GitHub suggestion when the patch changes one hunk inside the diff
function suggestionDraft(app, f) {
  const { S } = app;
  const inDiff = (file, line) => S.data.files.find((x) => x.path === file)?.hunks.some((hk) => line >= hk.newStart && line < hk.newStart + hk.newLines);
  const text = `**${f.title}** (${f.severity})\n\n${f.summary}\n\nTrigger: ${f.trigger}`;
  const hunks = f.fix.patch.split('\n').reduce((acc, l) => { if (l.startsWith('@@')) acc.push({ head: l, lines: [] }); else if (acc.length && /^[ +-]/.test(l)) acc.at(-1).lines.push(l); return acc; }, []);
  const file = /^\+\+\+ b\/(.+)$/m.exec(f.fix.patch)?.[1];
  if (f.fix_applies && hunks.length === 1 && file) {
    const m = /^@@ -(\d+)/.exec(hunks[0].head);
    let old = +m[1], first = null, last = null;
    const lines = hunks[0].lines;
    for (const l of lines) { if (l[0] === '-') { first ??= old; last = old; } if (l[0] !== '+') old++; }
    if (first != null && inDiff(file, first) && inDiff(file, last)) {
      // the suggestion replaces lines first..last with the patch lines between them
      let o = +m[1];
      const repl = [];
      for (const l of lines) {
        const inRange = o >= first && o <= last;
        if (l[0] === '+' && o >= first && o <= last + 1) repl.push(l.slice(1));
        else if (l[0] === ' ' && inRange) repl.push(l.slice(1));
        if (l[0] !== '+') o++;
      }
      return { path: file, side: 'additions', start: first, end: last, text: `${text}\n\n\`\`\`suggestion\n${repl.join('\n')}\n\`\`\`` };
    }
  }
  const step = f.walkthrough.find((s) => inDiff(s.file, s.lines[0]));
  return step && { path: step.file, side: 'additions', start: step.lines[0], end: Math.min(step.lines[1] ?? step.lines[0], step.lines[0]), text };
}

export async function bugs(app, { refresh } = {}) {
  const { S, h, badge, index, api, toast } = app;
  const ix = index();
  const codex = S.results.codex;
  if (!codex) return layout(app, h('div', { className: 'empty' }, 'The Codex review did not run yet. ', h('a', { href: app.link('pipeline') }, 'Open the pipeline')));
  const [fid, stepArg] = S.args;
  // a question about a finding belongs to the Codex review of one head
  const ofCodex = (t) => t.kind === 'finding' && (t.anchor.head ?? S.data.heads?.codex) === S.data.heads?.codex;
  const older = S.data.threads.filter((t) => t.kind === 'finding' && !ofCodex(t));
  const card = (f) => {
    const v = ix.verdict.get(f.id);
    const ask = h('input', { className: 'grow', placeholder: 'Ask Codex about this finding', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Enter') askCodex(); } });
    const askCodex = async () => {
      if (!ask.value.trim()) return;
      try { await api('POST', `/api/reviews/${S.id}/threads`, { finding: f.id, question: ask.value.trim() }); ask.value = ''; await app.reload(); } catch (err) { toast(err.message); }
    };
    const fix = h('pre', { hidden: true });
    fix.innerHTML = f.fix.patch.split('\n').map((l) => `<span style="color:${l[0] === '+' && !l.startsWith('+++') ? 'var(--add)' : l[0] === '-' && !l.startsWith('---') ? 'var(--del)' : 'inherit'}">${l.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])}</span>`).join('\n');
    return h('div', { className: 'card', id: `bug-${f.id}`, style: f.id === fid ? 'border-color:var(--accent)' : '' },
      h('div', { className: 'head' }, h('span', { className: 't' }, `${f.id} · ${f.title}`), badge(f.severity), badge(`confidence ${f.confidence}`, 'unknown'), badge(v?.verdict ?? 'not verified', v?.verdict ?? 'unknown')),
      h('p', {}, f.summary),
      h('div', {}, h('b', {}, 'Trigger'), h('pre', {}, f.trigger)),
      v ? h('div', { className: 'muted' }, h('b', {}, 'Verification: '), v.reasons) : '',
      f.dropped_steps ? h('div', { className: 'muted' }, `${f.dropped_steps} walkthrough steps pointed at missing files or lines and were dropped.`) : '',
      h('div', {}, h('b', {}, 'Fix: '), f.fix.explanation, ' ', f.fix.patch.trim() ? badge(f.fix_applies ? 'patch applies' : 'patch does not apply', f.fix_applies ? 'done' : 'failed') : badge('no patch', 'unknown'), f.fix_error ? h('div', { className: 'muted mono' }, f.fix_error) : ''),
      f.fix.test ? h('details', {}, h('summary', {}, 'Test for the fix'), h('pre', {}, f.fix.test)) : '',
      fix,
      h('div', { className: 'row', style: 'margin-top:8px' },
        h('button', { className: 'primary', disabled: !f.walkthrough.length, onclick: () => app.go('bugs', f.id, 0) }, `Walk through (${f.walkthrough.length} steps)`),
        f.fix.patch.trim() ? h('button', { onclick: () => (fix.hidden = !fix.hidden) }, 'Show fix') : '',
        h('button', { onclick: async () => {
          const d = suggestionDraft(app, f);
          if (!d) return toast('No walkthrough location is inside the diff. GitHub takes line comments only on lines of the diff.');
          try { await api('POST', `/api/reviews/${S.id}/drafts`, d); toast(`Draft comment on ${d.path}:${d.start}.`); await app.reload(); } catch (err) { toast(err.message); }
        } }, 'Make comment')),
      S.data.threads.filter((t) => ofCodex(t) && t.anchor.finding === f.id).map((t) => app.threadNode(t)),
      h('div', { className: 'row', style: 'margin-top:6px' }, ask, h('button', { className: 'small', onclick: askCodex, disabled: !f.session }, 'Ask Codex')));
  };
  const live = codex.findings.filter((f) => ix.verdict.get(f.id)?.verdict !== 'refuted');
  const refuted = codex.findings.filter((f) => ix.verdict.get(f.id)?.verdict === 'refuted');
  const listPane = h('div', { className: 'page', id: 'bug-list', style: fid && stepArg != null ? 'flex:0 0 520px;border-right:1px solid var(--line)' : '' }, h('div', { className: 'inner' },
    live.length ? live.map(card) : h('p', { className: 'muted' }, 'No bugs found.'),
    refuted.length ? h('details', {}, h('summary', {}, `Refuted by the verification (${refuted.length})`), refuted.map(card)) : '',
    older.length ? h('details', {}, h('summary', {}, `Questions about the bugs of an older analysis (${older.length})`), older.map((t) => app.threadNode(t))) : ''));
  const f = codex.findings.find((x) => x.id === fid);
  if (!f || stepArg == null || !f.walkthrough.length) {
    layout(app, listPane);
    if (f) setTimeout(() => document.getElementById(`bug-${f.id}`)?.scrollIntoView({ block: 'start' }), 50);
    return;
  }
  // the walkthrough of one finding, one location at a time
  const n = Math.min(Math.max(0, +stepArg), f.walkthrough.length - 1);
  const s = f.walkthrough[n];
  const viewKey = `bug|${f.id}|${n}|${S.data.review.head}`;
  // a refresh, for example a new answer, keeps the code view and its scroll position
  if (refresh && ON.view && ON.viewKey === viewKey && ON.notesFor) {
    app.$('bug-list')?.replaceWith(listPane);
    ON.view.setNotes(ON.notesFor());
    return;
  }
  const host = h('div', { className: 'diffhost' });
  const stepper = h('div', { className: 'explain' },
    h('div', { className: 'row' }, h('b', { className: 'grow' }, `${f.id} · step ${n + 1} of ${f.walkthrough.length}`),
      h('button', { className: 'small', disabled: n === 0, onclick: () => app.go('bugs', f.id, n - 1) }, '← p'), h('button', { className: 'small', disabled: n === f.walkthrough.length - 1, onclick: () => app.go('bugs', f.id, n + 1) }, 'n →'),
      h('button', { className: 'small', onclick: () => app.go('bugs', f.id) }, 'Close')),
    h('ol', { style: 'margin:6px 0;padding-left:20px' }, f.walkthrough.map((x, i) => h('li', { style: i === n ? 'font-weight:600' : 'cursor:pointer', onclick: () => app.go('bugs', f.id, i) }, h('span', { className: 'mono' }, `${x.file}:${x.lines.join('-')}`), ' — ', x.explanation))));
  layout(app, listPane, h('section', { id: 'center' }, stepper, h('div', { className: 'diffwrap' }, host)));
  Object.assign(ON, { viewKey, notesFor: null });
  ON.key = (e) => {
    if (e.key === 'n' && n < f.walkthrough.length - 1) app.go('bugs', f.id, n + 1);
    if (e.key === 'p' && n > 0) app.go('bugs', f.id, n - 1);
  };
  try {
    const { content } = await api('GET', `/api/reviews/${S.id}/source?path=${encodeURIComponent(s.file)}`);
    const [a, b] = [s.lines[0], s.lines[1] ?? s.lines[0]];
    // the note of the step, and the questions, drafts and GitHub threads on this file
    const notesFor = () => [{ key: 'step', side: 'additions', line: b, s }, ...fileNotes(app, s.file, { old: '', new: content })];
    ON.view = mountView(host, { kind: 'file', name: s.file, contents: content }, {
      css: rangeCss([{ side: 'additions', start: a, end: b, css: 'background: light-dark(#ffe3e3, #3a1517) !important' }], 'file'),
      notes: notesFor(),
      renderNote: (x) => (x?.s
        ? h('div', { className: 'pr-note bug' }, h('div', { className: 'h' }, `Step ${n + 1}${x.s.commit ? ` · line from ${app.short(x.s.commit)}` : ''}`), x.s.explanation)
        : renderNote(app, x)),
      onSelect: app.onSelect,
    });
    ON.notesFor = notesFor;
    setTimeout(() => ON.view?.scrollTo(a), 120);
  } catch (err) {
    host.replaceChildren(h('div', { className: 'empty error' }, err.message));
  }
}

// ---------- history ----------

export function history(app) {
  const { S, h, badge, short, api } = app;
  const { commits, github, extra } = S.data;
  const story = S.results.history?.story;
  const ciBySha = new Map((extra?.ci ?? []).map((c) => [c.sha, c]));
  const refNode = (r) => {
    if (r.type === 'commit') { const c = commits.find((x) => x.sha.startsWith(r.ref)); return h('span', { className: 'mono', title: c?.subject ?? '' }, short(r.ref)); }
    if (/^https:\/\//.test(r.ref)) return h('a', { href: r.ref, target: '_blank', rel: 'noopener' }, r.type.replace('_', ' '));
    return h('span', {}, r.type === 'pr_body' ? 'PR description' : r.ref);
  };
  const events = [
    ...commits.map((c) => ({ at: c.committed ?? c.date, kind: c.baseMerge ? 'merge' : 'commit', c })),
    ...(github?.reviews ?? []).filter((r) => r.at).map((r) => ({ at: r.at, kind: 'review', r })),
    ...(github?.forcePushes ?? []).map((p) => ({ at: p.at, kind: 'force push', p })),
  ].sort((a, b) => (a.at < b.at ? -1 : 1));
  const rangeOut = h('div');
  const row = (e) => h('tr', {},
    h('td', { className: 'muted mono', style: 'white-space:nowrap' }, (e.at ?? '').slice(0, 16).replace('T', ' ')),
    h('td', {}, badge(e.kind, e.kind === 'review' ? 'running' : 'unknown')),
    h('td', {}, e.c ? [h('span', { className: 'mono muted' }, short(e.c.sha)), ' ', e.c.subject, ciBySha.get(e.c.sha)?.failed.length ? h('div', {}, badge(`CI: ${ciBySha.get(e.c.sha).failed.length} failed`, 'failed'), ' ', ciBySha.get(e.c.sha).failed.slice(0, 6).map((x) => h('a', { href: x.url, target: '_blank', rel: 'noopener', style: 'margin-right:6px' }, x.name))) : '']
      : e.r ? [h('b', {}, e.r.author), ` ${e.r.state.toLowerCase().replace('_', ' ')} at `, h('span', { className: 'mono' }, short(e.r.commit)), ' ', h('a', { href: e.r.url, target: '_blank', rel: 'noopener' }, 'open'), e.r.body ? h('div', { className: 'muted' }, e.r.body.slice(0, 300)) : '']
      : [h('b', {}, e.p.actor ?? '?'), ` ${short(e.p.before)} → ${short(e.p.after)} `, e.p.before && e.p.after ? h('button', { className: 'small', onclick: async () => {
        rangeOut.replaceChildren(h('div', { className: 'muted' }, 'Running range-diff…'));
        try { const { text } = await api('GET', `/api/reviews/${S.id}/rangediff?before=${e.p.before}&after=${e.p.after}`); rangeOut.replaceChildren(h('h3', {}, `range-diff ${short(e.p.before)} → ${short(e.p.after)}`), h('pre', { className: 'card' }, text || '(no difference)')); rangeOut.scrollIntoView(); } catch (err) { rangeOut.replaceChildren(h('div', { className: 'error' }, err.message)); }
      } }, 'range-diff') : '']));
  layout(app, h('div', { className: 'page' }, h('div', { className: 'inner' },
    h('h3', {}, 'How the PR was built'),
    story ? h('div', {}, story.map((x) => h('div', { className: 'card', style: x.unverified ? 'opacity:.6' : '' }, h('div', { className: 'head' }, badge(x.kind.replace('_', ' '), 'unknown'), h('span', { className: 't' }, x.text)),
      h('div', { className: 'row muted', style: 'font-size:12px' }, x.refs.length ? ['sources: ', x.refs.map(refNode)] : 'no source passed the check'))))
      : h('p', { className: 'muted' }, 'The history stage did not run yet.'),
    h('h3', {}, 'Timeline'),
    h('table', {}, events.map(row)),
    rangeOut,
    (extra?.churn ?? []).length ? [h('h3', {}, 'Code that the author added and then deleted'),
      h('table', {}, extra.churn.map((c) => h('tr', {}, h('td', { className: 'mono' }, c.path), h('td', {}, 'added in ', h('span', { className: 'mono' }, short(c.added_in)), ', deleted in ', h('span', { className: 'mono' }, short(c.deleted_in)), ` · ${c.count} lines`,
        h('pre', { className: 'muted' }, c.lines.join('\n')), h('div', { className: 'muted' }, commits.find((x) => x.sha === c.deleted_in)?.subject ?? '')))))] : '')));
}

// ---------- since my last review ----------

export async function rounds(app) {
  const { S, h, badge, api } = app;
  const page = h('div', { className: 'empty' }, 'Comparing…');
  layout(app, page);
  let res;
  try { res = await api('GET', `/api/reviews/${S.id}/rounds${S.args[1] ? `?since=${S.args[1]}` : ''}`); } catch (err) { return page.replaceChildren(h('span', { className: 'error' }, err.message)); }
  if (res.none) return page.replaceChildren(res.reason);
  if (!res.files.length) return page.replaceChildren(`No PR changes since ${app.short(res.oldHead)}.`);
  const path = res.files.some((f) => f.path === S.args[0]) ? S.args[0] : res.files[0].path;
  const f = res.files.find((x) => x.path === path);
  const host = h('div', { className: 'diffhost' });
  const since = h('select', { title: 'Compare with', onchange: () => app.go('rounds', path, since.value) },
    (res.choices.some((c) => c.head === res.oldHead) ? res.choices : [{ head: res.oldHead, label: 'the link' }, ...res.choices]).map((c) => h('option', { value: c.head, selected: c.head === res.oldHead }, `${c.label} · ${app.short(c.head)}`)));
  const tree = h('nav', { id: 'tree' }, h('div', { className: 'dir' }, 'since ', since), h('div', { className: 'dir' }, 'the merges of the base branch are not shown'),
    res.files.map((x) => h('a', { className: `file${x.path === path ? ' on' : ''}`, href: app.link('rounds', x.path, S.args[1]), title: x.conflict ? 'The base branch changed this file in a conflicting way: the view shows the raw change' : x.path },
      h('span', { className: `st ${x.status}` }, x.status), h('span', { className: 'name mono' }, x.path), x.conflict ? badge('raw', 'inferred') : '')),
    res.answered.length ? [h('div', { className: 'dir' }, 'review threads near the new changes'), res.answered.map((u, i) => h('a', { className: 'file', href: u, target: '_blank', rel: 'noopener' }, `thread ${i + 1}`))] : '');
  layout(app, tree, gutter(app, 'tree'), h('section', { id: 'center' }, h('div', { className: 'filebar' }, h('b', { className: 'mono' }, path), f.conflict ? badge('conflict with the base: raw change from the old head', 'inferred') : ''), h('div', { className: 'diffwrap' }, host)));
  ON.view = mountView(host, { kind: 'diff', name: path, old: f.old, new: f.new }, { style: S.style, onSelect: app.onSelect });
}

// ---------- blast radius ----------

function graph(app, s) {
  const NS = 'http://www.w3.org/2000/svg';
  const users = s.users.slice(0, 14);
  const second = s.second.flatMap((x) => x.users.slice(0, 4).map((u) => ({ ...u, via: x.function }))).slice(0, 18);
  const rowH = 24, H = Math.max(users.length, second.length, 1) * rowH + 20, W = 1060;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('width', '100%');
  const node = (x, y, text, onclick, test) => {
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'node');
    g.style.cursor = onclick ? 'pointer' : 'default';
    if (onclick) g.addEventListener('click', onclick);
    const rect = document.createElementNS(NS, 'rect');
    Object.entries({ x, y: y - 9, width: 300, height: 19, rx: 4 }).forEach(([k, v]) => rect.setAttribute(k, v));
    if (test) rect.setAttribute('style', 'stroke: var(--add)');
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', x + 6); t.setAttribute('y', y + 4);
    t.textContent = text.slice(0, 46);
    const title = document.createElementNS(NS, 'title');
    title.textContent = text;
    g.append(rect, t, title);
    svg.append(g);
  };
  const edge = (x1, y1, x2, y2) => {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', `M${x1},${y1} C${(x1 + x2) / 2},${y1} ${(x1 + x2) / 2},${y2} ${x2},${y2}`);
    p.setAttribute('class', 'edge');
    svg.append(p);
  };
  const sy = H / 2;
  const uy = (i) => 18 + i * rowH;
  users.forEach((u, i) => edge(310, sy, 380, uy(i)));
  const fnY = new Map(users.map((u, i) => [u.function, uy(i)]));
  second.forEach((u, i) => { const from = [...fnY].find(([fn]) => fn?.includes(u.via))?.[1]; if (from != null) edge(680, from, 750, uy(i)); });
  node(10, sy, `${s.name} (${s.defined_in[0]?.file ?? ''})`, null);
  users.forEach((u, i) => node(380, uy(i), `${u.file}:${u.line} ${u.function ?? ''}`, () => app.openSource(u.file, u.line), u.test));
  second.forEach((u, i) => node(750, uy(i), `${u.file}:${u.line} ${u.function ?? ''}`, () => app.openSource(u.file, u.line), u.test));
  return svg;
}

export function blast(app) {
  const { S, h, badge } = app;
  const b = S.results.blast, related = S.results.codex?.related_code ?? [];
  if (!b && !related.length) return layout(app, h('div', { className: 'empty' }, 'The blast stage did not run yet.'));
  const symbols = b?.symbols ?? [];
  const cur = symbols.find((s) => s.name === S.args[0]) ?? symbols.find((s) => s.users.length) ?? symbols[0];
  const userRow = (u) => h('tr', {}, h('td', { className: 'mono' }, h('a', { onclick: () => app.openSource(u.file, u.line) }, `${u.file}:${u.line}`)), h('td', { className: 'mono muted' }, u.function ?? ''),
    h('td', { className: 'mono' }, u.text), h('td', {}, u.test ? badge('test', 'done') : '', u.changed ? badge('changed in the PR', 'unknown') : badge('not changed', 'inferred')));
  layout(app, h('div', { className: 'steps' }, symbols.map((s) => h('div', { className: `step${s === cur ? ' on' : ''}`, onclick: () => app.go('blast', s.name) }, h('span', { className: 'mono' }, s.name), h('span', { className: 'muted' }, ` ${s.too_common ? 'too common' : `${s.users.length} users`}`)))),
    h('div', { className: 'page' }, h('div', { className: 'inner' },
      cur ? [h('h2', { className: 'mono' }, cur.name), h('div', { className: 'muted' }, cur.defined_in.map((d) => `${d.file}:${d.line} (${d.how})`).join(' · ')),
        cur.too_common ? h('p', { className: 'muted' }, `The name is too common for a text search: ${cur.total} matches.`) : [graph(app, cur),
          h('h3', {}, 'Direct users'), cur.users.length ? h('table', {}, cur.users.map(userRow)) : h('p', { className: 'muted' }, 'No users found.'),
          cur.second.map((x) => [h('h3', {}, `Users of ${x.function}`), h('table', {}, x.users.map(userRow))])]] : h('p', { className: 'muted' }, 'No changed symbols found.'),
      h('h3', {}, 'Tests that reach the changed code (text search)'), (b?.tests ?? []).length ? h('ul', {}, b.tests.map((x) => h('li', { className: 'mono' }, h('a', { onclick: () => app.openSource(x.file, x.line) }, `${x.file}:${x.line}`), ` (${x.symbol})`))) : h('p', { className: 'muted' }, 'No test found by the text search.'),
      h('h3', {}, 'Related code found by Codex'), related.length ? h('table', {}, related.map((x) => h('tr', {}, h('td', { className: 'mono' }, h('a', { onclick: () => app.openSource(x.file, x.lines[0], 'head', x.lines) }, `${x.file}:${x.lines.join('-')}`)), h('td', {}, badge(x.relation, 'unknown')), h('td', {}, x.symbol ? h('span', { className: 'mono' }, `${x.symbol}: `) : '', x.why_relevant))))
        : h('p', { className: 'muted' }, 'None.'))));
}

// ---------- pipeline ----------

const fmtTime = (a, b) => (a && b ? `${Math.max(0, Math.round((new Date(b.replace(' ', 'T') + 'Z') - new Date(a.replace(' ', 'T') + 'Z')) / 1000))} s` : a ? 'running' : '');

export async function pipeline(app) {
  const { S, h, badge, api, toast } = app;
  const run = S.data.run;
  const sel = run?.stages.find((s) => s.stage === S.args[0]) ?? null;
  const pick = h('select', {}, (S.config?.pipelines ?? ['full']).map((p) => h('option', { value: p, selected: p === (run?.pipeline.split(':')[0] ?? 'full') }, p)));
  const act = (path, body) => async () => { try { await api('POST', path, body); toast('Started.'); } catch (err) { toast(err.message); } };
  const total = (run?.stages ?? []).reduce((n, s) => n + (s.cost_usd ?? 0), 0);
  const detail = h('div');
  layout(app, h('div', { className: 'page' }, h('div', { className: 'inner' },
    h('div', { className: 'row' }, h('b', {}, 'Pipeline'), pick,
      h('button', { className: 'primary', onclick: () => act(`/api/reviews/${S.id}/run`, { pipeline: pick.value })() }, 'Run'),
      h('button', { onclick: () => act(`/api/reviews/${S.id}/run`, { pipeline: pick.value, force: true })(), title: 'Run each stage again, with no cache' }, 'Run with no cache'),
      h('button', { onclick: act(`/api/reviews/${S.id}/cancel`, {}), disabled: !['running', 'queued'].includes(S.data.review.status) }, 'Cancel'),
      h('span', { className: 'grow' }), run ? h('span', { className: 'muted' }, `run ${run.id} · ${run.pipeline} · ${run.status}${total ? ` · $${total.toFixed(3)}` : ''}`) : ''),
    S.data.review.error ? h('p', { className: 'error' }, S.data.review.error) : '',
    run ? h('table', { style: 'margin-top:10px' }, h('tr', {}, ['#', 'Stage', 'Status', 'Backend', 'Time', 'Calls', 'Tokens in / out', 'Cost', ''].map((x) => h('th', {}, x))),
      run.stages.map((s) => h('tr', { className: `click${s === sel ? ' on' : ''}`, onclick: () => app.go('pipeline', s.stage) },
        h('td', { className: 'muted' }, S.config?.stages.find((x) => x.name === s.stage)?.n ?? ''), h('td', {}, s.stage), h('td', {}, badge(s.status), s.error ? h('div', { className: 'error', style: 'font-size:12px;max-width:380px' }, s.error.slice(0, 300)) : ''),
        h('td', { className: 'muted' }, s.backend === 'none' ? '—' : `${s.backend ?? ''} ${s.model ?? ''}`), h('td', { className: 'muted' }, fmtTime(s.started_at, s.finished_at)),
        h('td', { className: 'muted' }, s.calls || ''), h('td', { className: 'muted mono' }, s.tokens_in ? `${s.tokens_in} / ${s.tokens_out}` : ''), h('td', { className: 'muted' }, s.cost_usd != null ? `$${s.cost_usd.toFixed(3)}` : ''),
        h('td', {}, h('button', { className: 'small', onclick: (e) => { e.stopPropagation(); act(`/api/reviews/${S.id}/stages/${s.stage}`, { pipeline: pick.value })(); } }, 'Run again')))))
      : h('p', { className: 'muted' }, 'No run yet.'),
    detail)));
  if (!sel) return;
  ON.stage = sel.id;
  const d = await api('GET', `/api/stage-runs/${sel.id}`);
  const trace = d.trace ?? { messages: [], reads: [], commands: [] };
  const live = h('div', { id: 'live-trace' }, trace.messages.map((m) => traceItem(app, m)));
  detail.replaceChildren(
    h('h3', {}, `${sel.stage}: ${d.status}`),
    d.error ? h('pre', { className: 'error' }, d.error) : '',
    h('div', { className: 'kv' }, h('span', { className: 'muted' }, 'backend'), h('span', {}, `${d.backend ?? '—'} ${d.model ?? ''}`), h('span', { className: 'muted' }, 'input hash'), h('span', { className: 'mono' }, d.input_hash?.slice(0, 16) ?? '—'),
      h('span', { className: 'muted' }, 'started'), h('span', {}, d.started_at ?? '—'), h('span', { className: 'muted' }, 'finished'), h('span', {}, d.finished_at ?? '—')),
    h('h3', {}, 'Thought process'), trace.messages.length ? live : h('div', { className: 'muted', id: 'live-trace' }, d.status === 'cached' ? 'Cached: the output comes from an earlier run with the same inputs.' : 'No trace.'),
    trace.reads.length ? h('details', {}, h('summary', {}, `Files read (${trace.reads.length})`), h('pre', {}, trace.reads.join('\n'))) : '',
    trace.commands.length ? h('details', {}, h('summary', {}, `Commands (${trace.commands.length})`), h('pre', {}, trace.commands.join('\n'))) : '',
    h('details', { open: !trace.messages.length }, h('summary', {}, 'Output'), h('pre', { className: 'card' }, JSON.stringify(d.output, null, 2) ?? 'null')),
    d.events.length ? h('details', {}, h('summary', {}, `Raw events (last ${d.events.length})`), h('pre', { className: 'muted' }, d.events.join('\n'))) : '');
}

function traceItem(app, m) {
  const { h } = app;
  return h('div', { className: 'card', style: m.kind === 'thinking' ? 'opacity:.8' : '' }, h('div', { className: 'muted', style: 'font-size:11px' }, m.kind), m.kind === 'command' || m.kind === 'read' ? h('pre', {}, m.text) : app.md(m.text.slice(0, 4000)));
}

export function onTrace(app, ev) {
  if (app.S.tab !== 'pipeline' || ON.stage !== ev.id) return;
  const box = document.getElementById('live-trace');
  if (box) box.append(traceItem(app, ev.item));
}

export function onKey(app, e) {
  ON.key?.(e);
}
