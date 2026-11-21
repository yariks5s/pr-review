import { DatabaseSync } from 'node:sqlite';

// the server process is the only writer
export function openDb(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS review (
      id INTEGER PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,   -- "owner/repo#123" or "local:<dir>:<base>..<head>"
      source TEXT NOT NULL,       -- JSON: {owner, repo, number} or {dir, base, head}
      status TEXT NOT NULL,       -- queued | running | done | failed
      progress TEXT,
      error TEXT,
      title TEXT,
      repo_dir TEXT,
      base TEXT,                  -- merge base sha
      head TEXT,
      commits TEXT,               -- JSON list, oldest first
      github TEXT,                -- JSON: raw GitHub data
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
      provenance TEXT NOT NULL,   -- JSON: {additions: [[start, end, sha]], deletions: [...]}
      PRIMARY KEY (review_id, path)
    );
  `);
  return db;
}
