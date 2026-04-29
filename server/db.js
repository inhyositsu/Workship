// Workship — SQLite setup + migration runner
//
// Single-file DB at data/workship.db. Migrations are SQL files in
// server/migrations/ named NNN-slug.sql; applied in alpha order, tracked
// in a `_migrations` table. Idempotent — safe to call on every start.

const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'workship.db');
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

function ensureMigrationsTable() {
  db.prepare(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name       TEXT PRIMARY KEY,
      applied_at INTEGER NOT NULL
    )
  `).run();
}

function migrate() {
  ensureMigrationsTable();
  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter(f => f.endsWith('.sql'))
    .sort();

  const applied = new Set(
    db.prepare('SELECT name FROM _migrations').all().map(r => r.name)
  );

  const pending = files.filter(f => !applied.has(f));
  if (pending.length === 0) {
    console.log('[db] no pending migrations');
    return;
  }

  for (const file of pending) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const tx = db.transaction(() => {
      db.exec(sql);
      db.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)')
        .run(file, Math.floor(Date.now() / 1000));
    });
    try {
      tx();
      console.log(`[db] applied ${file}`);
    } catch (e) {
      console.error(`[db] migration ${file} failed:`, e.message);
      throw e;
    }
  }
}

// CLI usage: `node server/db.js --migrate`
if (require.main === module && process.argv.includes('--migrate')) {
  migrate();
  console.log('[db] migration complete');
  process.exit(0);
}

module.exports = { db, migrate, DB_PATH };
