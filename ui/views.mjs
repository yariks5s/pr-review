// the tabs of a review page
import { commitColor, mountView, prefetch, rangeCss, riskColor } from './diff.mjs';
import { patchOf, splitByStep } from './steps.mjs';
import { FIND, SEARCH, openFind, searchPanel } from './find.mjs';

const ON = { view: null, key: null }; // the current diff view and the key handler of the tab
export const clearSelection = () => ON.view?.clearSelection();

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
  ON.findHidden = null;
  app.$('main').replaceChildren(...parts);
}

// a new code view keeps the find of the view before it
function mounted(app) {
  if (FIND.open) openFind(app, ON.view, { onHidden: ON.findHidden, focus: false });
}

// a review page: the rail on the left, then the parts; `current` is the open step or file
function page(app, current, ...parts) {
  ON.railCurrent = current;
  layout(app, rail(app, current), gutter(app, 'tree'), ...parts);
}
const redrawRail = (app) => app.$('rail')?.replaceWith(rail(app, ON.railCurrent));

// ---------- the rail ----------

const TOOLS = [['history', 'History'], ['rounds', 'Since my review'], ['blast', 'Blast radius'], ['pipeline', 'Pipeline']];
const lastStory = new Map(); // review id -> the hash of the last story page

// the rail: the story (overview, bugs and the steps), or the files
function rail(app, current) {
  const { S, h, index } = app;
  const mode = SEARCH.open ? 'search' : S.tab === 'files' ? 'files' : 'story';
  if (S.tab !== 'files') lastStory.set(S.id, location.hash);
  const file = app.lastFile();
  // a click on the open mode of a search closes the search; the hash may not change, so the rail draws again
  const leave = (target) => (e) => { if (SEARCH.open) { SEARCH.open = false; if (location.hash === target) { e.preventDefault(); redrawRail(app); } } };
  const storyHref = lastStory.get(S.id) ?? app.link('overview'), filesHref = file ? app.link('files', file) : app.link('files');
  const nav = h('nav', { id: 'rail' }, h('div', { className: 'railbar' },
    h('div', { className: 'seg' },
      h('a', { className: mode === 'story' ? 'on' : '', href: storyHref, onclick: leave(storyHref) }, 'Story'),
      h('a', { className: mode === 'files' ? 'on' : '', href: filesHref, onclick: leave(filesHref) }, 'Files', h('span', { className: 'count' }, S.data.files.length)),
      h('a', { className: mode === 'search' ? 'on' : '', title: 'Search in files (Ctrl+Shift+F)', onclick: () => openSearch(app) }, 'Search'))));
  if (mode === 'search') {
    nav.append(searchPanel(app));
    return nav;
  }
  if (mode === 'files') {
    const tree = localStorage.getItem('treeMode') ?? 'changed';
    const set = (m) => { localStorage.setItem('treeMode', m); app.$('rail').replaceWith(rail(app, current)); };
    nav.append(h('div', { className: 'subseg' },
      h('a', { className: tree === 'changed' ? 'on' : '', onclick: () => set('changed') }, 'Changed'),
      h('a', { className: tree === 'all' ? 'on' : '', onclick: () => set('all') }, 'All files')));
    // the same list for the same open file keeps its scroll position
    nav.shows = `${tree} ${current}`;
    const old = app.$('rail');
    const top = old?.shows === nav.shows ? old.scrollTop : null;
    if (tree === 'all') explorer(app, nav, current, top);
    else {
      changedFiles(app, nav, current);
      // the rail is not on the page yet
      if (top != null) queueMicrotask(() => (nav.scrollTop = top));
    }
    return nav;
  }
  const ix = index();
  const bugs = (S.results.codex?.findings ?? []).filter((f) => ix.verdict.get(f.id)?.verdict !== 'refuted').length;
  const item = (tab, label, count) => h('a', { className: `item${S.tab === tab ? ' on' : ''}`, href: app.link(tab) }, h('span', { className: 'grow' }, label), count ? h('span', { className: 'count bad' }, count) : '');
  nav.append(item('overview', 'Overview'), item('bugs', 'Bugs', bugs));
  const steps = S.results.story?.steps ?? [];
  nav.append(h('div', { className: 'label' }, 'Steps'));
  if (!steps.length) nav.append(h('div', { className: 'muted', style: 'padding:2px 14px' }, 'The story is not ready yet.'));
  steps.forEach((s, i) => {
    const ids = new Set(s.units.flatMap((id) => S.results.units?.units.find((u) => u.unit_id === id)?.hunks ?? []));
    const hunks = [...ids].map((id) => ix.hunks.get(id)).filter(Boolean);
    const files = new Set(hunks.map((hk) => hk.path)).size;
    const add = hunks.reduce((n, hk) => n + hk.added.length, 0), del = hunks.reduce((n, hk) => n + hk.deleted.length, 0);
    const done = hunks.length && hunks.every((hk) => ix.viewed.has(hk.hash));
    nav.append(h('a', { className: `stepitem${S.tab === 'walkthrough' && current === i ? ' on' : ''}${done ? ' done' : ''}`, href: app.link('walkthrough', i), title: s.title },
      h('span', { className: 'num' }, done ? '✓' : i + 1),
      h('span', { className: 'body' }, h('span', { className: 't' }, s.title),
        h('span', { className: 'm' }, `${files} ${files === 1 ? 'file' : 'files'}`, h('span', { className: 'plus' }, ` +${add}`), h('span', { className: 'minus' }, ` −${del}`), s.mechanical ? ' · mechanical' : ''))));
  });
  nav.append(h('div', { className: 'tools' }, TOOLS.map(([tab, label]) => item(tab, label))));
  return nav;
}

function evidenceNode(app, e) {
  const { h } = app;
  const ref = e.type === 'commit' ? `commit ${e.ref.slice(0, 10)}` : e.type === 'code' ? e.ref : e.type === 'pr_body' ? 'PR description' : e.ref;
  const target = /^https:\/\//.test(e.ref) ? h('a', { href: e.ref, target: '_blank', rel: 'noopener' }, ref)
    : e.type === 'code' ? h('a', { onclick: () => { const m = /^(.+?):(\d+)(?:-(\d+))?$/.exec(e.ref); if (m) app.openSource(m[1], +m[2], 'head', [+m[2], +(m[3] ?? m[2])]); } }, ref) : ref;
  return h('div', {}, h('div', { className: 'muted', style: 'font-size:12px' }, e.type, ' · ', target), h('div', { className: `quote${e.reason ? ' bad' : ''}`, title: e.reason ?? '' }, e.quote));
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

// a collapsible card; its open state is remembered for each kind of card
function card(app, key, title, extra, body, open = true) {
  const { h } = app;
  const saved = localStorage.getItem(`card:${key}`);
  const node = h('details', { className: 'panel', open: saved == null ? open : saved === '1' },
    h('summary', {}, h('span', { className: 't' }, title), extra ?? ''), h('div', { className: 'panel-body' }, body));
  node.addEventListener('toggle', () => localStorage.setItem(`card:${key}`, node.open ? '1' : '0'));
  return node;
}

// the files of some hunks as short links, one per file
function fileChips(app, hunkIds) {
  const { h, index } = app;
  const ix = index();
  const first = new Map();
  for (const id of hunkIds) if (ix.hunks.has(id) && !first.has(fileOfHunk(id))) first.set(fileOfHunk(id), id);
  return h('span', { className: 'chips' }, [...first].map(([path, id]) => h('a', { className: 'chip mono', href: app.link('files', path, id), title: path }, path.split('/').pop())));
}

// the questions about the whole PR, with a field to ask one
function prQuestions(app) {
  const { S, h, api, toast } = app;
  const list = S.data.threads.filter((t) => t.kind === 'pr');
  const input = h('input', { className: 'grow', placeholder: 'Ask about the whole PR or the code base', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Enter') send(); } });
  const send = async () => {
    if (!input.value.trim()) return;
    try { await api('POST', `/api/reviews/${S.id}/threads`, { scope: 'pr', question: input.value.trim() }); input.value = ''; await app.reload(); } catch (err) { toast(err.message); }
  };
  return h('div', {}, list.map((t) => app.threadNode(t)), h('div', { className: 'row' }, input, h('button', { onclick: send }, 'Ask')));
}

export function overview(app) {
  const { S, h, badge, index } = app;
  const { review, github, commits, run } = S.data;
  const r = S.results;
  const ix = index();
  const unitLink = (id) => {
    const u = r.units?.units.find((x) => x.unit_id === id);
    return u ? h('a', { href: app.link('files', fileOfHunk(u.hunks[0]), u.hunks[0]) }, u.title) : id;
  };
  const findings = r.codex?.findings ?? [];
  const live = findings.filter((f) => ix.verdict.get(f.id)?.verdict !== 'refuted');
  const failed = (run?.stages ?? []).filter((s) => s.status === 'failed');
  const notMentioned = r.scope?.not_mentioned ?? [], unrelated = r.scope?.unrelated ?? [];
  const unexplained = (r.units?.units ?? []).filter((u) => u.why_source === 'unknown');
  const nUnexplained = unexplained.length + notMentioned.length + unrelated.length;
  const checks = r.checklist?.items ?? [];
  const verdicts = ['fail', 'pass', 'not_applicable'].map((v) => [v, checks.filter((x) => x.verdict === v).length]).filter(([, n]) => n);
  const pill = (text, cls = 'unknown') => h('span', { className: `badge ${cls}` }, text);
  const notYet = (stage) => h('p', { className: 'muted' }, `The ${stage} stage did not run yet.`);
  const walk = lastWalk(app);
  page(app, null, h('div', { className: 'page' }, h('div', { className: 'inner narrow' },
    h('div', { className: 'kicker' }, github ? ['by ', h('b', {}, github.pr.author), ` into ${github.pr.base} · ${commits.length} commits`] : `local review · ${commits.length} commits`,
      (github?.pr.labels ?? []).map((l) => pill(l))),
    h('h1', {}, github ? h('span', { className: 'muted' }, `#${github.pr.number} `) : '', review.title ?? review.key),
    failed.length ? h('div', { className: 'warn' }, `${failed.length} ${failed.length === 1 ? 'stage' : 'stages'} failed: ${failed.map((s) => s.stage).join(', ')}. `, h('a', { href: app.link('pipeline') }, 'Open the pipeline')) : '',
    card(app, 'summary', 'Summary', null, r.summary ? [h('p', {}, r.summary.goal),
      h('div', { className: 'row' }, r.story ? h('a', { className: 'btn primary', href: walk ? app.link('walkthrough', ...walk) : app.link('walkthrough', 0) }, walk ? 'Continue the walkthrough' : 'Start the walkthrough') : '',
        h('a', { className: 'btn', href: app.link('files') }, 'Changed files'))] : notYet('summary')),
    card(app, 'risks', 'Top risks', r.summary?.top_risks.length ? pill(r.summary.top_risks.length) : null,
      r.summary ? (r.summary.top_risks.length ? h('ul', { className: 'list' }, r.summary.top_risks.map((x) => h('li', {}, app.md(x.text), fileChips(app, x.hunks)))) : h('p', { className: 'muted' }, 'No risks named.')) : notYet('summary')),
    card(app, 'bugs', 'Bugs', r.codex ? pill(live.length ? `${live.length} to check` : 'none', live.length ? 'failed' : 'done') : null,
      r.codex ? [live.length ? h('div', {}, live.map((f) => h('a', { className: 'bugrow', href: app.link('bugs', f.id) }, pill(f.severity, f.severity), h('span', { className: 'grow' }, f.title), pill(ix.verdict.get(f.id)?.verdict ?? 'not verified', ix.verdict.get(f.id)?.verdict ?? 'unknown'))))
        : h('p', { className: 'muted' }, 'Codex found no bugs.'),
        findings.length > live.length ? h('p', { className: 'muted' }, `The verification refuted ${findings.length - live.length} more.`) : ''] : notYet('Codex review'), live.length > 0),
    r.summary?.questions_for_author.length ? card(app, 'questions', 'Questions for the author', pill(r.summary.questions_for_author.length), h('ul', { className: 'list' }, r.summary.questions_for_author.map((q) => h('li', {}, app.md(q)))), false) : '',
    r.units || r.scope ? card(app, 'unexplained', 'Unexplained changes', pill(nUnexplained || 'none', nUnexplained ? 'inferred' : 'done'),
      nUnexplained ? h('ul', { className: 'list' },
        unexplained.map((u) => h('li', {}, unitLink(u.unit_id), h('span', { className: 'muted' }, ' · no motivation found'))),
        notMentioned.map((x) => h('li', {}, unitLink(x.unit_id), h('span', { className: 'muted' }, ` · not in the description: ${x.reason}`))),
        unrelated.map((x) => h('li', {}, unitLink(x.unit_id), h('span', { className: 'muted' }, ` · unrelated to the goal: ${x.reason}`))))
        : h('p', { className: 'muted' }, 'Each change has a motivation.'), false) : '',
    r.checklist ? card(app, 'checklist', 'Checklist', h('span', { className: 'pills' }, verdicts.map(([v, n]) => pill(`${n} ${v.replace('_', ' ')}`, v))),
      checks.length ? h('div', {}, checks.map((x) => h('div', { className: 'check' }, pill(x.verdict.replace('_', ' '), x.verdict), h('div', { className: 'grow' }, app.md(x.item), h('div', { className: 'muted' }, x.explanation)))))
        : h('p', { className: 'muted' }, r.checklist.note), false) : '',
    card(app, 'ask', 'Questions about the PR', S.data.threads.some((t) => t.kind === 'pr') ? pill(S.data.threads.filter((t) => t.kind === 'pr').length) : null, prQuestions(app), S.data.threads.some((t) => t.kind === 'pr')))));
}

// ---------- files ----------

// marks all hunks of a file viewed, or not viewed
async function markFile(app, f, viewed) {
  for (const hk of f.hunks) await app.api('POST', `/api/reviews/${app.S.id}/viewed`, { hash: hk.hash, viewed });
  await app.reload();
}

// the check of a changed file in the left panel: all its hunks viewed, some, or none
function fileCheck(app, f, viewed) {
  if (!f?.hunks.length) return '';
  const left = f.hunks.filter((hk) => !viewed.has(hk.hash)).length;
  // a click on the check must not open the file
  return app.h('input', { type: 'checkbox', checked: !left, indeterminate: left > 0 && left < f.hunks.length, title: left ? `${left} of ${f.hunks.length} hunks not viewed` : 'all hunks viewed',
    onclick: (e) => { e.preventDefault(); e.stopPropagation(); markFile(app, f, left > 0); } });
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
    if (dir) tree.append(h('div', { className: 'dir mono ellipsis', title: dir }, `${dir}/`));
    for (const f of list) {
      const d = desc.get(f.path);
      tree.append(h('a', { className: `file${f.path === current ? ' on' : ''}`, href: app.link('files', f.path), title: `${f.oldPath ? `${f.oldPath} → ` : ''}${f.path}${d ? `\n\n${d.summary}\n(${d.kind})` : ''}${scores[f.path] != null ? `\nrisk: ${scores[f.path]}` : ''}` },
        h('span', { className: 'dot', style: `background:${scores[f.path] == null ? 'var(--line)' : riskColor(scores[f.path])}` }),
        h('span', { className: `st ${f.status}` }, f.status),
        h('span', { className: 'name mono' }, f.path.split('/').pop()),
        h('span', { className: 'plus mono' }, `+${f.additions}`), h('span', { className: 'minus mono' }, `−${f.deletions}`), fileCheck(app, f, ix.viewed)));
    }
  }
}

// the repository at the head; a directory loads when it opens, and the directories of the open file are open
const lsCache = new Map(); // "review:head:dir" -> entries
const expandedKey = (app) => `expanded:${app.S.id}`;
function explorer(app, tree, current, top) {
  const { S, h, api } = app;
  const { viewed } = app.index();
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
          h('span', { className: 'chev' }, ''), h('span', { className: `name mono${e.changed ? ' changed' : ''}` }, e.name), e.changed ? h('span', { className: 'unviewed', title: 'changed by the PR' }, '●') : '',
          fileCheck(app, S.data.files.find((f) => f.path === e.path), viewed)));
      }
    }
  };
  const body = h('div');
  tree.append(body);
  render('', 0, body).then(() => (top == null ? tree.querySelector('.file.on')?.scrollIntoView({ block: 'center' }) : (tree.scrollTop = top)));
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
  if (tabs.length < 2) return strip;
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

// the GitHub threads that the reviewer folded or unfolded, by thread id
const FOLDED = new Map();
const ghComment = (app, c) => app.h('div', { className: 'ghc' },
  app.h('div', {}, app.h('b', {}, c.author ?? 'someone'), ' ', app.h('a', { href: c.url, target: '_blank', rel: 'noopener', className: 'muted' }, c.at?.slice(0, 10) ?? 'open')),
  app.ghBody(c));

function renderNote(app, n) {
  const { h, md, api, threadNode, toast } = app;
  if (!n) return h('div');
  if (n.kind === 'thread') return h('div', { className: 'pr-note' }, h('div', { className: 'h' }, `Question · ${n.t.messages.some((m) => m.source === 'agent') ? n.t.backend : 'answered from the analysis'}`), threadNode(n.t, { compact: true }));
  if (n.kind === 'github') {
    // a click on the head folds the thread; a resolved thread starts folded
    const folded = FOLDED.get(n.t.id) ?? n.t.resolved;
    const arrow = h('span', { className: 'muted' }, folded ? '▸' : '▾');
    const body = h('div', { hidden: folded }, n.t.comments.map((c) => ghComment(app, c)));
    const toggle = () => { body.hidden = !body.hidden; arrow.textContent = body.hidden ? '▸' : '▾'; FOLDED.set(n.t.id, body.hidden); };
    const who = [...new Set(n.t.comments.map((c) => c.author ?? 'someone'))].join(', ');
    return h('div', { className: 'pr-note' },
      h('div', { className: 'h fold', title: 'Click to fold or unfold', onclick: toggle }, arrow, 'GitHub thread', n.t.resolved ? ' · resolved' : '',
        h('span', { className: 'muted ellipsis', style: 'font-weight:400' }, `${who} · ${n.t.comments.length} ${n.t.comments.length === 1 ? 'comment' : 'comments'}`)),
      body);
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

// the side panel of a hunk, or of the file with `hunk` null; `close` hides it
function sidePanel(app, path, hunk, file, close) {
  const { S, h, badge, index, api, short } = app;
  const ix = index();
  const side = h('aside', { id: 'side' }, h('button', { className: 'icon close', title: 'Close (Esc)', onclick: close }, '×'));
  const add = (...children) => side.append(h('div', {}, ...children));
  const f = S.data.files.find((x) => x.path === path);
  const desc = (S.results.files?.files ?? []).find((x) => x.path === path);
  if (!hunk) {
    add(h('h3', {}, 'File'), desc ? h('div', {}, desc.summary, ' ', badge(desc.kind, 'unknown')) : h('div', { className: 'muted' }, 'No description yet.'), fileQuestions(app, path));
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
    // the rest is collapsed
    unit ? section(app, 'intent', 'Intent details', unit.evidence.length ? `· ${unit.evidence.length} quotes` : null, details) : '',
    unit?.questions_for_author?.length ? section(app, 'questions', 'Questions for the author', unit.questions_for_author.length, h('ul', {}, unit.questions_for_author.map((q) => h('li', {}, q)))) : '',
    section(app, 'commits', 'Commits', commits.length ? `${commits.length} · ${commits.at(-1).subject}` : '0',
      commits.length ? commits.map((c) => commitRow(app, c, ix.commitIndex.get(c.sha) ?? 0)) : h('div', { className: 'muted' }, 'No commit found for these lines.')),
    ghThreads.length ? section(app, `github`, 'GitHub threads', `${ghThreads.length}${openThreads ? `, ${openThreads} open` : ''}`,
      ghThreads.map((t) => h('div', { className: 'card' }, h('div', { className: 'head' }, h('span', { className: 't' }, `line ${t.line ?? t.originalLine}`), t.resolved ? badge('resolved', 'done') : badge('open', 'running')),
        t.comments.map((c) => ghComment(app, c)))), openThreads > 0) : '',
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
  if (!path) return page(app, null, h('div', { className: 'empty grow' }, 'The PR has no changed files.'));
  const hunkFromTarget = target && ix.hunks.has(target) ? target : null;

  // a refresh keeps the diff and replaces the tree and the side panel
  if (refresh && ON.view && ON.path === path && ON.style === S.style && S.data.review.head === ON.head && ON.target === target) {
    const file = await app.fileData(path);
    app.$('rail').replaceWith(rail(app, path));
    if (ON.sideOpen) app.$('side').replaceWith(sidePanel(app, path, ON.hunk, file, ON.closeSide));
    ON.view.setNotes(fileNotes(app, path, file));
    return;
  }

  const f = S.data.files.find((x) => x.path === path);
  const desc = (S.results.files?.files ?? []).find((x) => x.path === path);
  const host = h('div', { className: 'diffhost' });
  const bar = h('div', { className: 'riskbar' });
  const questions = S.data.threads.filter((t) => t.kind === 'file' && t.anchor.file === path).length;
  const center = h('section', { id: 'center' },
    openTabs(app, path),
    // the diff shows the path; the bar tells what the file does
    h('div', { className: 'filebar' }, f.oldPath ? h('span', { className: 'muted mono ellipsis', title: `${f.oldPath} → ${f.path}` }, `from ${f.oldPath.split('/').pop()}`) : '',
      desc ? h('span', { className: 'ellipsis grow', title: desc.summary }, desc.summary) : h('span', { className: 'grow muted' }, 'No description yet.'),
      h('button', { className: 'ghost', title: 'Ask about this file', onclick: () => app.askDialog({ file: path }) }, 'Ask'),
      questions ? h('button', { className: 'ghost', title: 'The questions about this file', onclick: () => openSide(null) }, `Questions ${questions}`) : '',
      f.status !== 'D' ? h('button', { className: 'ghost', title: 'Show the unchanged lines too', onclick: () => { S.wholeFile = !S.wholeFile; files(app, { refresh: false }); } }, S.wholeFile ? 'Changes only' : 'Whole file') : ''),
    h('div', { className: 'diffwrap' }, host, bar));
  // the side panel opens from the risk bar, a link or j/k, and closes with × or Esc
  const sideGutter = gutter(app, 'side');
  const side = h('aside', { id: 'side' });
  sideGutter.hidden = side.hidden = true;
  page(app, path, center, sideGutter, side);
  let file = null;
  const openSide = (id) => {
    ON.hunk = id;
    ON.sideOpen = true;
    app.$('side').replaceWith(sidePanel(app, path, id, file, ON.closeSide));
    sideGutter.hidden = false;
  };
  ON.closeSide = () => {
    ON.sideOpen = false;
    ON.hunk = null;
    app.$('side').hidden = sideGutter.hidden = true;
  };
  Object.assign(ON, { path, style: S.style, head: S.data.review.head, hunk: hunkFromTarget, target, sideOpen: false });
  app.setLastFile(path);
  if (f.binary) return host.replaceChildren(h('div', { className: 'empty' }, 'Binary file.'));

  file = await app.fileData(path);
  if (ON.path !== path) return;
  // a find match in the collapsed lines opens the whole file
  ON.findHidden = () => { S.wholeFile = true; files(app, { refresh: false }); };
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
  const selectHunk = openSide;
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
    onSelect: app.onSelect,
  });
  mounted(app);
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
    if (e.key === 'Escape' && ON.sideOpen) ON.closeSide();
    if (e.key === 'v' && ON.hunk) {
      const hk = ix.hunks.get(ON.hunk);
      app.api('POST', `/api/reviews/${S.id}/viewed`, { hash: hk.hash, viewed: !ix.viewed.has(hk.hash) }).then(() => app.reload());
    }
  };
  const first = hunkFromTarget ?? (range && hunkAt('additions', range[0])?.id);
  if (first) selectHunk(first);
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
  page(app, path, center);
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
    mounted(app);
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

// the intent of a change unit inside the diff: two lines, a click shows all
function unitNote(app, u) {
  const { h } = app;
  const body = h('div', { className: 'clamp' }, u.what, u.why ? [' ', h('b', {}, 'Why: '), u.why] : '');
  return h('div', { className: 'pr-note step', title: 'Click to show all', onclick: () => body.classList.toggle('clamp') },
    h('div', { className: 'h' }, u.title, ' ', h('span', { className: `badge ${u.why_source}` }, `why: ${u.why_source}`)), body);
}

export async function walkthrough(app, { refresh } = {}) {
  const { S, h, index } = app;
  const ix = index();
  const steps = S.results.story?.steps;
  if (!steps) return page(app, null, h('div', { className: 'empty grow' }, 'The story stage did not run yet.'));
  // the tab with no step opens the step and the file that were open last
  const args = S.args.length ? S.args : (lastWalk(app) ?? []);
  const n = Math.min(Math.max(0, +(args[0] ?? 0)), steps.length - 1);
  const step = steps[n];
  const paths = stepPaths(app, n);
  // all files of the step in one view by default ("*"); a click on a file shows only that file
  const all = !paths.includes(args[1]) && paths.length > 1;
  const path = all ? '*' : paths.includes(args[1]) ? args[1] : paths[0];
  const shown = all ? paths : path ? [path] : [];
  try { localStorage.setItem(walkKey(app), JSON.stringify([n, path ?? null])); } catch {}
  const viewKey = `walk|${n}|${path}|${S.style}|${S.data.review.head}`;
  // a refresh, for example a new answer, keeps the diff and its scroll position
  if (refresh && ON.view && ON.viewKey === viewKey && ON.notesFor) return ON.view.setNotes(ON.notesFor());

  const host = h('div', { className: 'diffhost' });
  const split = new Map(paths.map((p) => [p, splitByStep(S.data.files.find((x) => x.path === p), n, S.results.units.units, steps)]));
  const partial = (p) => split.get(p).own.length < split.get(p).total;
  // the pages of a step: all files, then each file; past the last page is the next step
  const pages = paths.length > 1 ? ['*', ...paths] : paths;
  const fi = pages.indexOf(path);
  const nextFile = () => (fi < pages.length - 1 ? app.go('walkthrough', n, pages[fi + 1]) : n < steps.length - 1 && app.go('walkthrough', n + 1));
  const prevFile = () => (fi > 0 ? app.go('walkthrough', n, pages[fi - 1]) : n > 0 && app.go('walkthrough', n - 1));
  const chip = (p, label, title, extra) => h('a', { className: `fchip${p === path ? ' on' : ''}`, href: app.link('walkthrough', n, p), title }, label, extra);
  // the arrows come first, so a long file name does not move them
  const chips = h('div', { className: 'fchips' },
    paths.length > 1 ? [h('button', { className: 'icon', title: 'Previous file ([)', onclick: prevFile }, '‹'), h('button', { className: 'icon', title: 'Next file (])', onclick: nextFile }, '›')] : '',
    paths.length > 1 ? chip('*', `All ${paths.length} files`, 'All files of this step in one view') : '',
    paths.map((p) => partial(p)
      ? chip(p, p.split('/').pop(), `${p}\n${split.get(p).own.length} of its ${split.get(p).total} hunks are in this step`, h('span', { className: 'muted' }, ` ${split.get(p).own.length}/${split.get(p).total}`))
      : chip(p, p.split('/').pop(), p)));
  const rest = (p) => h('span', { className: 'muted' },
    `${split.get(p).own.length} of ${split.get(p).total} hunks of ${p.split('/').pop()} are in this step.`,
    split.get(p).otherSteps.length ? [' Others: ', split.get(p).otherSteps.map((i, j) => [j ? ', ' : '', h('a', { onclick: () => app.go('walkthrough', i, p), title: steps[i].title }, `step ${i + 1}`)])] : '',
    ' · ', h('a', { onclick: () => app.go('files', p) }, 'whole diff'));
  const desc = h('div', { className: 'desc clamp', title: 'Click to show all', onclick: () => desc.classList.toggle('clamp') }, app.md(step.explanation));
  const head = h('div', { className: 'stephead' },
    h('div', { className: 'row' }, h('span', { className: 'muted' }, `Step ${n + 1} of ${steps.length}`), h('b', { className: 'grow ellipsis', title: step.title }, step.title),
      h('button', { className: 'icon', title: 'Previous step (p)', disabled: n === 0, onclick: () => app.go('walkthrough', n - 1) }, '‹'),
      h('button', { className: 'icon', title: 'Next step (n)', disabled: n === steps.length - 1, onclick: () => app.go('walkthrough', n + 1) }, '›')),
    desc,
    paths.length ? chips : '',
    !all && path && partial(path) ? h('div', { className: 'stepper' }, rest(path)) : '');
  page(app, n, h('section', { id: 'center' }, head, h('div', { className: 'diffwrap' }, host)));
  Object.assign(ON, { viewKey, notesFor: null });
  ON.key = (e) => {
    if (e.key === 'n' && n < steps.length - 1) app.go('walkthrough', n + 1);
    if (e.key === 'p' && n > 0) app.go('walkthrough', n - 1);
    if (e.key === ']') nextFile();
    if (e.key === '[') prevFile();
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
    renderNote: (x) => (x?.u ? unitNote(app, x.u) : renderNote(app, x)),
  });
  mounted(app);
  ON.notesFor = notesFor;
  if (n + 1 < steps.length) for (const p of stepPaths(app, n + 1).slice(0, 2)) {
    const f = S.data.files.find((x) => x.path === p);
    if (!f.binary) app.fileData(p).then((d) => prefetch([stepItem(app, n + 1, f, d)]));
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
  if (!codex) return page(app, null, h('div', { className: 'empty grow' }, 'The Codex review did not run yet. ', h('a', { href: app.link('pipeline') }, 'Open the pipeline')));
  const [fid, stepArg] = S.args;
  // a question about a finding belongs to the Codex review of one head
  const ofCodex = (t) => t.kind === 'finding' && (t.anchor.head ?? S.data.heads?.codex) === S.data.heads?.codex;
  const older = S.data.threads.filter((t) => t.kind === 'finding' && !ofCodex(t));
  const card = (f) => {
    const v = ix.verdict.get(f.id);
    const ask = h('input', { className: 'grow', placeholder: 'Ask Codex about this bug', onkeydown: (e) => { e.stopPropagation(); if (e.key === 'Enter') askCodex(); } });
    const askRow = h('div', { className: 'row', style: 'margin-top:8px', hidden: true }, ask, h('button', { onclick: () => askCodex(), disabled: !f.session }, 'Ask'));
    const threads = S.data.threads.filter((t) => ofCodex(t) && t.anchor.finding === f.id);
    const askCodex = async () => {
      if (!ask.value.trim()) return;
      try { await api('POST', `/api/reviews/${S.id}/threads`, { finding: f.id, question: ask.value.trim() }); ask.value = ''; await app.reload(); } catch (err) { toast(err.message); }
    };
    const fix = h('pre', { className: 'patch' });
    fix.innerHTML = f.fix.patch.split('\n').map((l) => `<span style="color:${l[0] === '+' && !l.startsWith('+++') ? 'var(--add)' : l[0] === '-' && !l.startsWith('---') ? 'var(--del)' : 'inherit'}">${l.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])}</span>`).join('\n');
    // the summary and the actions first; the proof is one click away
    return h('div', { className: `card bug${f.id === fid ? ' on' : ''}`, id: `bug-${f.id}` },
      h('div', { className: 'head' }, badge(f.severity), h('span', { className: 't' }, f.title), badge(v?.verdict ?? 'not verified', v?.verdict ?? 'unknown')),
      h('p', {}, app.md(f.summary)),
      h('div', { className: 'row' },
        h('button', { className: 'primary', disabled: !f.walkthrough.length, onclick: () => app.go('bugs', f.id, 0) }, `Walk through · ${f.walkthrough.length} steps`),
        h('button', { onclick: async () => {
          const d = suggestionDraft(app, f);
          if (!d) return toast('No walkthrough location is inside the diff. GitHub takes line comments only on lines of the diff.');
          try { await api('POST', `/api/reviews/${S.id}/drafts`, d); toast(`Draft comment on ${d.path}:${d.start}.`); await app.reload(); } catch (err) { toast(err.message); }
        } }, 'Make comment'),
        h('button', { className: 'ghost', disabled: !f.session, title: f.session ? '' : 'The Codex session is not available', onclick: () => { askRow.hidden = false; ask.focus(); } }, 'Ask Codex'),
        h('span', { className: 'grow' }),
        f.fix.patch.trim() ? badge(f.fix_applies ? 'fix applies' : 'fix does not apply', f.fix_applies ? 'done' : 'failed') : ''),
      h('details', { className: 'more' }, h('summary', {}, 'Trigger, verification and fix'),
        h('div', { className: 'kv2' },
          h('b', {}, 'Trigger'), h('pre', {}, f.trigger),
          v ? [h('b', {}, 'Verification'), h('div', {}, app.md(v.reasons))] : '',
          h('b', {}, 'Fix'), h('div', {}, app.md(f.fix.explanation), f.fix_error ? h('div', { className: 'muted mono' }, f.fix_error) : '', f.fix.patch.trim() ? fix : ''),
          f.fix.test ? [h('b', {}, 'Test'), h('pre', {}, f.fix.test)] : '',
          h('b', {}, 'Confidence'), h('div', {}, f.confidence, f.dropped_steps ? h('span', { className: 'muted' }, ` · ${f.dropped_steps} walkthrough steps pointed at missing lines and were dropped`) : ''))),
      threads.map((t) => app.threadNode(t)),
      askRow);
  };
  const live = codex.findings.filter((f) => ix.verdict.get(f.id)?.verdict !== 'refuted');
  const refuted = codex.findings.filter((f) => ix.verdict.get(f.id)?.verdict === 'refuted');
  const listPane = h('div', { className: 'page', id: 'bug-list' }, h('div', { className: 'inner narrow' },
    h('h1', {}, 'Bugs', h('span', { className: 'muted' }, ` ${live.length}`)),
    live.length ? live.map(card) : h('p', { className: 'muted' }, 'No bugs found.'),
    refuted.length ? h('details', {}, h('summary', {}, `Refuted by the verification (${refuted.length})`), refuted.map(card)) : '',
    older.length ? h('details', {}, h('summary', {}, `Questions about the bugs of an older analysis (${older.length})`), older.map((t) => app.threadNode(t))) : ''));
  const f = codex.findings.find((x) => x.id === fid);
  if (!f || stepArg == null || !f.walkthrough.length) {
    page(app, null, listPane);
    if (f) setTimeout(() => document.getElementById(`bug-${f.id}`)?.scrollIntoView({ block: 'start' }), 50);
    return;
  }
  // the walkthrough of one finding, one location at a time
  const n = Math.min(Math.max(0, +stepArg), f.walkthrough.length - 1);
  const s = f.walkthrough[n];
  const viewKey = `bug|${f.id}|${n}|${S.data.review.head}`;
  // a refresh, for example a new answer, keeps the code view and its scroll position
  if (refresh && ON.view && ON.viewKey === viewKey && ON.notesFor) return ON.view.setNotes(ON.notesFor());
  const host = h('div', { className: 'diffhost' });
  const stepper = h('div', { className: 'stephead' },
    h('div', { className: 'row' }, h('span', { className: 'muted' }, `Bug · step ${n + 1} of ${f.walkthrough.length}`), h('b', { className: 'grow ellipsis', title: f.title }, f.title),
      h('button', { className: 'icon', title: 'Previous step (p)', disabled: n === 0, onclick: () => app.go('bugs', f.id, n - 1) }, '‹'),
      h('button', { className: 'icon', title: 'Next step (n)', disabled: n === f.walkthrough.length - 1, onclick: () => app.go('bugs', f.id, n + 1) }, '›'),
      h('button', { className: 'ghost', onclick: () => app.go('bugs', f.id) }, 'Close')),
    h('div', { className: 'stepper' }, h('span', { className: 'mono', title: s.file }, `${s.file.split('/').pop()}:${s.lines.join('-')}`),
      h('span', { className: 'dots' }, f.walkthrough.map((x, i) => h('a', { className: `dot2${i === n ? ' on' : ''}`, title: `${x.file}:${x.lines.join('-')}\n${x.explanation}`, onclick: () => app.go('bugs', f.id, i) }, i + 1))),
      s.commit ? h('span', { className: 'muted' }, `line from ${app.short(s.commit)}`) : ''),
    h('div', { className: 'desc' }, app.md(s.explanation)));
  page(app, null, h('section', { id: 'center' }, stepper, h('div', { className: 'diffwrap' }, host)));
  Object.assign(ON, { viewKey, notesFor: null });
  ON.key = (e) => {
    if (e.key === 'n' && n < f.walkthrough.length - 1) app.go('bugs', f.id, n + 1);
    if (e.key === 'p' && n > 0) app.go('bugs', f.id, n - 1);
  };
  try {
    const { content } = await api('GET', `/api/reviews/${S.id}/source?path=${encodeURIComponent(s.file)}`);
    const [a, b] = [s.lines[0], s.lines[1] ?? s.lines[0]];
    // the questions, drafts and GitHub threads on this file
    const notesFor = () => fileNotes(app, s.file, { old: '', new: content });
    ON.view = mountView(host, { kind: 'file', name: s.file, contents: content }, {
      css: rangeCss([{ side: 'additions', start: a, end: b, css: 'background: light-dark(#ffe3e3, #3a1517) !important' }], 'file'),
      notes: notesFor(),
      renderNote: (x) => renderNote(app, x),
      onSelect: app.onSelect,
    });
    mounted(app);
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
  page(app, null, h('div', { className: 'page' }, h('div', { className: 'inner narrow' },
    h('h1', {}, 'How the PR was built'),
    story ? h('ol', { className: 'timeline' }, story.map((x) => h('li', { className: x.unverified ? 'unverified' : '' },
      h('div', {}, badge(x.kind.replace('_', ' '), 'unknown'), ' ', app.md(x.text)),
      h('div', { className: 'muted small' }, x.refs.length ? x.refs.map((r, i) => [i ? ' · ' : '', refNode(r)]) : 'no source passed the check'))))
      : h('p', { className: 'muted' }, 'The history stage did not run yet.'),
    card(app, 'timeline', 'Commits, reviews and force pushes', badge(events.length), [h('table', {}, events.map(row)), rangeOut], false),
    (extra?.churn ?? []).length ? card(app, 'churn', 'Code that the author added and then deleted', badge(extra.churn.length),
      h('table', {}, extra.churn.map((c) => h('tr', {}, h('td', { className: 'mono' }, c.path), h('td', {}, 'added in ', h('span', { className: 'mono' }, short(c.added_in)), ', deleted in ', h('span', { className: 'mono' }, short(c.deleted_in)), ` · ${c.count} lines`,
        h('pre', { className: 'muted' }, c.lines.join('\n')), h('div', { className: 'muted' }, commits.find((x) => x.sha === c.deleted_in)?.subject ?? ''))))), false) : '')));
}

// ---------- since my last review ----------

export async function rounds(app) {
  const { S, h, badge, api } = app;
  const box = h('div', { className: 'empty grow' }, 'Comparing…');
  page(app, null, box);
  let res;
  try { res = await api('GET', `/api/reviews/${S.id}/rounds${S.args[1] ? `?since=${S.args[1]}` : ''}`); } catch (err) { return box.replaceChildren(h('span', { className: 'error' }, err.message)); }
  if (res.none) return box.replaceChildren(res.reason);
  if (!res.files.length) return box.replaceChildren(`No PR changes since ${app.short(res.oldHead)}.`);
  const path = res.files.some((f) => f.path === S.args[0]) ? S.args[0] : res.files[0].path;
  const f = res.files.find((x) => x.path === path);
  const host = h('div', { className: 'diffhost' });
  const since = h('select', { title: 'Compare with', onchange: () => app.go('rounds', path, since.value) },
    (res.choices.some((c) => c.head === res.oldHead) ? res.choices : [{ head: res.oldHead, label: 'the link' }, ...res.choices]).map((c) => h('option', { value: c.head, selected: c.head === res.oldHead }, `${c.label} · ${app.short(c.head)}`)));
  const tree = h('nav', { className: 'subnav' }, h('div', { className: 'dir' }, 'since ', since), h('div', { className: 'dir' }, 'the merges of the base branch are not shown'),
    res.files.map((x) => h('a', { className: `file${x.path === path ? ' on' : ''}`, href: app.link('rounds', x.path, S.args[1]), title: x.conflict ? 'The base branch changed this file in a conflicting way: the view shows the raw change' : x.path },
      h('span', { className: `st ${x.status}` }, x.status), h('span', { className: 'name mono' }, x.path), x.conflict ? badge('raw', 'inferred') : '')),
    res.answered.length ? [h('div', { className: 'dir' }, 'review threads near the new changes'), res.answered.map((u, i) => h('a', { className: 'file', href: u, target: '_blank', rel: 'noopener' }, `thread ${i + 1}`))] : '');
  page(app, null, tree, h('section', { id: 'center' }, h('div', { className: 'filebar' }, h('b', { className: 'mono' }, path), f.conflict ? badge('conflict with the base: raw change from the old head', 'inferred') : ''), h('div', { className: 'diffwrap' }, host)));
  ON.view = mountView(host, { kind: 'diff', name: path, old: f.old, new: f.new }, { style: S.style, onSelect: app.onSelect });
  mounted(app);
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
  if (!b && !related.length) return page(app, null, h('div', { className: 'empty grow' }, 'The blast stage did not run yet.'));
  const symbols = b?.symbols ?? [];
  const cur = symbols.find((s) => s.name === S.args[0]) ?? symbols.find((s) => s.users.length) ?? symbols[0];
  // one line per user: where, in which function, and the line of code on hover
  const userRow = (u) => h('div', { className: 'userrow', title: `${u.file}:${u.line}\n${u.text}` },
    h('a', { className: 'mono', onclick: () => app.openSource(u.file, u.line) }, `${u.file.split('/').pop()}:${u.line}`),
    h('span', { className: 'mono muted ellipsis grow' }, u.function ?? u.text),
    u.test ? badge('test', 'done') : '', u.changed ? badge('changed in the PR', 'unknown') : '');
  page(app, null, h('nav', { className: 'subnav' }, h('div', { className: 'dir' }, 'changed functions'), symbols.map((s) => h('a', { className: `file${s === cur ? ' on' : ''}`, onclick: () => app.go('blast', s.name) }, h('span', { className: 'name mono' }, s.name), h('span', { className: 'muted' }, s.too_common ? 'common' : s.users.length)))),
    h('div', { className: 'page' }, h('div', { className: 'inner' },
      cur ? [h('h2', { className: 'mono' }, cur.name), h('div', { className: 'muted' }, cur.defined_in.map((d) => `${d.file}:${d.line} (${d.how})`).join(' · ')),
        cur.too_common ? h('p', { className: 'muted' }, `The name is too common for a text search: ${cur.total} matches.`) : [graph(app, cur),
          h('h3', {}, 'Direct users'), cur.users.length ? h('div', {}, cur.users.map(userRow)) : h('p', { className: 'muted' }, 'No users found.'),
          cur.second.map((x) => [h('h3', {}, `Users of ${x.function}`), h('div', {}, x.users.map(userRow))])]] : h('p', { className: 'muted' }, 'No changed symbols found.'),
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
  page(app, null, h('div', { className: 'page' }, h('div', { className: 'inner' },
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
        h('td', {}, h('button', { className: 'icon', title: 'Run this stage again', onclick: (e) => { e.stopPropagation(); act(`/api/reviews/${S.id}/stages/${s.stage}`, { pipeline: pick.value })(); } }, '↻')))))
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

// ---------- find, search and symbols ----------

// Ctrl+F in a code view; false where the page has no code, so the browser finds in the page
export function findInView(app, text) {
  if (!ON.view) return false;
  openFind(app, ON.view, { initial: text || null, onHidden: ON.findHidden });
  return true;
}

// Ctrl+Shift+F: the search panel in the rail
export function openSearch(app, text) {
  SEARCH.open = true;
  redrawRail(app);
  const panel = searchPanel(app);
  if (text) panel.setQuery(text);
  panel.focus();
}

// the definitions, implementations or references of a name; one definition opens at once
export async function goSymbol(app, name, kind) {
  if (!name) return;
  const res = await app.api('GET', `/api/reviews/${app.S.id}/symbol?name=${encodeURIComponent(name)}&kind=${kind}`).catch((err) => (app.toast(err.message), null));
  if (!res || res.cancelled) return;
  if (kind === 'definitions' && res.total === 1) {
    const [f] = res.files;
    return app.go('files', f.path, `L${f.matches[0].line}`);
  }
  if (!res.total) return app.toast(`No ${kind} of ${name} found by the text search.`);
  SEARCH.open = true;
  redrawRail(app);
  searchPanel(app).showResults({ name, kind }, res);
}
