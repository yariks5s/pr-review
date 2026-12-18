import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { json, now, openDb } from './db.mjs';
import { APP, loadConfig, loadPipelines } from './config.mjs';
import { Cancelled, gitIn, run } from './git.mjs';
import { searchSymbol, searchText, warm } from './search.mjs';
import { latestOutputs, loadReview, outputHeads, Pipelines } from './pipeline.mjs';
import { QUICK, Questions } from './qa.mjs';
import { buildReport, reportHtml, reportJson, reportMarkdown, reportName } from './report.mjs';
import { exportDrafts } from './github.mjs';
import { answeredThreads, lastReviewedHead, rangeDiff, sinceReview } from './rounds.mjs';
import { ensureCommit, removeWorktree, upstreamHead } from './repo.mjs';
import { STAGES } from './stages.mjs';
import { fuzzyFind, matchPaths, parseSource } from './source.mjs';
import { blameCommits } from './blame.mjs';

// the bundle imports its node polyfills by absolute path, see vendor/README.md
const VENDOR = new Map([
  ['/vendor/pierre-diffs.mjs', 'pierre-diffs-1.2.12.mjs.gz'],
  // syntax highlighting in web workers: the pool manager, the worker, and the wasm regex engine the worker imports
  ['/vendor/pierre-diffs-worker.mjs', 'pierre-diffs-worker-1.2.12.mjs.gz'],
  ['/vendor/pierre-worker.js', 'pierre-worker-portable-1.2.12.js.gz'],
  ['/vendor/wasm-B9ZqxnKj.js', 'pierre-worker-wasm-B9ZqxnKj.js.gz'],
  ['/node/process.mjs', 'node_process.mjs'],
  ['/node/buffer.mjs', 'node_buffer.mjs'],
  ['/node/events.mjs', 'node_events.mjs'],
  ['/node/tty.mjs', 'node_tty.mjs'],
  ['/node/async_hooks.mjs', 'node_async_hooks.mjs'],
]);
const UI = new Set(['app.mjs', 'views.mjs', 'diff.mjs', 'steps.mjs', 'find.mjs', 'style.css']);
const SUMMARY = 'id, key, status, progress, error, title, base, head, updated_at';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const need = (value, message = 'not found') => {
  if (value == null) throw new HttpError(404, message);
  return value;
};

const hunkView = ({ lines, ...h }) => h;

// a handler result that is sent as is, not as JSON
const RAW = Symbol('raw');
const raw = (body, type, filename) => ({ [RAW]: true, body, type, filename });

export async function startServer({ home, port }) {
  mkdirSync(home, { recursive: true });
  const db = openDb(join(home, 'db.sqlite'));
  const clients = new Set();
  const notify = (event) => {
    if (event.type === 'review') Object.assign(event, db.prepare(`SELECT ${SUMMARY} FROM review WHERE id = ?`).get(event.id));
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(data);
  };
  const pipelines = new Pipelines({ db, home, notify });
  const questions = new Questions({ db, home, notify, pipelines });
  const roundsCache = new Map();
  // the changed files, and the files that the analysis relates to them: users of the changed code, related code, bug steps
  const nearFiles = (id) => {
    const { files } = reviewOr404(id);
    const out = latestOutputs(db, id);
    const changed = new Set(files.map((f) => f.path));
    const related = new Set([
      ...(out.blast?.symbols ?? []).flatMap((s) => [...s.users, ...s.second.flatMap((x) => x.users)].map((u) => u.file)),
      ...(out.codex?.related_code ?? []).map((x) => x.file),
      ...(out.codex?.findings ?? []).flatMap((f) => f.walkthrough.map((s) => s.file)),
    ].filter((p) => !changed.has(p)));
    return { changed, related };
  };
  const searches = new Map(); // review id -> the AbortController of its running search
  const searching = async (id, fn) => {
    const { review } = reviewOr404(id);
    if (!review.head) throw new HttpError(409, 'the analysis has no head yet');
    searches.get(id)?.abort();
    const ac = new AbortController();
    searches.set(id, ac);
    try {
      return await fn(review, nearFiles(id), ac.signal);
    } catch (err) {
      if (err instanceof Cancelled) return { cancelled: true };
      throw err;
    } finally {
      if (searches.get(id) === ac) searches.delete(id);
    }
  };
  const trees = new Map(); // head -> the paths of its tree
  // ponytail: no eviction, one list per analyzed head, a few MB each
  const treeOf = (review) => {
    if (!trees.has(review.head)) trees.set(review.head, gitIn(review.repo_dir)('ls-tree', '-r', '--name-only', '-z', review.head).then((out) => out.split('\0').filter(Boolean)));
    return trees.get(review.head);
  };

  // resume what a previous server process did not finish
  for (const r of db.prepare("SELECT id FROM review WHERE status IN ('queued', 'running')").all()) {
    const last = db.prepare('SELECT pipeline FROM pipeline_run WHERE review_id = ? ORDER BY id DESC LIMIT 1').get(r.id);
    db.prepare("UPDATE pipeline_run SET status = 'cancelled' WHERE review_id = ? AND status = 'running'").run(r.id);
    db.prepare("UPDATE stage_run SET status = 'cancelled' WHERE review_id = ? AND status IN ('pending', 'running')").run(r.id);
    const [pipeline, only] = (last?.pipeline ?? 'full').split(':');
    pipelines.enqueue(r.id, { pipeline, only: only ?? null });
  }

  const reviewOr404 = (id) => need(loadReview(db, id), 'no such review');

  const routes = {
    'GET /api/config': () => {
      const config = loadConfig(home);
      return { pipelines: Object.keys(loadPipelines(config)), stages: Object.entries(STAGES).map(([name, s]) => ({ name, n: s.n, agent: s.agent })), quick: Object.values(QUICK) };
    },
    'GET /api/reviews': () => db.prepare(`SELECT ${SUMMARY} FROM review ORDER BY updated_at DESC, id DESC`).all(),

    // init and update: create the review if it is new, then run the pipeline
    'POST /api/reviews': (_, body) => {
      const config = loadConfig(home);
      const refs = Object.keys(config.references);
      const { key, source } = parseSource(body, config.default_repo ?? (refs.length === 1 ? refs[0] : null));
      db.prepare("INSERT INTO review (key, source, status, updated_at) VALUES (?, ?, 'new', ?) ON CONFLICT (key) DO NOTHING").run(key, JSON.stringify(source), now());
      const { id, status } = db.prepare('SELECT id, status FROM review WHERE key = ?').get(key);
      if (!['running', 'queued'].includes(status)) pipelines.enqueue(id, { pipeline: body.pipeline ?? 'full' });
      return { id };
    },
    'GET /api/reviews/:id': ({ id }) => {
      const { review, files } = reviewOr404(id);
      if (review.head) warm(review);
      const run = db.prepare('SELECT * FROM pipeline_run WHERE review_id = ? ORDER BY id DESC LIMIT 1').get(id);
      return {
        review: { id: review.id, key: review.key, status: review.status, progress: review.progress, error: review.error, title: review.title, base: review.base, head: review.head, source: review.source, updated_at: review.updated_at },
        github: review.github && { pr: review.github.pr, viewer: review.github.viewer, issues: review.github.issues, threads: review.github.threads, reviews: review.github.reviews, forcePushes: review.github.forcePushes },
        extra: review.extra,
        commits: review.commits,
        files: files.map((f) => ({ ...f, hunks: f.hunks.map(hunkView) })),
        viewed: db.prepare('SELECT hash FROM viewed WHERE review_key = ?').all(review.key).map((r) => r.hash),
        drafts: db.prepare('SELECT * FROM draft WHERE review_id = ? ORDER BY id').all(id),
        threads: db.prepare('SELECT id FROM thread WHERE review_id = ? ORDER BY id').all(id).map((t) => questions.thread(t.id)),
        heads: outputHeads(db, id),
        run: run && { ...run, stages: db.prepare('SELECT id, stage, status, backend, model, calls, tokens_in, tokens_out, cost_usd, started_at, finished_at, error FROM stage_run WHERE run_id = ? ORDER BY id').all(run.id) },
      };
    },
    'DELETE /api/reviews/:id': async ({ id }) => {
      pipelines.cancel(id);
      const w = db.prepare('SELECT * FROM worktree WHERE review_id = ?').get(id);
      if (w) await removeWorktree(db, w);
      db.prepare('DELETE FROM review WHERE id = ?').run(id);
      return {};
    },
    'GET /api/reviews/:id/results': ({ id }) => {
      const { provenance, collect, ...rest } = latestOutputs(db, id);
      return rest;
    },
    'GET /api/reviews/:id/file': async ({ id }, _, query) => {
      const { review, files } = reviewOr404(id);
      const f = need(files.find((x) => x.path === query.get('path')), 'no such file');
      const git = gitIn(review.repo_dir);
      const show = (rev, path) => git('show', `${rev}:${path}`);
      return {
        path: f.path, oldPath: f.oldPath, status: f.status, binary: f.binary,
        old: f.status === 'A' || f.binary ? '' : await show(review.base, f.oldPath ?? f.path),
        new: f.status === 'D' || f.binary ? '' : await show(review.head, f.path),
        provenance: latestOutputs(db, id).provenance?.[f.path] ?? { additions: [], deletions: [] },
        lines: Object.fromEntries(f.hunks.map((hk) => [hk.id, hk.lines])),
      };
    },
    // any file of the repository at the head or the base, for the full-file viewer
    'GET /api/reviews/:id/source': async ({ id }, _, query) => {
      const { review } = reviewOr404(id);
      const rev = query.get('rev') === 'base' ? review.base : review.head;
      const path = query.get('path') ?? '';
      if (!path || path.includes('..')) throw new HttpError(400, 'bad path');
      const content = await gitIn(review.repo_dir)('show', `${rev}:${path}`).catch(() => null);
      return { path, rev, content: need(content, `no such file at ${rev.slice(0, 10)}: ${path}`) };
    },

    // who wrote the old lines that the PR replaces, and in which PR
    'GET /api/reviews/:id/origin': async ({ id }, _, query) => {
      const { review, files } = reviewOr404(id);
      const f = need(files.find((x) => x.path === query.get('path')), 'no such file');
      const [start, end] = [+query.get('start'), +query.get('end')];
      if (!(start >= 1 && end >= start)) throw new HttpError(400, 'bad line range');
      const list = await blameCommits(gitIn(review.repo_dir), review.base, f.oldPath ?? f.path, start, end);
      if (review.source.number) {
        const { owner, repo } = review.source;
        const gh = loadConfig(home).gh.bin;
        for (const c of list.slice(0, 5)) {
          if (c.boundary) continue;
          const prs = JSON.parse((await run(gh, ['api', `repos/${owner}/${repo}/commits/${c.sha}/pulls`])).stdout);
          const pr = prs.find((p) => p.merged_at) ?? prs[0];
          // the first paragraph that is not a template line
          const intro = (pr?.body ?? '').replace(/\r/g, '').split(/\n\s*\n/).map((p) => p.trim()).find((p) => p && !/^(I hereby agree|<!--|#+ |Changelog category)/.test(p)) ?? '';
          if (pr) c.pr = { number: pr.number, title: pr.title, url: pr.html_url, intro: intro.slice(0, 600) };
        }
      }
      return list;
    },

    // a short path from an AI answer -> the files at the head that it can mean
    'GET /api/reviews/:id/resolve': async ({ id }, _, query) => {
      const { review } = reviewOr404(id);
      return { paths: matchPaths(await treeOf(review), query.get('path') ?? '').slice(0, 30) };
    },
    // quick open: the files at the head that match a query; the changed files, then the related ones, come first
    'GET /api/reviews/:id/find': async ({ id }, _, query) => {
      const { review } = reviewOr404(id);
      const { changed, related } = nearFiles(id);
      const q = query.get('q') ?? '';
      const paths = q.trim() ? fuzzyFind(await treeOf(review), q, 50, (p) => (changed.has(p) ? 2 : related.has(p) ? 1 : 0)) : [...changed];
      return { paths: paths.slice(0, 50).map((path) => ({ path, changed: changed.has(path), related: related.has(path) })) };
    },
    // search in files, and the definitions, implementations and references of a name; a new search of a review stops the one before
    'GET /api/reviews/:id/search': ({ id }, _, query) => searching(id, (review, near, signal) => searchText(review, query, near.changed, near.related, signal)),
    'GET /api/reviews/:id/symbol': ({ id }, _, query) => searching(id, (review, near, signal) => searchSymbol(review, query, near.changed, near.related, signal)),
    // the explorer: the entries of one directory at the head
    'GET /api/reviews/:id/ls': async ({ id }, _, query) => {
      const { review, files } = reviewOr404(id);
      const dir = (query.get('dir') ?? '').replace(/^\/+|\/+$/g, '');
      if (dir.split('/').includes('..')) throw new HttpError(400, 'bad directory');
      const out = await gitIn(review.repo_dir)('ls-tree', '-z', review.head, ...(dir ? ['--', `${dir}/`] : []));
      const changed = files.map((f) => f.path);
      const entries = out.split('\0').filter(Boolean).map((line) => {
        const [meta, path] = line.split('\t');
        const type = meta.split(' ')[1];
        return {
          name: path.slice(dir ? dir.length + 1 : 0), path,
          type: type === 'tree' ? 'dir' : type === 'commit' ? 'submodule' : 'file',
          changed: type === 'tree' ? changed.some((c) => c.startsWith(`${path}/`)) : changed.includes(path),
        };
      });
      const order = { dir: 0, submodule: 1, file: 2 };
      return { dir, entries: entries.sort((a, b) => order[a.type] - order[b.type] || a.name.localeCompare(b.name)) };
    },

    // the shared forms of the analysis; ?download=1 asks the browser to save the file
    'GET /api/reviews/:id/report.html': async ({ id }, _, query) => {
      reviewOr404(id);
      const rep = await buildReport(db, id, questions);
      return raw(await reportHtml(rep, { threads: query.get('threads') !== '0', diff: query.get('diff') !== '0' }), 'text/html', query.get('download') && reportName(rep.review, 'html'));
    },
    'GET /api/reviews/:id/report.md': async ({ id }, _, query) => {
      reviewOr404(id);
      const rep = await buildReport(db, id, questions);
      return raw(reportMarkdown(rep), 'text/markdown', query.get('download') && reportName(rep.review, 'md'));
    },
    'GET /api/reviews/:id/report.json': async ({ id }, _, query) => {
      reviewOr404(id);
      const rep = await buildReport(db, id, questions);
      return raw(JSON.stringify(reportJson(rep), null, 1), 'application/json', query.get('download') && reportName(rep.review, 'json'));
    },

    'POST /api/reviews/:id/run': ({ id }, body) => {
      reviewOr404(id);
      pipelines.enqueue(id, { pipeline: body.pipeline ?? 'full', force: !!body.force });
      return {};
    },
    'POST /api/reviews/:id/stages/:stage': ({ id, stage }, body) => {
      reviewOr404(id);
      if (!STAGES[stage]) throw new HttpError(404, 'no such stage');
      pipelines.enqueue(id, { pipeline: body.pipeline ?? 'full', only: stage, force: body.force !== false });
      return {};
    },
    'POST /api/reviews/:id/cancel': ({ id }) => {
      pipelines.cancel(id);
      return {};
    },
    'GET /api/stage-runs/:id': ({ id }) => {
      const r = need(db.prepare('SELECT * FROM stage_run WHERE id = ?').get(id));
      const events = r.events_path && existsSync(r.events_path) ? readFileSync(r.events_path, 'utf8').split('\n').filter(Boolean).slice(-400) : [];
      return { ...r, output: json(r.output), trace: json(r.trace), events };
    },

    'POST /api/reviews/:id/viewed': ({ id }, body) => {
      const { review } = reviewOr404(id);
      if (body.viewed) db.prepare('INSERT OR IGNORE INTO viewed VALUES (?, ?)').run(review.key, String(body.hash));
      else db.prepare('DELETE FROM viewed WHERE review_key = ? AND hash = ?').run(review.key, String(body.hash));
      return {};
    },

    'GET /api/reviews/:id/rounds': async ({ id }, _, query) => {
      const { review } = reviewOr404(id);
      // the heads to compare with: the last GitHub review of the viewer, then the heads of the earlier analyses
      const reviewed = lastReviewedHead(review.github);
      const analyzed = db.prepare("SELECT head, MAX(finished_at) AS at FROM pipeline_run WHERE review_id = ? AND status = 'done' AND head IS NOT NULL AND head != ? GROUP BY head ORDER BY MAX(id) DESC").all(id, review.head);
      const choices = [...(reviewed ? [{ head: reviewed, label: 'my last GitHub review' }] : []), ...analyzed.filter((a) => a.head !== reviewed).map((a) => ({ head: a.head, label: `analysis of ${a.at}` }))];
      const since = query.get('since');
      if (since && !/^[0-9a-f]{40}$/.test(since)) throw new HttpError(400, 'expected a commit SHA in since');
      const old = since || choices[0]?.head;
      if (!old) return { none: true, reason: `${review.github ? `${review.github.viewer} did not review this PR yet` : 'A local review has no GitHub reviews'}, and there is no earlier analysis of another head.` };
      const key = `${review.repo_dir}:${old}:${review.head}`;
      if (!roundsCache.has(key)) {
        roundsCache.set(key, (async () => {
          if (review.source.number) await ensureCommit(review.repo_dir, old);
          const res = await sinceReview(gitIn(review.repo_dir), review.base_ref, old, review.head);
          return { ...res, answered: answeredThreads(review.github, res.files), choices };
        })().catch((err) => { roundsCache.delete(key); throw err; }));
      }
      return roundsCache.get(key);
    },
    // a push after the analysis
    'GET /api/reviews/:id/upstream': async ({ id }) => {
      const { review } = reviewOr404(id);
      const head = await upstreamHead(review);
      return { head, newer: head !== review.head };
    },
    'GET /api/reviews/:id/rangediff': async ({ id }, _, query) => {
      const { review } = reviewOr404(id);
      const [before, after] = [query.get('before'), query.get('after')];
      if (!/^[0-9a-f]{40}$/.test(before ?? '') || !/^[0-9a-f]{40}$/.test(after ?? '')) throw new HttpError(400, 'expected before and after SHAs');
      if (review.source.number) for (const sha of [before, after]) await ensureCommit(review.repo_dir, sha);
      return { text: await rangeDiff(gitIn(review.repo_dir), review.base_ref, before, after) };
    },

    'POST /api/reviews/:id/drafts': ({ id }, body) => {
      reviewOr404(id);
      const { path, side, start, end, text } = body;
      if (typeof path !== 'string' || !['additions', 'deletions'].includes(side) || !(start >= 1) || !(end >= start) || !String(text ?? '').trim()) throw new HttpError(400, 'expected {path, side, start, end, text}');
      const did = Number(db.prepare('INSERT INTO draft (review_id, path, side, start_line, end_line, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, path, side, start, end, String(text).trim(), now()).lastInsertRowid);
      return db.prepare('SELECT * FROM draft WHERE id = ?').get(did);
    },
    'PUT /api/drafts/:id': ({ id }, body) => {
      need(db.prepare('SELECT id FROM draft WHERE id = ? AND exported_at IS NULL').get(id), 'no such draft, or it is exported');
      // the reviewer checked the draft against the new code
      db.prepare('UPDATE draft SET body = ?, outdated = NULL WHERE id = ?').run(String(body.text ?? '').trim(), id);
      return db.prepare('SELECT * FROM draft WHERE id = ?').get(id);
    },
    'DELETE /api/drafts/:id': ({ id }) => {
      db.prepare('DELETE FROM draft WHERE id = ?').run(id);
      return {};
    },
    'POST /api/reviews/:id/export': async ({ id }) => {
      const { review, files } = reviewOr404(id);
      return exportDrafts(db, loadConfig(home), review, files);
    },

    'POST /api/reviews/:id/threads': async ({ id }, body) => {
      reviewOr404(id);
      const question = String(body.question ?? '').trim();
      if (!question) throw new HttpError(400, 'expected a question');
      const ranges = Array.isArray(body.ranges) ? body.ranges.filter((r) => typeof r.path === 'string' && ['additions', 'deletions'].includes(r.side) && r.start >= 1 && r.end >= r.start) : [];
      const anchor = body.finding ? { finding: String(body.finding), head: outputHeads(db, id).codex ?? null }
        : typeof body.file === 'string' && body.file && !body.file.split('/').includes('..') ? { file: body.file }
        : body.scope === 'pr' ? { scope: 'pr' }
        : ranges.length ? { ranges } : null;
      if (!anchor) throw new HttpError(400, 'expected {ranges}, {file}, {scope: "pr"} or {finding}');
      const tid = await questions.start(id, anchor, question);
      return questions.thread(tid);
    },
    'POST /api/threads/:id': ({ id }, body) => {
      need(questions.thread(id), 'no such thread');
      const question = String(body.question ?? '').trim();
      if (!question) throw new HttpError(400, 'expected a question');
      questions.ask(id, question);
      return questions.thread(id);
    },
    'DELETE /api/threads/:id': ({ id }) => {
      db.prepare('DELETE FROM thread WHERE id = ?').run(id);
      return {};
    },
  };

  const compiled = Object.entries(routes).map(([route, handler]) => {
    const [method, pattern] = route.split(' ');
    const re = new RegExp(`^${pattern.replace(/\./g, '\\.').replace(/:(\w+)/g, (_, name) => `(?<${name}>${name === 'stage' ? '[a-z]+' : '\\d+'})`)}$`);
    return { method, re, handler };
  });

  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(req.url, origin);
    const send = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(value));
    };
    try {
      // only pages that this server served can use it
      const hosts = [`127.0.0.1:${server.address().port}`, `localhost:${server.address().port}`];
      if (!hosts.includes(req.headers.host) || (req.headers.origin && !hosts.some((h) => req.headers.origin === `http://${h}`))) throw new HttpError(403, 'forbidden');
      if (req.method === 'GET' && (url.pathname === '/' || UI.has(url.pathname.slice(1)))) {
        const name = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const type = name.endsWith('.html') ? 'text/html' : name.endsWith('.css') ? 'text/css' : 'text/javascript';
        res.writeHead(200, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-cache' });
        return res.end(readFileSync(join(APP, 'ui', name)));
      }
      if (req.method === 'GET' && VENDOR.has(url.pathname)) {
        const buf = readFileSync(join(APP, 'vendor', VENDOR.get(url.pathname)));
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=86400' });
        return res.end(VENDOR.get(url.pathname).endsWith('.gz') ? gunzipSync(buf) : buf);
      }
      if (req.method === 'GET' && url.pathname === '/api/events') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(': connected\n\n');
        clients.add(res);
        return req.on('close', () => clients.delete(res));
      }
      let found = null;
      for (const r of compiled) {
        const m = r.method === req.method && r.re.exec(url.pathname);
        if (m) { found = { handler: r.handler, params: Object.fromEntries(Object.entries(m.groups ?? {}).map(([k, v]) => [k, k === 'stage' ? v : +v])) }; break; }
      }
      if (!found) throw new HttpError(404, 'not found');
      let body = {};
      if (['POST', 'PUT'].includes(req.method)) {
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) throw new HttpError(415, 'expected application/json');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const text = Buffer.concat(chunks).toString('utf8');
        try { body = text ? JSON.parse(text) : {}; } catch { throw new HttpError(400, 'bad JSON'); }
      }
      const result = await found.handler(found.params, body, url.searchParams);
      if (result?.[RAW]) {
        res.writeHead(200, {
          'content-type': `${result.type}; charset=utf-8`,
          // the report holds untrusted text: no scripts, no external resources
          'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:",
          ...(result.filename ? { 'content-disposition': `attachment; filename="${result.filename}"` } : {}),
        });
        return res.end(result.body);
      }
      send(200, result);
    } catch (err) {
      send(err.status ?? 500, { error: err.message });
    }
  });

  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  return {
    port: server.address().port,
    pipelines,
    close: async () => {
      for (const res of clients) res.end();
      server.closeAllConnections();
      await new Promise((ok) => server.close(ok));
      for (const id of pipelines.controllers.keys()) pipelines.cancel(id);
      await pipelines.queue;
      db.close();
    },
  };
}
