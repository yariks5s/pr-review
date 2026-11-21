#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { startServer } from './src/server.mjs';

const HOME = process.env.PRREVIEW_HOME ?? join(homedir(), '.prreview');
const PORT = Number(process.env.PRREVIEW_PORT ?? 8791);
const URL_BASE = `http://127.0.0.1:${PORT}`;
const USAGE = `usage:
  prreview init <PR URL> [--pipeline <name>] [--no-wait]   analyze a GitHub pull request
  prreview init --repo <dir> --base <ref> --head <ref>     analyze a local branch
  prreview update <PR URL> [--pipeline <name>]             analyze again after a new push
  prreview serve                                           run the server in the foreground
pipelines: quick, full (default), bugs, and the ones in ~/.prreview/config.json
environment: PRREVIEW_HOME (default ~/.prreview), PRREVIEW_PORT (default 8791)`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const up = () => fetch(`${URL_BASE}/api/reviews`).then((r) => r.ok, () => false);

async function ensureServer() {
  if (await up()) return;
  mkdirSync(HOME, { recursive: true });
  const log = openSync(join(HOME, 'server.log'), 'a');
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve'], { detached: true, stdio: ['ignore', log, log] }).unref();
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    if (await up()) return;
  }
  throw new Error(`the server did not start, see ${join(HOME, 'server.log')}`);
}

async function init(argv) {
  const { values, positionals } = parseArgs({
    args: argv, allowPositionals: true,
    options: { repo: { type: 'string' }, base: { type: 'string' }, head: { type: 'string' }, pipeline: { type: 'string', default: 'full' }, 'no-wait': { type: 'boolean' } },
  });
  const source = values.repo ? { dir: resolve(values.repo), base: values.base, head: values.head } : { url: positionals[0] };
  const body = { ...source, pipeline: values.pipeline };
  await ensureServer();
  const res = await fetch(`${URL_BASE}/api/reviews`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { id, error } = await res.json();
  if (!res.ok) throw new Error(error);
  console.log(`review: ${URL_BASE}/#/r/${id}`);
  if (values['no-wait']) return;
  for (let last = '', started = false; ; await sleep(500)) {
    const { review } = await (await fetch(`${URL_BASE}/api/reviews/${id}`)).json();
    const line = review.progress ?? review.status;
    if (line !== last) console.log(`  ${(last = line)}`);
    started ||= ['queued', 'running'].includes(review.status);
    if (!started) continue;
    if (review.status === 'failed' || review.status === 'cancelled') throw new Error(review.error ?? review.status);
    if (review.status === 'done') return review.error && console.log(`  ${review.error}`);
  }
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'serve') {
    await startServer({ home: HOME, port: PORT });
    console.log(`prreview: ${URL_BASE}`);
  } else if (command === 'init' || command === 'update') {
    await init(rest);
  } else {
    console.log(USAGE);
    process.exitCode = command ? 2 : 0;
  }
} catch (err) {
  console.error(`prreview: ${err.message}`);
  process.exitCode = 1;
}
