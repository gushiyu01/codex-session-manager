import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { zstdCompressSync } from 'node:zlib';

const require = createRequire(import.meta.url);
const originalEmitWarning = process.emitWarning;
process.emitWarning = function filteredWarning(warning, ...args) {
  if (String(warning?.message || warning).includes('SQLite is an experimental feature')) return;
  return originalEmitWarning.call(this, warning, ...args);
};
const { DatabaseSync } = require('node:sqlite');
process.emitWarning = originalEmitWarning;

export const ACTIVE_ID = '11111111-1111-4111-8111-111111111111';
export const ARCHIVED_ID = '22222222-2222-4222-8222-222222222222';

function records(id, cwd, timestamp, userText, assistantText) {
  return [
    { timestamp, type: 'session_meta', payload: { id, session_id: id, timestamp, cwd, source: 'cli', thread_source: 'cli', model_provider: 'openai', cli_version: '0.144.1' } },
    { timestamp, type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'internal instruction' }] } },
    { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\n  <cwd>/workspace/fixture</cwd>\n</environment_context>' }] } },
    { timestamp, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: userText }] } },
    { timestamp, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: assistantText }] } },
  ];
}

async function writeRollout(filePath, items, compressed = false) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const text = `${items.map((item) => JSON.stringify(item)).join('\n')}\n`;
  await writeFile(filePath, compressed ? zstdCompressSync(Buffer.from(text)) : text);
}

function createStateDatabase(dbPath, rows) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY, rollout_path TEXT NOT NULL, created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL, source TEXT NOT NULL, model_provider TEXT NOT NULL,
      cwd TEXT NOT NULL, title TEXT NOT NULL, sandbox_policy TEXT NOT NULL,
      approval_mode TEXT NOT NULL, tokens_used INTEGER NOT NULL DEFAULT 0,
      has_user_event INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER, git_sha TEXT, git_branch TEXT, git_origin_url TEXT,
      cli_version TEXT NOT NULL DEFAULT '', first_user_message TEXT NOT NULL DEFAULT '',
      agent_nickname TEXT, agent_role TEXT, memory_mode TEXT NOT NULL DEFAULT 'enabled',
      model TEXT, reasoning_effort TEXT, agent_path TEXT, created_at_ms INTEGER,
      updated_at_ms INTEGER, thread_source TEXT, preview TEXT NOT NULL DEFAULT '',
      recency_at INTEGER NOT NULL DEFAULT 0, recency_at_ms INTEGER NOT NULL DEFAULT 0,
      history_mode TEXT NOT NULL DEFAULT 'legacy'
    );
    CREATE TABLE thread_dynamic_tools (
      thread_id TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL,
      description TEXT NOT NULL, input_schema TEXT NOT NULL,
      PRIMARY KEY(thread_id, position)
    );
    CREATE TABLE thread_spawn_edges (
      parent_thread_id TEXT NOT NULL, child_thread_id TEXT NOT NULL PRIMARY KEY,
      status TEXT NOT NULL
    );
  `);
  const columns = [
    'id', 'rollout_path', 'created_at', 'updated_at', 'source', 'model_provider',
    'cwd', 'title', 'sandbox_policy', 'approval_mode', 'tokens_used', 'has_user_event',
    'archived', 'archived_at', 'cli_version', 'first_user_message', 'memory_mode',
    'model', 'reasoning_effort', 'created_at_ms', 'updated_at_ms', 'thread_source',
    'preview', 'recency_at', 'recency_at_ms', 'history_mode',
  ];
  const statement = db.prepare(`INSERT INTO threads (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
  for (const row of rows) statement.run(...columns.map((column) => row[column] ?? null));
  db.close();
}

export async function createFixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), 'codex-session-manager-'));
  const activePath = path.join(home, 'sessions', '2026', '07', '15', `rollout-2026-07-15T10-00-00-${ACTIVE_ID}.jsonl`);
  const archivedPath = path.join(home, 'archived_sessions', `rollout-2026-07-14T10-00-00-${ARCHIVED_ID}.jsonl.zst`);
  await writeRollout(activePath, records(ACTIVE_ID, '/workspace/active', '2026-07-15T02:00:00.000Z', 'Build active feature', 'Active feature done'));
  await writeRollout(archivedPath, records(ARCHIVED_ID, '/workspace/archive', '2026-07-14T02:00:00.000Z', 'Archive this session', 'Archived successfully'), true);

  const common = {
    source: 'cli', model_provider: 'openai', sandbox_policy: '{}', approval_mode: 'on-request',
    has_user_event: 1, cli_version: '0.144.1', memory_mode: 'enabled', model: 'gpt-5.5',
    reasoning_effort: 'high', thread_source: 'cli', history_mode: 'legacy',
  };
  const rows = [
    { ...common, id: ACTIVE_ID, rollout_path: activePath, created_at: 1784080800, updated_at: 1784080860, cwd: '/workspace/active', title: 'Active fixture', tokens_used: 100, archived: 0, archived_at: null, first_user_message: 'Build active feature', created_at_ms: 1784080800000, updated_at_ms: 1784080860000, preview: 'Build active feature', recency_at: 1784080860, recency_at_ms: 1784080860000 },
    { ...common, id: ARCHIVED_ID, rollout_path: archivedPath, created_at: 1783994400, updated_at: 1783994460, cwd: '/workspace/archive', title: 'Archived fixture', tokens_used: 200, archived: 1, archived_at: 1783994500, first_user_message: 'Archive this session', created_at_ms: 1783994400000, updated_at_ms: 1783994460000, preview: 'Archive this session', recency_at: 1783994460, recency_at_ms: 1783994460000 },
  ];
  createStateDatabase(path.join(home, 'state_5.sqlite'), rows);
  await writeFile(path.join(home, 'session_index.jsonl'), [
    JSON.stringify({ id: ACTIVE_ID, thread_name: 'Active index title', updated_at: '2026-07-15T02:01:00Z' }),
    JSON.stringify({ id: ARCHIVED_ID, thread_name: 'Archived index title', updated_at: '2026-07-14T02:01:00Z' }),
    '',
  ].join('\n'));

  return { home, activePath, archivedPath, dbPath: path.join(home, 'state_5.sqlite'), cleanup: () => rm(home, { recursive: true, force: true }) };
}

export function queryThread(dbPath, id) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare('SELECT * FROM threads WHERE id = ?').get(id); }
  finally { db.close(); }
}

export async function readIndexText(home) {
  return readFile(path.join(home, 'session_index.jsonl'), 'utf8');
}
