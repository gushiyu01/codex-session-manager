import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import os from 'node:os';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { ACTIVE_ID, createFixture } from './fixtures.js';

const execFileAsync = promisify(execFile);
const bin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'codex-session-manager.js');
async function run(args) { return execFileAsync(process.execPath, [bin, ...args], { encoding: 'utf8', env: { ...process.env } }); }

test('CLI exposes help and version', async () => {
  const help = await run(['--help']);
  assert.match(help.stdout, /manage local Codex sessions/);
  assert.match(help.stdout, /archive <id\|prefix>/);
  assert.match(help.stdout, /unarchive <id\|prefix>/);
  const version = await run(['--version']);
  assert.match(version.stdout, /^0\.1\.0/);
});

test('CLI lists both statuses and shows content as JSON', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  const listed = await run(['list', '--json', '--codex-home', fixture.home]);
  const sessions = JSON.parse(listed.stdout);
  assert.equal(sessions.length, 2);
  assert.deepEqual(new Set(sessions.map((session) => session.status)), new Set(['active', 'archived']));
  const shown = await run(['show', ACTIVE_ID.slice(0, 8), '--json', '--codex-home', fixture.home]);
  const detail = JSON.parse(shown.stdout);
  assert.equal(detail.session.id, ACTIVE_ID);
  assert.deepEqual(detail.messages.map((message) => message.role), ['user', 'assistant']);
});

test('CLI archives and unarchives a session', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);

  const archived = JSON.parse((await run([
    'archive', ACTIVE_ID.slice(0, 8), '--json', '--codex-home', fixture.home,
  ])).stdout);
  assert.equal(archived.status, 'archived');
  await assert.rejects(access(fixture.activePath));
  await access(archived.rolloutPath);

  const unarchived = JSON.parse((await run([
    'unarchive', ACTIVE_ID.slice(0, 8), '--json', '--codex-home', fixture.home,
  ])).stdout);
  assert.equal(unarchived.status, 'active');
  assert.equal(unarchived.rolloutPath, fixture.activePath);
  await access(fixture.activePath);
});

test('CLI refuses non-interactive deletion without --yes', async (t) => {
  const fixture = await createFixture();
  t.after(fixture.cleanup);
  await assert.rejects(run(['delete', ACTIVE_ID, '--codex-home', fixture.home]), /Deletion cancelled.*--yes/);
});


test('CLI end-to-end export, delete, trash and restore flow', async (t) => {
  const fixture = await createFixture();
  const output = await mkdtemp(path.join(os.tmpdir(), 'codex-session-cli-export-'));
  t.after(async () => { await fixture.cleanup(); await rm(output, { recursive: true, force: true }); });

  const exported = await run(['export', 'all', '--format', 'jsonl', '--output', output, '--json', '--codex-home', fixture.home]);
  assert.equal(JSON.parse(exported.stdout).count, 2);

  const deleted = await run(['delete', ACTIVE_ID.slice(0, 8), '--yes', '--json', '--codex-home', fixture.home]);
  assert.equal(JSON.parse(deleted.stdout).id, ACTIVE_ID);
  await assert.rejects(access(fixture.activePath));

  const trash = await run(['trash', 'list', '--json', '--codex-home', fixture.home]);
  assert.equal(JSON.parse(trash.stdout).length, 1);

  const restored = await run(['trash', 'restore', ACTIVE_ID.slice(0, 8), '--json', '--codex-home', fixture.home]);
  assert.equal(JSON.parse(restored.stdout).id, ACTIVE_ID);
  await access(fixture.activePath);
});
