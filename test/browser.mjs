// a headless Chrome for the UI test, driven over the DevTools protocol
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
// CHROME_BIN, or the first known name that runs
export const chromePath = () => [process.env.CHROME_BIN, ...NAMES].find((bin) => bin && spawnSync(bin, ['--version']).status === 0);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// a page at `url` that has run `script` first: js(expr), until(expr), mouse, key, type, resize, errors, close
export async function openPage(bin, url, script = '') {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-chrome-'));
  const chrome = spawn(bin, ['--headless', '--no-sandbox', '--disable-gpu', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--window-size=1400,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const exited = new Promise((r) => chrome.on('exit', r));
  // Chrome prints the address of its DevTools on stderr
  const address = await new Promise((resolve, reject) => {
    let err = '';
    chrome.stderr.setEncoding('utf8').on('data', (d) => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) resolve(m[1]); });
    exited.then((code) => reject(new Error(`chrome exited with code ${code}: ${err.slice(-500)}`)));
  });
  const sock = new WebSocket(address);
  await new Promise((resolve, reject) => { sock.onopen = resolve; sock.onerror = () => reject(new Error('no connection to chrome')); });
  const waiting = new Map();
  const errors = [];
  let seq = 0, session;
  sock.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w.reject(new Error(`${w.method}: ${m.error.message}`)) : w.resolve(m.result); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { waiting.set(++seq, { resolve, reject, method }); sock.send(JSON.stringify({ id: seq, method, params, sessionId: session })); });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  session = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Runtime.enable');
  await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: script });
  await send('Page.navigate', { url });
  const js = async (expression) => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
    return res.result.value;
  };
  return {
    js, errors,
    // the value of the expression when it is true; a page that still loads can throw
    async until(expression, seconds = 30) {
      for (let i = 0; i < seconds * 10; i++) {
        const v = await js(expression).catch(() => null);
        if (v) return v;
        await sleep(100);
      }
      throw new Error(`timed out: ${expression}`);
    },
    async mouse({ x, y }, button = 'left') {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons: button === 'right' ? 2 : 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: 1 });
    },
    async key(key, modifiers = 0) {
      const event = { key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), modifiers };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
    },
    type: (text) => send('Input.insertText', { text }),
    resize: (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }),
    async close() {
      sock.close();
      chrome.kill();
      await exited;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
