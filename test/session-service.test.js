import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { access, rm } from 'node:fs/promises';
import { archiveSession, deleteSession, discoverSessions, filterSessions, listTrash, loadSession, restoreSession, unarchiveSession } from '../src/session-service.js';
import { ACTIVE_ID, ARCHIVED_ID, createFixture, queryThread, readIndexText } from './fixtures.js';

async function exists(candidate) { try { await access(candidate); return true; } catch { return false; } }

test('discovers active and archived sessions and reads conversation content', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const sessions = await discoverSessions({ codexHome: fixture.home });
  assert.equal(sessions.length, 2);
  assert.equal(filterSessions(sessions, { status: 'active' }).length, 1);
  assert.equal(filterSessions(sessions, { status: 'archived' }).length, 1);
  const active = sessions.find((session) => session.id === ACTIVE_ID);
  const archived = sessions.find((session) => session.id === ARCHIVED_ID);
  assert.equal(active.title, 'Active fixture');
  assert.equal(active.status, 'active');
  assert.equal(archived.status, 'archived');
  assert.equal(archived.fileExists, true);
  const content = await loadSession(archived);
  assert.deepEqual(content.messages.map((message) => message.role), ['developer', 'user', 'assistant']);
  assert.equal(content.messages.some((message) => message.text.includes('<environment_context>')), false);
  assert.equal(content.messages.at(-1).text, 'Archived successfully');
});

test('archive and unarchive move the rollout and synchronize SQLite metadata', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const indexBefore = await readIndexText(fixture.home);
  const archivedPath = path.join(fixture.home, 'archived_sessions', path.basename(fixture.activePath));

  const archived = await archiveSession(ACTIVE_ID.slice(0, 8), { codexHome: fixture.home });
  assert.equal(archived.status, 'archived');
  assert.equal(archived.rolloutPath, archivedPath);
  assert.equal(await exists(fixture.activePath), false);
  assert.equal(await exists(archivedPath), true);
  const archivedRow = queryThread(fixture.dbPath, ACTIVE_ID);
  assert.equal(archivedRow.archived, 1);
  assert.equal(archivedRow.rollout_path, archivedPath);
  assert.ok(archivedRow.archived_at > 0);
  assert.equal(await readIndexText(fixture.home), indexBefore);

  const active = await unarchiveSession(ACTIVE_ID, { codexHome: fixture.home });
  assert.equal(active.status, 'active');
  assert.equal(active.rolloutPath, fixture.activePath);
  assert.equal(await exists(archivedPath), false);
  assert.equal(await exists(fixture.activePath), true);
  const activeRow = queryThread(fixture.dbPath, ACTIVE_ID);
  assert.equal(activeRow.archived, 0);
  assert.equal(activeRow.archived_at, null);
  assert.equal(activeRow.rollout_path, fixture.activePath);
  assert.equal(await readIndexText(fixture.home), indexBefore);
});

test('unarchive supports compressed archived rollouts and restores the date directory', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const expected = path.join(
    fixture.home,
    'sessions',
    '2026',
    '07',
    '14',
    path.basename(fixture.archivedPath),
  );

  const result = await unarchiveSession(ARCHIVED_ID, { codexHome: fixture.home });
  assert.equal(result.rolloutPath, expected);
  assert.equal(await exists(fixture.archivedPath), false);
  assert.equal(await exists(expected), true);
  const row = queryThread(fixture.dbPath, ARCHIVED_ID);
  assert.equal(row.archived, 0);
  assert.equal(row.archived_at, null);
  assert.equal(row.rollout_path, expected);
  const sessions = await discoverSessions({ codexHome: fixture.home });
  const restored = sessions.find((session) => session.id === ARCHIVED_ID);
  assert.equal(restored.status, 'active');
  assert.equal((await loadSession(restored)).messages.at(-1).text, 'Archived successfully');
});

test('soft delete updates rollout, database and index, then restore reverses it', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const result = await deleteSession(ACTIVE_ID.slice(0, 8), { codexHome: fixture.home });
  assert.equal(result.id, ACTIVE_ID);
  assert.equal(result.permanent, false);
  assert.equal(await exists(fixture.activePath), false);
  assert.equal(queryThread(fixture.dbPath, ACTIVE_ID), undefined);
  assert.doesNotMatch(await readIndexText(fixture.home), new RegExp(ACTIVE_ID));
  const trash = await listTrash({ codexHome: fixture.home });
  assert.equal(trash.length, 1);
  assert.equal(trash[0].id, ACTIVE_ID);
  const restored = await restoreSession(ACTIVE_ID.slice(0, 8), { codexHome: fixture.home });
  assert.equal(restored.id, ACTIVE_ID);
  assert.equal(await exists(fixture.activePath), true);
  assert.equal(queryThread(fixture.dbPath, ACTIVE_ID).title, 'Active fixture');
  assert.match(await readIndexText(fixture.home), new RegExp(ACTIVE_ID));
  assert.equal((await listTrash({ codexHome: fixture.home })).length, 0);
});

test('permanent delete supports archived compressed sessions', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const result = await deleteSession(ARCHIVED_ID, { codexHome: fixture.home, permanent: true });
  assert.equal(result.permanent, true);
  assert.equal(await exists(fixture.archivedPath), false);
  assert.equal(queryThread(fixture.dbPath, ARCHIVED_ID), undefined);
  assert.equal((await listTrash({ codexHome: fixture.home })).length, 0);
});

test('dry run does not modify session state', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const result = await deleteSession(ACTIVE_ID, { codexHome: fixture.home, dryRun: true, permanent: true });
  assert.equal(result.dryRun, true);
  assert.equal(await exists(fixture.activePath), true);
  assert.ok(queryThread(fixture.dbPath, ACTIVE_ID));
});


test('falls back to rollout files and session index when state database is missing', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  await rm(fixture.dbPath, { force: true });

  const sessions = await discoverSessions({ codexHome: fixture.home });
  assert.equal(sessions.length, 2);
  assert.equal(sessions.find((session) => session.id === ACTIVE_ID).title, 'Active index title');
  assert.equal(sessions.find((session) => session.id === ARCHIVED_ID).status, 'archived');
});
