// find in the open code (Ctrl+F)
export const FIND = { open: false, q: '', matchCase: false, word: false, regex: false };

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
export function openFind(app, view, { initial = null, onHidden = null, focus = true } = {}) {
  const { h } = app;
  if (!view) return;
  widget?.remove();
  FIND.open = true;
  if (initial) FIND.q = initial;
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
