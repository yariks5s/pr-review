import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeFixture } from './fixture.mjs';
import { startServer } from '../src/server.mjs';

let fx, home, server, url;
before(async () => {
  fx = makeFixture();
  home = mkdtempSync(join(tmpdir(), 'prreview-home-'));
  server = await startServer({ home, port: 0 });
  url = `http://127.0.0.1:${server.port}`;
});
after(async () => {
  await server.close();
  fx.cleanup();
  rmSync(home, { recursive: true, force: true });
});

const post = (body, headers = {}) =>
  fetch(`${url}/api/reviews`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const get = async (path) => (await fetch(url + path)).json();
const waitDone = async (id) => {
  for (;;) {
    const { review } = await get(`/api/reviews/${id}`);
    if (review.status === 'done' || review.status === 'failed') return review;
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('init of a local review analyzes it and serves the files with provenance', async () => {
  const { id } = await (await post({ dir: fx.dir, base: 'master', head: 'pr' })).json();
  const review = await waitDone(id);
  assert.equal(review.status, 'done', review.error);

  const { commits, files } = await get(`/api/reviews/${id}`);
  assert.equal(commits.length, 6);
  assert.deepEqual(files.map((f) => f.path), ['a.txt', 'b.txt', 'moved.txt', 'new.txt']);

  const file = await get(`/api/reviews/${id}/file?path=moved.txt`);
  assert.equal(file.oldPath, 'c.txt');
  assert.equal(file.old, 'c1\nc2\nc3\nc4\nc5\n');
  assert.equal(file.new, 'c1\nc2-pr\nc3\nc4\nc5\n');
  assert.deepEqual(file.provenance, { additions: [[2, 2, fx.sha.c5]], deletions: [[2, 2, fx.sha.c5]] });

  const added = await get(`/api/reviews/${id}/file?path=new.txt`);
  assert.equal(added.old, '');
});

test('a second init of the same review reuses its id', async () => {
  const first = await (await post({ dir: fx.dir, base: 'master', head: 'pr' })).json();
  const second = await (await post({ dir: fx.dir, base: 'master', head: 'pr' })).json();
  assert.equal(first.id, second.id);
  assert.equal((await waitDone(second.id)).status, 'done');
  assert.equal((await get('/api/reviews')).length, 1);
});

test('a failed analysis reports the error', async () => {
  const { id } = await (await post({ dir: fx.dir, base: 'master', head: 'no-such-ref' })).json();
  const review = await waitDone(id);
  assert.equal(review.status, 'failed');
  assert.match(review.error, /no-such-ref/);
});

test('requests from other sites are rejected', async () => {
  assert.equal((await post({ dir: fx.dir, base: 'master', head: 'pr' }, { origin: 'https://evil.example' })).status, 403);
  // fetch cannot set the Host header
  const rebind = await new Promise((ok) => request(`${url}/api/reviews`, { headers: { host: 'evil.example' } }, ok).end());
  assert.equal(rebind.statusCode, 403);
  assert.equal((await post({ url: 'https://evil.example/a/b/pull/1' })).status, 400);
});
