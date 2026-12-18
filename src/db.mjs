import { DatabaseSync } from 'node:sqlite';

const VERSION = 2;

// the server process is the only writer
export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  if (db.prepare('PRAGMA user_version').get().user_version < VERSION) {
    // ponytail: no migrations yet, an old schema is dropped
    for (const t of ['message', 'thread', 'draft', 'viewed', 'worktree', 'llm_cache', 'stage_run', 'pipeline_run', 'file', 'review']) db.exec(`DROP TABLE IF EXISTS ${t}`);
    db.exec(`PRAGMA user_version = ${VERSION}`);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS review (
      id INTEGER PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,   -- "owner/repo#123" or "local:<dir>:<base>..<head>"
      source TEXT NOT NULL,       -- JSON: {owner, repo, number} or {dir, base, head}
      status TEXT NOT NULL,       -- new | queued | running | done | failed | cancelled
      progress TEXT,
      error TEXT,
      title TEXT,
      repo_dir TEXT,
      base_ref TEXT,              -- ref of the base branch in repo_dir
      base TEXT,                  -- merge base sha
      head TEXT,
      commits TEXT,               -- JSON list, oldest first
      github TEXT,                -- JSON: GitHub data
      extra TEXT,                 -- JSON: {churn, ci}
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS file (
      review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      old_path TEXT,
      status TEXT NOT NULL,       -- A | M | D | R
      additions INTEGER NOT NULL,
      deletions INTEGER NOT NULL,
      is_binary INTEGER NOT NULL,
      hunks TEXT NOT NULL,        -- JSON list of hunks
      PRIMARY KEY (review_id, path)
    );
    CREATE TABLE IF NOT EXISTS pipeline_run (
      id INTEGER PRIMARY KEY,
      review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
      pipeline TEXT NOT NULL,
      status TEXT NOT NULL,       -- running | done | failed | cancelled
      head TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS stage_run (
      id INTEGER PRIMARY KEY,
      run_id INTEGER NOT NULL REFERENCES pipeline_run(id) ON DELETE CASCADE,
      review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
      stage TEXT NOT NULL,
      status TEXT NOT NULL,       -- pending | running | done | cached | failed | skipped | cancelled
      input_hash TEXT,
      output TEXT,                -- JSON
      backend TEXT,
      model TEXT,
      calls INTEGER NOT NULL DEFAULT 0,
      tokens_in INTEGER NOT NULL DEFAULT 0,
      tokens_out INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL,
      started_at TEXT,
      finished_at TEXT,
      error TEXT,
      trace TEXT,                 -- JSON: {messages, reads, commands}
      events_path TEXT
    );
    CREATE INDEX IF NOT EXISTS stage_run_review ON stage_run (review_id, stage, id);
    CREATE TABLE IF NOT EXISTS llm_cache (key TEXT PRIMARY KEY, output TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS worktree (review_id INTEGER PRIMARY KEY, path TEXT NOT NULL, repo_dir TEXT NOT NULL, used_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS viewed (review_key TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY (review_key, hash));
    CREATE TABLE IF NOT EXISTS draft (
      id INTEGER PRIMARY KEY,
      review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
      path TEXT NOT NULL,
      side TEXT NOT NULL,         -- additions | deletions
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      exported_at TEXT,
      export_ref TEXT
    );
    CREATE TABLE IF NOT EXISTS thread (
      id INTEGER PRIMARY KEY,
      review_id INTEGER NOT NULL REFERENCES review(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,         -- code | finding
      anchor TEXT NOT NULL,       -- JSON: {ranges} or {finding}
      backend TEXT NOT NULL,
      session_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message (
      id INTEGER PRIMARY KEY,
      thread_id INTEGER NOT NULL REFERENCES thread(id) ON DELETE CASCADE,
      role TEXT NOT NULL,         -- user | assistant
      text TEXT NOT NULL,
      status TEXT NOT NULL,       -- running | done | failed
      checks TEXT,                -- JSON: quote checks
      source TEXT NOT NULL DEFAULT 'agent', -- user | agent | analysis (an instant answer with no AI call)
      created_at TEXT NOT NULL
    );
  `);
  // columns added after version 2, without a loss of data
  if (!db.prepare('PRAGMA table_info(message)').all().some((c) => c.name === 'source')) db.exec("ALTER TABLE message ADD COLUMN source TEXT NOT NULL DEFAULT 'agent'");
  if (!db.prepare('PRAGMA table_info(message)').all().some((c) => c.name === 'stats')) db.exec('ALTER TABLE message ADD COLUMN stats TEXT');
  // JSON {head, start, end}: the place of a draft before a push changed its lines
  if (!db.prepare('PRAGMA table_info(draft)').all().some((c) => c.name === 'outdated')) db.exec('ALTER TABLE draft ADD COLUMN outdated TEXT');
  // the head that a stage output is of
  if (!db.prepare('PRAGMA table_info(stage_run)').all().some((c) => c.name === 'head')) db.exec('ALTER TABLE stage_run ADD COLUMN head TEXT');
  return db;
}

export const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
export const json = (text, fallback = null) => (text == null ? fallback : JSON.parse(text));
