import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../src/server.mjs';

const STUBS = join(dirname(fileURLToPath(import.meta.url)), 'stubs');

// a server with a private home whose config points at the stubs
export async function startTestServer(config = {}) {
  const home = mkdtempSync(join(tmpdir(), 'prreview-home-'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({
    claude: { bin: join(STUBS, 'claude.mjs') },
    codex: { bin: join(STUBS, 'codex.mjs'), timeout_min: 0.05 },
    gh: { bin: join(STUBS, 'gh.mjs') },
    checklists: { '*': ['Item one'] },
    ...config,
  }));
  const log = join(home, 'calls.jsonl');
  process.env.STUB_LOG = log;
  const server = await startServer({ home, port: 0 });
  const url = `http://127.0.0.1:${server.port}`;
  const api = async (method, path, body) => {
    const res = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const get = async (path) => (await api('GET', path)).body;
  const until = async (fn) => {
    for (let i = 0; i < 400; i++) {
      const v = await fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timed out');
  };
  const waitDone = (id) => until(async () => {
    const { review } = await get(`/api/reviews/${id}`);
    return ['done', 'failed', 'cancelled'].includes(review.status) && review;
  });
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return {
    home, url, api, get, until, waitDone, calls, server,
    close: async () => {
      await server.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}
