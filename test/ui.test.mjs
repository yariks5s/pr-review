import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTestServer } from './helpers.mjs';

const UI = join(dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const files = readdirSync(UI);

let t;
before(async () => { t = await startTestServer(); });
after(() => t.close());

test('the server serves the page, each file of the UI, and each module that the UI loads', async () => {
  // the paths in the imports, the workers and the tags of the page
  const loaded = files.flatMap((f) => [...readFileSync(join(UI, f), 'utf8').matchAll(/(?:from |import\(|new Worker\(|src=|href=)['"]\.?(\/[^'"]+)['"]/g)].map((m) => m[1]));
  assert.ok(loaded.includes('/find.mjs') && loaded.includes('/vendor/pierre-worker.js') && loaded.includes('/style.css'), `${loaded}`);
  for (const path of new Set(['/', ...files.filter((f) => f !== 'index.html').map((f) => `/${f}`), ...loaded])) {
    assert.equal((await fetch(t.url + path)).status, 200, path);
  }
});

test('each module of the UI parses', () => {
  for (const f of files.filter((f) => f.endsWith('.mjs'))) execFileSync(process.execPath, ['--check', join(UI, f)], { stdio: 'pipe' });
});
