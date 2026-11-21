import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { openDb } from './db.mjs';
import { analyze } from './analyze.mjs';
import { gitIn } from './git.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// the bundle imports its node polyfills by absolute path, see vendor/README.md
const VENDOR = new Map([
  ['/vendor/pierre-diffs.mjs', 'pierre-diffs-1.2.12.mjs.gz'],
  ['/node/process.mjs', 'node_process.mjs'],
  ['/node/buffer.mjs', 'node_buffer.mjs'],
  ['/node/events.mjs', 'node_events.mjs'],
  ['/node/tty.mjs', 'node_tty.mjs'],
  ['/node/async_hooks.mjs', 'node_async_hooks.mjs'],
]);
const PR_URL = /^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/;
const SUMMARY = 'id, key, status, progress, error, title, base, head, updated_at';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// request body -> the key and the source of a review
function parseSource(body) {
  const m = PR_URL.exec(body.url ?? '');
  if (m) return { key: `${m[1]}/${m[2]}#${m[3]}`, source: { owner: m[1], repo: m[2], number: +m[3] } };
  if (typeof body.dir === 'string' && typeof body.base === 'string' && typeof body.head === 'string') {
    const dir = resolve(body.dir);
    return { key: `local:${dir}:${body.base}..${body.head}`, source: { dir, base: body.base, head: body.head } };
  }
  throw new HttpError(400, 'expected {url: <GitHub PR URL>} or {dir, base, head}');
}

export async function startServer({ home, port }) {
  mkdirSync(home, { recursive: true });
  const db = openDb(join(home, 'db.sqlite'));
  const summary = (id) => db.prepare(`SELECT ${SUMMARY} FROM review WHERE id = ?`).get(id);

  const clients = new Set();
  const notify = (id) => {
    for (const res of clients) res.write(`data: ${JSON.stringify(summary(id))}\n\n`);
  };
  // one analysis at a time
  let queue = Promise.resolve();
  const enqueue = (id) => {
    db.prepare("UPDATE review SET status = 'queued', progress = NULL, error = NULL, updated_at = datetime('now') WHERE id = ?").run(id);
    notify(id);
    queue = queue.then(() => analyze(db, home, id, notify));
  };
  // resume what a previous server process did not finish
  for (const { id } of db.prepare("SELECT id FROM review WHERE status IN ('queued', 'running')").all()) enqueue(id);

  const routes = {
    'GET /api/reviews': () => db.prepare(`SELECT ${SUMMARY} FROM review ORDER BY updated_at DESC, id DESC`).all(),
    'POST /api/reviews': (_, body) => {
      const { key, source } = parseSource(body);
      db.prepare("INSERT INTO review (key, source, status, updated_at) VALUES (?, ?, 'queued', datetime('now')) ON CONFLICT (key) DO NOTHING").run(key, JSON.stringify(source));
      const { id, status } = db.prepare('SELECT id, status FROM review WHERE key = ?').get(key);
      if (status !== 'running') enqueue(id);
      return { id };
    },
    'GET /api/reviews/:id': ({ id }) => {
      const review = db.prepare(`SELECT ${SUMMARY}, source, commits FROM review WHERE id = ?`).get(id);
      if (!review) throw new HttpError(404, 'no such review');
      const { commits, source, ...rest } = review;
      const files = db.prepare('SELECT path, old_path AS oldPath, status, additions, deletions, is_binary AS isBinary FROM file WHERE review_id = ? ORDER BY path').all(id);
      return { review: { ...rest, source: JSON.parse(source) }, commits: JSON.parse(commits ?? '[]'), files };
    },
    'GET /api/reviews/:id/file': async ({ id }, _, query) => {
      const file = db.prepare('SELECT f.*, r.repo_dir, r.base, r.head FROM file f JOIN review r ON r.id = f.review_id WHERE review_id = ? AND path = ?').get(id, query.get('path'));
      if (!file) throw new HttpError(404, 'no such file');
      const git = gitIn(file.repo_dir);
      const show = (rev, path) => git('show', `${rev}:${path}`);
      return {
        path: file.path, oldPath: file.old_path, status: file.status,
        old: file.status === 'A' || file.is_binary ? '' : await show(file.base, file.old_path ?? file.path),
        new: file.status === 'D' || file.is_binary ? '' : await show(file.head, file.path),
        provenance: JSON.parse(file.provenance),
      };
    },
  };

  const match = (method, pathname) => {
    for (const [route, handler] of Object.entries(routes)) {
      const [m, pattern] = route.split(' ');
      const found = new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>\\d+)')}$`).exec(pathname);
      if (m === method && found) return { handler, params: found.groups ?? {} };
    }
    return null;
  };

  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, origin);
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    try {
      // only pages that this server served can use it
      const hosts = [`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`];
      if (!hosts.includes(req.headers.host) || (req.headers.origin && !hosts.some((h) => req.headers.origin === `http://${h}`))) {
        throw new HttpError(403, 'forbidden');
      }
      if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(readFileSync(join(ROOT, 'ui', 'index.html')));
      }
      if (req.method === 'GET' && VENDOR.has(url.pathname)) {
        const buf = readFileSync(join(ROOT, 'vendor', VENDOR.get(url.pathname)));
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=86400' });
        return res.end(VENDOR.get(url.pathname).endsWith('.gz') ? gunzipSync(buf) : buf);
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(': connected\n\n');
        clients.add(res);
        return req.on('close', () => clients.delete(res));
      }
      const found = match(req.method, url.pathname);
      if (!found) throw new HttpError(404, 'not found');
      let body = {};
      if (req.method === 'POST') {
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'expected application/json');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      }
      json(200, await found.handler(found.params, body, url.searchParams));
    } catch (err) {
      json(err.status ?? 500, { error: err.message });
    }
  });

  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  return {
    port: server.address().port,
    close: async () => {
      for (const res of clients) res.end();
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
      await queue;
      db.close();
    },
  };
}
