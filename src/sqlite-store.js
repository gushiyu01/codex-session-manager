import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let sqlite;

function loadSqlite() {
  if (sqlite) return sqlite;
  const originalEmitWarning = process.emitWarning;
  process.emitWarning = function filteredWarning(warning, ...args) {
    const message = warning instanceof Error ? warning.message : String(warning);
    if (message.includes('SQLite is an experimental feature')) return;
    return originalEmitWarning.call(this, warning, ...args);
  };
  try {
    sqlite = require('node:sqlite');
  } finally {
    process.emitWarning = originalEmitWarning;
  }
  return sqlite;
}

function openDatabase(dbPath, readOnly = false) {
  const { DatabaseSync } = loadSqlite();
  return new DatabaseSync(dbPath, { readOnly });
}

function tableExists(db, tableName) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tableName));
}

function plain(row) {
  return row ? { ...row } : undefined;
}

export function readThreads(dbPath) {
  if (!dbPath) return [];
  const db = openDatabase(dbPath, true);
  try {
    if (!tableExists(db, 'threads')) return [];
    return db.prepare('SELECT * FROM threads').all().map(plain);
  } finally {
    db.close();
  }
}

export function readThread(dbPath, id) {
  if (!dbPath) return undefined;
  const db = openDatabase(dbPath, true);
  try {
    if (!tableExists(db, 'threads')) return undefined;
    return plain(db.prepare('SELECT * FROM threads WHERE id = ?').get(id));
  } finally {
    db.close();
  }
}

export function updateThreadArchiveState(dbPath, id, patch) {
  if (!dbPath) return undefined;
  const db = openDatabase(dbPath, false);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
    if (!tableExists(db, 'threads')) {
      db.exec('COMMIT;');
      return undefined;
    }
    const previous = plain(db.prepare('SELECT * FROM threads WHERE id = ?').get(id));
    if (!previous) {
      db.exec('COMMIT;');
      return undefined;
    }
    const available = new Set(db.prepare('PRAGMA table_info(threads)').all().map((item) => item.name));
    const allowed = ['rollout_path', 'archived', 'archived_at', 'updated_at', 'updated_at_ms'];
    const selected = allowed.filter((name) => available.has(name) && Object.hasOwn(patch, name));
    if (selected.length) {
      const assignments = selected.map((name) => `"${name}" = ?`).join(', ');
      db.prepare(`UPDATE threads SET ${assignments} WHERE id = ?`).run(
        ...selected.map((name) => patch[name]),
        id,
      );
    }
    db.exec('COMMIT;');
    return previous;
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function deleteThread(dbPath, id) {
  if (!dbPath) return undefined;
  const db = openDatabase(dbPath, false);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
    const row = tableExists(db, 'threads') ? plain(db.prepare('SELECT * FROM threads WHERE id = ?').get(id)) : undefined;
    if (tableExists(db, 'thread_dynamic_tools')) db.prepare('DELETE FROM thread_dynamic_tools WHERE thread_id = ?').run(id);
    if (tableExists(db, 'thread_spawn_edges')) {
      db.prepare('DELETE FROM thread_spawn_edges WHERE parent_thread_id = ? OR child_thread_id = ?').run(id, id);
    }
    if (tableExists(db, 'agent_job_items')) db.prepare('UPDATE agent_job_items SET assigned_thread_id = NULL WHERE assigned_thread_id = ?').run(id);
    if (tableExists(db, 'threads')) db.prepare('DELETE FROM threads WHERE id = ?').run(id);
    db.exec('COMMIT;');
    return row;
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function restoreThread(dbPath, row) {
  if (!dbPath || !row) return;
  const db = openDatabase(dbPath, false);
  try {
    db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;');
    if (!tableExists(db, 'threads')) throw new Error('Codex state database has no threads table');
    if (db.prepare('SELECT 1 FROM threads WHERE id = ?').get(row.id)) throw new Error(`Thread ${row.id} already exists in Codex state database`);
    const columns = db.prepare('PRAGMA table_info(threads)').all().map((item) => item.name);
    const selected = columns.filter((name) => Object.hasOwn(row, name));
    if (!selected.includes('id')) throw new Error('Saved thread metadata has no id');
    const quoted = selected.map((name) => '"' + name.replaceAll('"', '""') + '"');
    const placeholders = selected.map(() => '?').join(', ');
    db.prepare(`INSERT INTO threads (${quoted.join(', ')}) VALUES (${placeholders})`).run(...selected.map((name) => row[name]));
    db.exec('COMMIT;');
  } catch (error) {
    try { db.exec('ROLLBACK;'); } catch {}
    throw error;
  } finally {
    db.close();
  }
}

export function checkDatabase(dbPath) {
  if (!dbPath) return { available: false, quickCheck: 'missing' };
  const db = openDatabase(dbPath, true);
  try {
    const result = db.prepare('PRAGMA quick_check').get();
    return { available: true, quickCheck: result?.quick_check || Object.values(result || {})[0] || 'unknown' };
  } finally {
    db.close();
  }
}
