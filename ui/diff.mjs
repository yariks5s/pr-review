// one CodeView with one item: a diff or a whole file
import { CodeView, parseDiffFromFile, processFile } from '/vendor/pierre-diffs.mjs';
import { getOrCreateWorkerPoolSingleton } from '/vendor/pierre-diffs-worker.mjs';

const THEME = { dark: 'pierre-dark', light: 'pierre-light' };
// syntax highlighting runs in web workers, so a large file does not block the page
const workers = getOrCreateWorkerPoolSingleton({
  poolOptions: { workerFactory: () => new Worker('/vendor/pierre-worker.js', { type: 'module' }), poolSize: Math.min(4, navigator.hardwareConcurrency || 2) },
  highlighterOptions: { theme: THEME, preferredHighlighter: 'shiki-wasm' },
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

// a patch has no unchanged lines to expand, so it shows only its hunks
const diffOf = (item) => (item.patch != null
  ? processFile(item.patch, { cacheKey: `${item.name}:patch:${item.patch.length}:${hash53(item.patch)}`, isGitDiff: true })
  : parseDiffFromFile(contents(item.oldName ?? item.name, item.old), contents(item.name, item.new)));

// highlights diff items in the idle time, so that a later view of them is fast
// the pool runs its tasks in order, so the callers give only the next few items
export function prefetch(items) {
  for (const item of items) requestIdleCallback(() => workers.primeDiffHighlightCache(diffOf(item)), { timeout: 2000 });
}

// the CSS selectors for line `n` on `side` ("additions" = new file, "deletions" = old file)
export function lineSelectors(side, n, kind, style) {
  if (kind === 'file') return [`[data-line="${n}"]`];
  if (style === 'split') return [`[data-${side}] [data-line="${n}"]`];
  // unified: a deletion has the old number in data-line, a context line has it in data-alt-line
  return side === 'deletions'
    ? [`[data-line-type="change-deletion"][data-line="${n}"]`, `[data-line-type="context"][data-alt-line="${n}"]`]
    : [`[data-line="${n}"]:not([data-line-type="change-deletion"])`];
}

// inside the shadow root of one file of a view with several files
const fileScope = (file) => `:host([data-pr-file="${String(file).replace(/["\\]/g, '\\$&')}"]) `;

// CSS rules for [{side, start, end, css, file?}] ranges, at most 2000 lines; `file` limits a range to one file of the view
export function rangeCss(ranges, kind, style) {
  const rules = [];
  let budget = 2000;
  for (const r of ranges) {
    const sels = [];
    for (let l = r.start; l <= r.end && budget > 0; l++, budget--) sels.push(...lineSelectors(r.side, l, kind, style).map((x) => (r.file ? fileScope(r.file) + x : x)));
    if (sels.length) rules.push(`${sels.join(',')}{${r.css}}`);
  }
  return rules.join('\n');
}

// one CodeView with one or more items of one kind: diffs, or whole files
// item: {kind: 'diff', name, oldName, old, new}, {kind: 'diff', name, patch} for some hunks only, or {kind: 'file', name, contents}
// opts: {style, css, expand, notes: [{file?, side, line, key, ...}], renderNote(note), onLineEnter, onLineLeave, onLineClick, onSelect}
// a note without `file` belongs to the first item
export function mountView(host, itemOrItems, opts) {
  host.replaceChildren();
  const items = [itemOrItems].flat();
  const first = items[0].name;
  const kind = items[0].kind;
  const style = opts.style ?? 'split';
  // several files show as cards with a tinted header, so the end of one file and the start of the next are clear
  const multi = items.length > 1;
  host.classList.toggle('multi', multi);
  let notes = opts.notes ?? [];
  let version = 0;
  // the shadow roots of the rendered files, for the find highlights; `rendered` runs after each render
  const roots = new Set();
  let rendered = null;
  const fileOf = (entry) => entry?.item?.id ?? first;
  const lineInfo = (line, entry) => ({
    file: fileOf(entry),
    side: kind === 'file' ? 'additions' : line.annotationSide === 'deletions' ? 'deletions' : 'additions',
    line: line.lineNumber, type: line.lineType ?? 'context', element: line.lineElement,
  });
  const viewer = new CodeView({
    theme: THEME,
    stickyHeaders: true,
    diffStyle: style,
    layout: { paddingTop: multi ? 12 : 6, paddingBottom: 200, gap: multi ? 22 : 10 },
    lineHoverHighlight: 'both',
    enableLineSelection: true,
    expandUnchanged: !!opts.expand,
    // the split columns follow --pr-split, which the splitter sets on the host
    unsafeCSS: `[data-diff-type="split"][data-overflow="scroll"] { grid-template-columns: minmax(0, var(--pr-split, 50%)) minmax(0, 1fr) !important; }
::highlight(pr-find) { background-color: rgba(255, 190, 0, .4); }
::highlight(pr-find-current) { background-color: rgba(255, 120, 0, .85); color: #000; }
${multi ? '[data-diffs-header] { background-color: var(--diffs-bg-separator) !important; box-shadow: inset 0 -1px 0 var(--diffs-bg-context-gutter); font-weight: 600; }' : ''}
${opts.css ?? ''}`,
    // the renderer can reuse a container for another file, so the file attribute is set on each render
    onPostRender: (container, _, phase, entry) => {
      if (!container?.setAttribute) return;
      if (phase === 'unmount') roots.delete(container.shadowRoot);
      else {
        container.setAttribute('data-pr-file', fileOf(entry));
        if (container.shadowRoot) roots.add(container.shadowRoot);
      }
      rendered?.();
    },
    onLineEnter: (line, entry) => opts.onLineEnter?.(lineInfo(line, entry)),
    onLineLeave: () => opts.onLineLeave?.(),
    onLineClick: (line, entry) => opts.onLineClick?.(lineInfo(line, entry)),
    onLineSelectionEnd: (range, entry) => {
      if (!range) return;
      const side = kind === 'file' ? 'additions' : (range.endSide ?? range.side) === 'deletions' ? 'deletions' : 'additions';
      opts.onSelect?.({ path: fileOf(entry), side, start: Math.min(range.start, range.end ?? range.start), end: Math.max(range.start, range.end ?? range.start) });
    },
    renderAnnotation: (a) => opts.renderNote?.(notes.find((n) => n.key === a.metadata.key)) ?? document.createElement('div'),
  }, workers);
  const annotations = (id) => notes.filter((n) => (n.file ?? first) === id).map((n) => ({ side: n.side, lineNumber: n.line, metadata: { key: n.key } }));
  const build = (item) => item.kind === 'file'
    ? { id: item.name, type: 'file', file: contents(item.name, item.contents), annotations: annotations(item.name), version }
    : { id: item.name, type: 'diff', fileDiff: diffOf(item), annotations: annotations(item.name), version };
  viewer.setup(host);
  const built = items.map(build);
  viewer.setItems(built);
  const splitter = kind === 'diff' && style === 'split' ? addSplitter(host) : null;
  return {
    kind, style, host,
    lines: () => items.flatMap((item, i) => linesOf(item, built[i], !!opts.expand)),
    roots: () => [...roots].filter((r) => r.host.isConnected),
    onRender: (fn) => { rendered = fn; },
    setNotes(list) {
      notes = list;
      version++;
      for (const item of items) {
        const cur = viewer.getItem(item.name);
        if (cur) viewer.updateItem({ ...cur, annotations: annotations(item.name), version });
      }
    },
    scrollTo(line, side = 'additions', file = first) {
      viewer.scrollTo(kind === 'file' ? { type: 'line', id: file, lineNumber: line, align: 'center' } : { type: 'line', id: file, lineNumber: line, side, align: 'center' });
    },
    clearSelection: () => viewer.clearSelectedLines?.(),
    destroy: () => { splitter?.remove(); viewer.cleanUp(); },
  };
}

// the lines of an item for the find: [{file, side, line, text, visible}]; a collapsed line of a diff is not visible
const strip = (t) => (t ?? '').replace(/\r?\n$/, '');
function linesOf(item, b, expand) {
  const file = item.name;
  if (b.type === 'file') return item.contents.split('\n').map((text, i) => ({ file, side: 'additions', line: i + 1, text, visible: true }));
  const d = b.fileDiff, out = [], shown = new Set();
  for (const hk of d.hunks) {
    const add = (idx) => hk.additionStart + idx - hk.additionLineIndex, del = (idx) => hk.deletionStart + idx - hk.deletionLineIndex;
    for (const c of hk.hunkContent) {
      if (c.type === 'context') for (let k = 0; k < c.lines; k++) { const idx = c.additionLineIndex + k; shown.add(add(idx)); out.push({ file, side: 'additions', line: add(idx), text: strip(d.additionLines[idx]), visible: true }); }
      else {
        for (let k = 0; k < c.deletions; k++) { const idx = c.deletionLineIndex + k; out.push({ file, side: 'deletions', line: del(idx), text: strip(d.deletionLines[idx]), visible: true }); }
        for (let k = 0; k < c.additions; k++) { const idx = c.additionLineIndex + k; shown.add(add(idx)); out.push({ file, side: 'additions', line: add(idx), text: strip(d.additionLines[idx]), visible: true }); }
      }
    }
  }
  // the unchanged lines between the hunks of a whole file
  if (!d.isPartial) d.additionLines.forEach((t, idx) => { if (!shown.has(idx + 1)) out.push({ file, side: 'additions', line: idx + 1, text: strip(t), visible: expand }); });
  // the hunks come in the order of the view; the hidden lines only count
  return out;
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
