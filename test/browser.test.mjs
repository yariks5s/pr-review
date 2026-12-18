import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeFixture } from './fixture.mjs';
import { startTestServer } from './helpers.mjs';
import { chromePath, openPage } from './browser.mjs';

const bin = chromePath();
// in CI a missing browser is an error, so that the test is not skipped without a notice
if (!bin && process.env.CI) throw new Error('no Chrome found: set CHROME_BIN');

// helpers in the page: all elements also in the shadow roots, and the place of a name in the code
const HELPERS = `
  window.deep = (sel) => { const out = []; const walk = (root) => { out.push(...root.querySelectorAll(sel)); for (const el of root.querySelectorAll('*')) if (el.shadowRoot) walk(el.shadowRoot); }; walk(document); return out; };
  window.middle = (r) => ({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
  window.nameAt = () => {
    for (const line of deep('[data-line]')) {
      const walk = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
      for (let node; (node = walk.nextNode()); ) {
        const m = /[A-Za-z_]\\w+/.exec(node.data);
        if (!m) continue;
        const range = document.createRange();
        range.setStart(node, m.index); range.setEnd(node, m.index + m[0].length);
        const at = middle(range.getBoundingClientRect());
        // the line can be under a header
        let hit = document.elementFromPoint(at.x, at.y);
        for (let inner; hit?.shadowRoot && (inner = hit.shadowRoot.elementFromPoint(at.x, at.y)) && inner !== hit; ) hit = inner;
        if (hit && line.contains(hit)) return { ...at, name: m[0] };
      }
    }
    return null;
  };`;

let fx, t, id, page;
before(async () => {
  if (!bin) return;
  fx = makeFixture();
  t = await startTestServer();
  id = (await t.api('POST', '/api/reviews', { dir: fx.dir, base: 'master', head: 'pr', pipeline: 'quick' })).body.id;
  await t.waitDone(id);
});
after(async () => {
  await t?.close();
  fx?.cleanup();
});
// each test has its own page
beforeEach(async () => { if (bin) page = await openPage(bin, `${t.url}/#/r/${id}/files/a.txt`, HELPERS); });
afterEach(() => page?.close());

const skip = !bin && 'no Chrome found: set CHROME_BIN';

test('in a browser: the diff of a file, the menu of the code and the find', { skip }, async () => {
  const at = await page.until('deep("[data-line]").length && nameAt()');

  // a click on a line opens no panel
  await page.mouse(at);
  assert.equal(await page.js('document.getElementById("side").hidden'), true);

  // the right-click menu, and the references of the name from it
  await page.mouse(await page.js('nameAt()'), 'right');
  const items = await page.until('!document.getElementById("ctx").hidden && [...document.querySelectorAll("#ctx button")].map((b) => b.textContent)');
  assert.ok(items.some((i) => i.startsWith('Go to Definition')), `${items}`);
  assert.ok(items.includes(`Find “${at.name}” in FileCtrl+F`), `${items}`);
  await page.mouse(await page.js('middle([...document.querySelectorAll("#ctx button")].find((b) => b.textContent.startsWith("Find All References")).getBoundingClientRect())'));
  assert.match(await page.until('/result/.test(document.querySelector(".searchpanel .smeta")?.textContent) && document.querySelector(".searchpanel .smeta").textContent'), new RegExp(`References of ${at.name}.*[1-9]\\d* results? in`));

  // Ctrl+F opens the find, and the text gets its matches
  await page.key('f', 2);
  await page.until('document.activeElement === document.querySelector(".findbox input")');
  await page.type(at.name);
  assert.match(await page.until('/ of /.test(document.querySelector(".findbox .fcount").textContent) && document.querySelector(".findbox .fcount").textContent'), /^1 of [1-9]/);

  assert.deepEqual(page.errors, []);
});

test('in a browser: the check of a file in the left panel marks its hunks viewed', { skip }, async () => {
  const viewed = async () => (await t.get(`/api/reviews/${id}`)).viewed.length;
  const hunks = (await t.get(`/api/reviews/${id}`)).files.find((f) => f.path === 'b.txt').hunks.length;
  const box = '[...document.querySelectorAll("#rail a.file")].find((a) => a.textContent.includes("b.txt"))?.querySelector("input[type=checkbox]")';
  // the list of the changed files, and the tree of all files
  for (const mode of ['Changed', 'All files']) {
    await page.mouse(await page.until(`middle([...document.querySelectorAll("#rail a")].find((a) => a.textContent === "${mode}").getBoundingClientRect())`));
    await page.until(`${box} && !${box}.checked`);
    assert.equal(await page.js('/Mark viewed/.test(document.querySelector(".filebar").textContent)'), false);

    await page.mouse(await page.js(`middle(${box}.getBoundingClientRect())`));
    await page.until(`${box}.checked`);
    assert.equal(await viewed(), hunks, mode);
    // the click on the check opens no other file
    assert.equal(await page.js('location.hash'), `#/r/${id}/files/a.txt`);

    await page.mouse(await page.js(`middle(${box}.getBoundingClientRect())`));
    await page.until(`!${box}.checked`);
    assert.equal(await viewed(), 0, mode);
  }
  assert.deepEqual(page.errors, []);
});

test('in a browser: the left panel stays at its place when a file gets its check', { skip }, async () => {
  // a low window, so that the list of the files is longer than the panel
  await page.resize(1400, 170);
  const box = '[...document.querySelectorAll("#rail a.file")].find((a) => a.textContent.includes("new.txt"))?.querySelector("input[type=checkbox]")';
  // the open file is a changed one, then one that the PR does not change
  for (const open of ['a.txt', 'd.txt']) for (const mode of ['Changed', 'All files']) {
    await page.js(`location.hash = "#/r/${id}/files/${open}"`);
    await page.until(`document.querySelector(".filebar")?.textContent.includes("${open === 'd.txt' ? 'not changed in this PR' : 'Whole file'}")`);
    await page.js('document.getElementById("rail").scrollTop = 0');
    await page.mouse(await page.until(`middle([...document.querySelectorAll("#rail a")].find((a) => a.textContent === "${mode}").getBoundingClientRect())`));
    await page.until(`${box} && !${box}.checked`);
    const top = await page.until('(document.getElementById("rail").scrollTop = 1000) && document.getElementById("rail").scrollTop');
    await page.mouse(await page.js(`middle(${box}.getBoundingClientRect())`));
    await page.until(`${box}.checked`);
    assert.equal(await page.js('document.getElementById("rail").scrollTop'), top, `${open}, ${mode}`);
    await page.mouse(await page.js(`middle(${box}.getBoundingClientRect())`));
    await page.until(`!${box}.checked`);
  }
});

test('in a browser: an answer of the AI shows its time and what the agent read', { skip }, async () => {
  const { body: thread } = await t.api('POST', `/api/reviews/${id}/threads`, { ranges: [{ path: 'a.txt', side: 'additions', start: 3, end: 3 }], question: 'Why?' });
  await t.until(async () => (await t.get(`/api/reviews/${id}`)).threads.find((x) => x.id === thread.id).messages.some((m) => m.role === 'assistant' && m.status === 'done'));
  await page.js('location.reload()');
  assert.match(await page.until('[...document.querySelectorAll(".pr-note .msg.assistant")].map((m) => m.textContent).find((x) => / s · /.test(x))'), /\d s · 1 file read$/);
});
