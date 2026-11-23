import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.mjs';
import { exportDrafts } from '../src/github.mjs';

const gh = join(dirname(fileURLToPath(import.meta.url)), 'stubs', 'gh.mjs');
const files = [{ path: 'a.c', hunks: [{ oldStart: 10, oldLines: 5, newStart: 10, newLines: 7 }] }];

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'prreview-export-'));
  process.env.STUB_LOG = join(dir, 'calls.jsonl');
  const db = openDb(join(dir, 'db.sqlite'));
  db.prepare("INSERT INTO review (id, key, source, status, updated_at) VALUES (1, 'o/r#1', '{}', 'done', '')").run();
  const draft = (side, start, end, body, outdated = null) => db.prepare("INSERT INTO draft (review_id, path, side, start_line, end_line, body, created_at, outdated) VALUES (1, 'a.c', ?, ?, ?, ?, '', ?)").run(side, start, end, body, outdated);
  const review = { id: 1, source: { owner: 'o', repo: 'r', number: 1 }, head: 'abc123' };
  return { dir, db, draft, review, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('the export makes one pending review with the drafts as line comments', async () => {
  const s = setup();
  try {
    s.draft('additions', 12, 14, 'Range comment.');
    s.draft('deletions', 11, 11, 'Old line comment.');
    const res = await exportDrafts(s.db, { gh: { bin: gh } }, s.review, files);
    assert.equal(res.id, 99);
    const call = JSON.parse(readFileSync(process.env.STUB_LOG, 'utf8'));
    assert.deepEqual(call.args, ['api', '-X', 'POST', 'repos/o/r/pulls/1/reviews', '--input', '-']);
    const body = JSON.parse(call.input);
    assert.equal(body.event, undefined);
    assert.equal(body.commit_id, 'abc123');
    assert.deepEqual(body.comments, [
      { path: 'a.c', body: 'Old line comment.', line: 11, side: 'LEFT' },
      { path: 'a.c', body: 'Range comment.', line: 14, side: 'RIGHT', start_line: 12, start_side: 'RIGHT' },
    ]);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM draft WHERE exported_at IS NULL').get().n, 0);
  } finally {
    s.close();
  }
});

test('a draft outside the diff stops the export and names the draft', async () => {
  const s = setup();
  try {
    s.draft('additions', 12, 12, 'Inside.');
    s.draft('additions', 30, 31, 'Outside.');
    await assert.rejects(exportDrafts(s.db, { gh: { bin: gh } }, s.review, files), /a\.c:30-31/);
  } finally {
    s.close();
  }
});

test('a draft whose lines changed after a push stops the export', async () => {
  const s = setup();
  try {
    s.draft('additions', 12, 12, 'Old comment.', JSON.stringify({ head: 'old', start: 12, end: 12 }));
    await assert.rejects(exportDrafts(s.db, { gh: { bin: gh } }, s.review, files), /changed after you wrote.*a\.c:12/);
  } finally {
    s.close();
  }
});
