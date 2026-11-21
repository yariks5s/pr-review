// one CodeView with one item: a diff or a whole file
import { CodeView, parseDiffFromFile } from '/vendor/pierre-diffs.mjs';
import { getOrCreateWorkerPoolSingleton } from '/vendor/pierre-diffs-worker.mjs';

const THEME = { dark: 'pierre-dark', light: 'pierre-light' };
// syntax highlighting runs in web workers, so a large file does not block the page
const workers = getOrCreateWorkerPoolSingleton({
  poolOptions: { workerFactory: () => new Worker('/vendor/pierre-worker.js', { type: 'module' }), poolSize: Math.min(4, navigator.hardwareConcurrency || 2) },
  highlighterOptions: { theme: THEME },
});

export const commitColor = (i) => `hsl(${(i * 137.5) % 360} 62% 50%)`;
export const riskColor = (score) => (score == null ? 'transparent' : `hsl(${Math.round(120 - 1.2 * Math.max(0, Math.min(100, score)))} 75% 45%)`);


// cyrb53: a fast 53-bit string hash
function hash53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

// the worker pool caches the highlighted result by this key, so a second view of the same text is fast
const contents = (name, text) => ({ name, contents: text, cacheKey: `${name}:${text.length}:${hash53(text)}` });

// a CSS selector for line `n` on `side` ("additions" = new file, "deletions" = old file)
export function lineSelector(side, n, kind, style) {
  if (kind === 'file') return `[data-line="${n}"]`;
  if (style === 'split') return `[data-${side}] [data-line="${n}"]`;
  // unified: a deletion has the old number in data-line, a context line has it in data-alt-line
  return side === 'deletions'
    ? `[data-line-type="change-deletion"][data-line="${n}"],[data-line-type="context"][data-alt-line="${n}"]`
    : `[data-line="${n}"]:not([data-line-type="change-deletion"])`;
}

// CSS rules for [{side, start, end, css}] ranges, at most 2000 lines
export function rangeCss(ranges, kind, style) {
  const rules = [];
  let budget = 2000;
  for (const r of ranges) {
    const sels = [];
    for (let l = r.start; l <= r.end && budget > 0; l++, budget--) sels.push(lineSelector(r.side, l, kind, style));
    if (sels.length) rules.push(`${sels.join(',')}{${r.css}}`);
  }
  return rules.join('\n');
}

// item: {kind: 'diff', name, oldName, old, new} or {kind: 'file', name, contents}
// opts: {style, css, notes: [{side, line, key, data}], renderNote(note) -> Element, onLineEnter, onLineLeave, onLineClick, onSelect}
export function mountView(host, item, opts) {
  host.replaceChildren();
  const id = item.name;
  const kind = item.kind;
  const style = opts.style ?? 'split';
  let notes = opts.notes ?? [];
  let version = 0;
  const lineInfo = (line) => ({
    side: kind === 'file' ? 'additions' : line.annotationSide === 'deletions' ? 'deletions' : 'additions',
    line: line.lineNumber, type: line.lineType ?? 'context', element: line.lineElement,
  });
  const viewer = new CodeView({
    theme: THEME,
    stickyHeaders: true,
    diffStyle: style,
    layout: { paddingTop: 6, paddingBottom: 200, gap: 10 },
    lineHoverHighlight: 'both',
    enableLineSelection: true,
    expandUnchanged: !!opts.expand,
    // the split columns follow --pr-split, which the splitter sets on the host
    unsafeCSS: `[data-diff-type="split"][data-overflow="scroll"] { grid-template-columns: minmax(0, var(--pr-split, 50%)) minmax(0, 1fr) !important; }\n${opts.css ?? ''}`,
    onLineEnter: (line) => opts.onLineEnter?.(lineInfo(line)),
    onLineLeave: () => opts.onLineLeave?.(),
    onLineClick: (line) => opts.onLineClick?.(lineInfo(line)),
    onLineSelectionEnd: (range) => {
      if (!range) return;
      const side = kind === 'file' ? 'additions' : (range.endSide ?? range.side) === 'deletions' ? 'deletions' : 'additions';
      opts.onSelect?.({ path: id, side, start: Math.min(range.start, range.end ?? range.start), end: Math.max(range.start, range.end ?? range.start) });
    },
    renderAnnotation: (a) => opts.renderNote?.(notes.find((n) => n.key === a.metadata.key)) ?? document.createElement('div'),
  }, workers);
  const annotations = () => notes.map((n) => ({ side: n.side, lineNumber: n.line, metadata: { key: n.key } }));
  const build = () => kind === 'file'
    ? { id, type: 'file', file: contents(item.name, item.contents), annotations: annotations(), version }
    : { id, type: 'diff', fileDiff: parseDiffFromFile(contents(item.oldName ?? item.name, item.old), contents(item.name, item.new)), annotations: annotations(), version };
  viewer.setup(host);
  viewer.setItems([build()]);
  const splitter = kind === 'diff' && style === 'split' ? addSplitter(host) : null;
  return {
    kind, style,
    setNotes(list) {
      notes = list;
      version++;
      const cur = viewer.getItem(id);
      if (cur) viewer.updateItem({ ...cur, annotations: annotations(), version });
    },
    scrollTo(line, side = 'additions') {
      viewer.scrollTo(kind === 'file' ? { type: 'line', id, lineNumber: line, align: 'center' } : { type: 'line', id, lineNumber: line, side, align: 'center' });
    },
    clearSelection: () => viewer.clearSelectedLines?.(),
    destroy: () => { splitter?.remove(); viewer.cleanUp(); },
  };
}

// a drag handle on the border between the old and the new column of a split diff
function addSplitter(host) {
  const wrap = host.parentElement;
  host.style.setProperty('--pr-split', localStorage.getItem('split') ?? '50%');
  const handle = document.createElement('div');
  handle.className = 'splitter';
  handle.title = 'Drag to resize the columns. Double-click to reset.';
  wrap.append(handle);
  const pre = () => {
    for (const el of host.querySelectorAll('*')) {
      const p = el.shadowRoot?.querySelector('pre[data-diff-type="split"]');
      if (p) return p;
    }
    return null;
  };
  const place = () => {
    const p = pre();
    handle.hidden = !p;
    if (!p) return;
    const r = p.getBoundingClientRect(), w = wrap.getBoundingClientRect();
    const pct = parseFloat(host.style.getPropertyValue('--pr-split')) || 50;
    handle.style.left = `${r.left - w.left + (r.width * pct) / 100 - 3}px`;
  };
  const set = (pct) => {
    host.style.setProperty('--pr-split', `${pct.toFixed(1)}%`);
    place();
  };
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('on');
    const move = (ev) => {
      const p = pre();
      if (!p) return;
      const r = p.getBoundingClientRect();
      set(Math.max(15, Math.min(85, ((ev.clientX - r.left) / r.width) * 100)));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', () => {
      handle.removeEventListener('pointermove', move);
      handle.classList.remove('on');
      localStorage.setItem('split', host.style.getPropertyValue('--pr-split'));
    }, { once: true });
  });
  handle.addEventListener('dblclick', () => { set(50); localStorage.removeItem('split'); });
  new ResizeObserver(place).observe(wrap);
  for (const ms of [100, 400, 1200]) setTimeout(place, ms);
  return handle;
}
