// find in the open code (Ctrl+F), search in files (Ctrl+Shift+F), and the right-click menu of the code
export const FIND = { open: false, q: '', matchCase: false, word: false, regex: false, at: null };
export const SEARCH = { open: false, q: '', matchCase: false, word: false, regex: false, res: null, symbol: null, busy: false, error: null, seq: 0, node: null };

// the regular expression of a query, or an error text
export function compile({ q, matchCase, word, regex }) {
  if (!q) return null;
  const src = regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try {
    return new RegExp(word ? `\\b(?:${src})\\b` : src, matchCase ? 'g' : 'gi');
  } catch (err) {
    return err.message;
  }
}

function* matchesIn(text, re) {
  re.lastIndex = 0;
  for (let m; (m = re.exec(text)); ) {
    if (!m[0].length) { re.lastIndex++; continue; }
    yield m;
  }
}

// marks the matches in the rendered lines of the view; the renderer shows only the lines near the scroll position
function paint(view, re, cur) {
  if (!('highlights' in CSS)) return;
  const all = [], now = [];
  for (const root of re ? view.roots() : []) {
    const file = root.host.getAttribute('data-pr-file');
    for (const el of root.querySelectorAll('[data-line]')) {
      const text = el.textContent;
      const side = view.kind === 'file' ? 'additions' : el.closest('[data-deletions]') || el.dataset.lineType === 'change-deletion' ? 'deletions' : 'additions';
      for (const m of matchesIn(text, re)) {
        const range = textRange(el, m.index, m.index + m[0].length);
        if (!range) continue;
        const isCur = cur && cur.file === file && cur.side === side && cur.line === +el.dataset.line && cur.col === m.index;
        (isCur ? now : all).push(range);
      }
    }
  }
  CSS.highlights.set('pr-find', new Highlight(...all));
  CSS.highlights.set('pr-find-current', new Highlight(...now));
}

// a DOM range over the characters start..end of the text of `el`
function textRange(el, start, end) {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  let pos = 0, started = false;
  for (let n; (n = walk.nextNode()); ) {
    const len = n.data.length;
    if (!started && start < pos + len) { range.setStart(n, start - pos); started = true; }
    if (started && end <= pos + len) { range.setEnd(n, end - pos); return range; }
    pos += len;
  }
  return null;
}

let widget = null;

export function closeFind() {
  FIND.open = false;
  widget?.remove();
  widget = null;
  if ('highlights' in CSS) { CSS.highlights.delete('pr-find'); CSS.highlights.delete('pr-find-current'); }
}

// the find widget over the code view; `onHidden` shows the lines that the diff collapses
export function openFind(app, view, { initial = null, onHidden = null, focus = true, at = FIND.at } = {}) {
  const { h } = app;
  if (!view) return;
  widget?.remove();
  FIND.open = true;
  if (initial) FIND.q = initial;
  FIND.at = null;
  let matches = [], hidden = 0, i = 0, re = null;
  const input = h('input', { value: FIND.q, placeholder: 'Find', spellcheck: false });
  const count = h('span', { className: 'fcount' });
  const toggle = (key, label, title) => {
    const b = h('button', { className: `tog${FIND[key] ? ' on' : ''}`, title, onclick: () => { FIND[key] = !FIND[key]; b.classList.toggle('on', FIND[key]); run(true); input.focus(); } }, label);
    return b;
  };
  const go = (d) => {
    if (!matches.length) return;
    i = (i + d + matches.length) % matches.length;
    show();
  };
  const show = () => {
    const m = matches[i];
    count.textContent = `${i + 1} of ${matches.length}`;
    if (hidden) count.append(' · ', onHidden ? h('a', { title: 'Show the unchanged lines too', onclick: onHidden }, `${hidden} hidden`) : `${hidden} hidden`);
    view.scrollTo(m.line, m.side, m.file);
    paint(view, re, m);
  };
  // the matches in the lines that the view shows, in their order
  const run = (jump) => {
    FIND.q = input.value;
    re = compile(FIND);
    matches = [];
    hidden = 0;
    if (typeof re === 'string') { count.textContent = 'Invalid'; re = null; return paint(view, null); }
    if (re) for (const l of view.lines()) for (const m of matchesIn(l.text, re)) {
      if (l.visible) matches.push({ file: l.file, side: l.side, line: l.line, col: m.index });
      else hidden++;
    }
    if (!matches.length) {
      count.replaceChildren(re ? 'No results' : '');
      if (hidden) count.append(' · ', onHidden ? h('a', { onclick: onHidden }, `${hidden} in hidden lines`) : `${hidden} in hidden lines`);
      return paint(view, re);
    }
    if (jump) i = 0;
    // the first match at or after a line, for a find that starts from a clicked line or a search result
    if (at) {
      const k = matches.findIndex((m) => (at.file == null || m.file === at.file) && m.line >= at.line);
      if (k >= 0) i = k;
      at = null;
    }
    i = Math.min(i, matches.length - 1);
    show();
  };
  input.addEventListener('input', () => run(true));
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') closeFind();
    if (e.key === 'F3') { e.preventDefault(); go(e.shiftKey ? -1 : 1); }
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'f') { e.preventDefault(); input.select(); }
  });
  widget = h('div', { className: 'findbox' }, input,
    toggle('matchCase', 'Aa', 'Match case'), toggle('word', h('u', {}, 'ab'), 'Match whole word'), toggle('regex', '.*', 'Use regular expression'),
    count,
    h('button', { className: 'icon', title: 'Previous match (Shift+Enter)', onclick: () => go(-1) }, '↑'),
    h('button', { className: 'icon', title: 'Next match (Enter)', onclick: () => go(1) }, '↓'),
    h('button', { className: 'icon', title: 'Close (Escape)', onclick: closeFind }, '×'));
  view.host.closest('.diffwrap').append(widget);
  view.onRender(() => paint(view, re, matches[i]));
  widget.next = go;
  run(true);
  if (focus) { input.focus(); input.select(); }
}

export const findNext = (d) => widget?.next(d);

// ---------- search in files ----------

// the search panel in the rail; one node per review, so that a search keeps its text, its results and its scroll
export function searchPanel(app) {
  const { h, S } = app;
  if (SEARCH.node?.review === S.id) return SEARCH.node;
  const input = h('input', { value: SEARCH.q, placeholder: 'Search', spellcheck: false });
  const results = h('div', { className: 'results' });
  const meta = h('div', { className: 'smeta muted' });
  let timer = null;
  const toggle = (key, label, title) => {
    const b = h('button', { className: `tog${SEARCH[key] ? ' on' : ''}`, title, onclick: () => { SEARCH[key] = !SEARCH[key]; b.classList.toggle('on', SEARCH[key]); search(); } }, label);
    return b;
  };
  const search = () => {
    clearTimeout(timer);
    SEARCH.q = input.value;
    SEARCH.symbol = null;
    if (SEARCH.q.length < 2) { SEARCH.res = null; return draw(); }
    timer = setTimeout(() => load(`/api/reviews/${S.id}/search?q=${encodeURIComponent(SEARCH.q)}${SEARCH.matchCase ? '&case=1' : ''}${SEARCH.word ? '&word=1' : ''}${SEARCH.regex ? '&regex=1' : ''}`), 350);
  };
  input.addEventListener('input', search);
  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { clearTimeout(timer); search(); }
    if (e.key === 'Escape') input.blur();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); input.select(); }
  });
  const node = h('div', { className: 'searchpanel' },
    h('div', { className: 'sbox' }, input, toggle('matchCase', 'Aa', 'Match case'), toggle('word', h('u', {}, 'ab'), 'Match whole word'), toggle('regex', '.*', 'Use regular expression')),
    meta, results);
  const load = async (url) => {
    const mine = ++SEARCH.seq;
    SEARCH.busy = true;
    SEARCH.error = null;
    draw();
    try {
      const res = await app.api('GET', url);
      if (mine !== SEARCH.seq || res.cancelled) return;
      SEARCH.res = res;
    } catch (err) {
      if (mine !== SEARCH.seq) return;
      SEARCH.error = err.message;
      SEARCH.res = null;
    }
    SEARCH.busy = false;
    draw();
  };
  const draw = () => {
    const res = SEARCH.res;
    const sym = SEARCH.symbol;
    const re = sym ? new RegExp(`\\b${sym.name}\\b`, 'g') : compile(SEARCH);
    meta.replaceChildren(
      sym ? h('div', { className: 'row' }, h('b', { className: 'grow' }, `${{ definitions: 'Definitions', implementations: 'Implementations', references: 'References' }[sym.kind]} of ${sym.name}`),
        h('a', { onclick: () => { SEARCH.symbol = null; SEARCH.res = null; draw(); input.focus(); } }, 'back to search')) : '',
      SEARCH.busy ? 'Searching…' : SEARCH.error ? h('span', { className: 'error' }, SEARCH.error)
        : res ? `${res.total} ${res.total === 1 ? 'result' : 'results'} in ${res.files.length} ${res.files.length === 1 ? 'file' : 'files'}${res.truncated ? ', the first ones only' : ''}${sym ? ' · text search' : ''}` : '');
    results.replaceChildren();
    if (!res) return;
    let shown = 0;
    for (const f of res.files) {
      const body = h('div');
      const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '';
      const head = h('div', { className: 'rfile', title: f.path, onclick: () => (body.hidden = !body.hidden) },
        h('span', { className: 'name' }, f.path.split('/').pop()), h('span', { className: 'dirname' }, dir),
        f.changed ? h('span', { className: 'badge done' }, 'changed') : f.related ? h('span', { className: 'badge running' }, 'related') : '',
        h('span', { className: 'count' }, f.matches.length));
      for (const m of f.matches) {
        if (shown++ > 1500) break;
        body.append(h('a', { className: 'rmatch', href: app.link('files', f.path, `L${m.line}`), title: `${f.path}:${m.line}`, onclick: () => markInFile(sym, f.path, m.line) },
          h('span', { className: 'ln' }, m.line), marked(h, m.text, typeof re === 'string' ? null : re)));
      }
      results.append(head, body);
    }
    if (shown > 1500) results.append(h('div', { className: 'muted', style: 'padding:6px 14px' }, 'More results are not shown. Make the search narrower.'));
  };
  node.review = S.id;
  node.focus = () => { input.focus(); input.select(); };
  node.setQuery = (q) => { input.value = q; search(); };
  node.showResults = (symbol, res) => { ++SEARCH.seq; Object.assign(SEARCH, { symbol, res, busy: false, error: null }); draw(); };
  draw();
  SEARCH.node = node;
  return node;
}

// the opened file shows the matches of the search, from the line of the result
function markInFile(sym, file, line) {
  Object.assign(FIND, sym ? { q: sym.name, matchCase: true, word: true, regex: false } : { q: SEARCH.q, matchCase: SEARCH.matchCase, word: SEARCH.word, regex: SEARCH.regex });
  FIND.open = true;
  FIND.at = { file, line };
}

// the text of a line with its matches marked, the start of the line cut when the first match is far
function marked(h, text, re) {
  const t = text.replace(/^\s+/, '');
  const out = h('span', { className: 'rtext' });
  if (!re) return out.append(t), out;
  let last = 0;
  const parts = [];
  for (const m of matchesIn(t, re)) {
    parts.push(t.slice(last, m.index), h('mark', {}, m[0]));
    last = m.index + m[0].length;
  }
  parts.push(t.slice(last));
  if (typeof parts[0] === 'string' && parts[0].length > 40) parts[0] = `…${parts[0].slice(-30)}`;
  out.append(...parts);
  return out;
}

// ---------- the right-click menu of the code ----------

// the word under the mouse in a code view, and the selected text if any
export function wordAt(e) {
  const path = e.composedPath();
  const line = path.find((n) => n.dataset?.line != null && n.hasAttribute?.('data-line'));
  if (!line) return null;
  const root = line.getRootNode();
  const selected = root.getSelection?.()?.toString() ?? '';
  let word = null;
  const pos = document.caretPositionFromPoint?.(e.clientX, e.clientY, { shadowRoots: [root] });
  if (pos?.offsetNode?.nodeType === Node.TEXT_NODE && line.contains(pos.offsetNode)) {
    const t = pos.offsetNode.data;
    let a = pos.offset, b = pos.offset;
    while (a > 0 && /\w/.test(t[a - 1])) a--;
    while (b < t.length && /\w/.test(t[b])) b++;
    word = t.slice(a, b);
  }
  // with no caret position, the token under the mouse when it is one name
  if (!word && /^\s*\w+\s*$/.test(path[0].textContent ?? '')) word = path[0].textContent.trim();
  return { word: word && /^[A-Za-z_]\w*$/.test(word) ? word : null, selected: selected.trim(), file: root.host?.getAttribute('data-pr-file') ?? null, line: +line.dataset.line };
}

export function showMenu(app, e, at, actions) {
  const { word, selected } = at;
  const { h, $ } = app;
  const m = $('ctx');
  const item = (label, key, fn, disabled = false) => h('button', { disabled, onclick: () => { m.hidden = true; fn(); } }, h('span', {}, label), key ? h('span', { className: 'muted' }, key) : '');
  const text = selected || word || '';
  const short = text.length > 28 ? `${text.slice(0, 28)}…` : text;
  m.replaceChildren(
    item('Go to Definition', 'F12', () => actions.symbol(word, 'definitions'), !word),
    item('Go to Implementations', 'Ctrl+F12', () => actions.symbol(word, 'implementations'), !word),
    item('Find All References', 'Shift+F12', () => actions.symbol(word, 'references'), !word),
    h('hr'),
    item(text ? `Find “${short}” in File` : 'Find in File', 'Ctrl+F', () => { FIND.at = { file: at.file, line: at.line }; actions.find(text); }),
    item(text ? `Search “${short}” in Files` : 'Search in Files', 'Ctrl+Shift+F', () => actions.search(text)),
    h('hr'),
    item(word ? `Ask about ${word}` : 'Ask about the PR', '', () => actions.ask(word)),
    item('Copy', 'Ctrl+C', () => navigator.clipboard?.writeText(text), !text));
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(e.clientX, innerWidth - r.width - 8)}px`;
  m.style.top = `${Math.min(e.clientY, innerHeight - r.height - 8)}px`;
}
