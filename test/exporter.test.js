import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import { exportSessions } from '../src/exporter.js';
import { ACTIVE_ID, ARCHIVED_ID, createFixture } from './fixtures.js';

test('exports one session as markdown without internal developer messages', async (t) => {
  const fixture = await createFixture();
  const output = await mkdtemp(path.join(os.tmpdir(), 'codex-session-export-'));
  t.after(async () => { await fixture.cleanup(); await rm(output, { recursive: true, force: true }); });
  const result = await exportSessions(ACTIVE_ID.slice(0, 8), { codexHome: fixture.home, format: 'markdown', output });
  assert.equal(result.count, 1);
  const markdown = await readFile(result.files[0], 'utf8');
  assert.match(markdown, /Build active feature/);
  assert.match(markdown, /Active feature done/);
  assert.doesNotMatch(markdown, /internal instruction/);
});

test('export all includes archived sessions and writes a manifest', async (t) => {
  const fixture = await createFixture();
  const output = await mkdtemp(path.join(os.tmpdir(), 'codex-session-export-all-'));
  t.after(async () => { await fixture.cleanup(); await rm(output, { recursive: true, force: true }); });
  const result = await exportSessions('all', { codexHome: fixture.home, format: 'jsonl', output });
  assert.equal(result.count, 2);
  const manifest = JSON.parse(await readFile(result.manifest, 'utf8'));
  assert.equal(manifest.count, 2);
  assert.equal(manifest.includesArchived, true);
  assert.equal((await readdir(output)).filter((name) => name.endsWith('.jsonl')).length, 2);
});


test('exports an explicit batch of selected active and archived sessions', async (t) => {
  const fixture = await createFixture();
  const output = await mkdtemp(path.join(os.tmpdir(), 'codex-session-export-selected-'));
  t.after(async () => { await fixture.cleanup(); await rm(output, { recursive: true, force: true }); });
  const result = await exportSessions([ACTIVE_ID, ARCHIVED_ID, ACTIVE_ID], {
    codexHome: fixture.home,
    format: 'markdown',
    output,
  });
  assert.equal(result.count, 2);
  const manifest = JSON.parse(await readFile(result.manifest, 'utf8'));
  assert.deepEqual(manifest.sessions.map((session) => session.id), [ACTIVE_ID, ARCHIVED_ID]);
  assert.equal(manifest.includesArchived, true);
});
