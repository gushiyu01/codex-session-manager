import test from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { ACTIVE_ID, ARCHIVED_ID, createFixture } from './fixtures.js';
import { startWebServer } from '../src/web-server.js';

function cookieFrom(response) {
  return response.headers.get('set-cookie')?.split(';', 1)[0];
}

async function json(response) {
  const body = await response.json();
  if (!response.ok) throw new Error(`${response.status}: ${JSON.stringify(body)}`);
  return body;
}

function zipEntryNames(buffer) {
  const endOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.notEqual(endOffset, -1);
  const count = buffer.readUInt16LE(endOffset + 10);
  let offset = buffer.readUInt32LE(endOffset + 16);
  const names = [];
  for (let index = 0; index < count; index += 1) {
    assert.equal(buffer.readUInt32LE(offset), 0x02014b50);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    names.push(buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8'));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return names;
}

test('web server serves the app and protects session APIs', async (t) => {
  const fixture = await createFixture();
  const app = await startWebServer({
    codexHome: fixture.home,
    host: '127.0.0.1',
    port: 0,
    open: false,
    logger: { log() {}, error() {} },
  });
  t.after(async () => {
    await app.close();
    await fixture.cleanup();
  });

  const unauthorized = await fetch(`${app.url}/api/health`);
  assert.equal(unauthorized.status, 401);

  const page = await fetch(app.url);
  assert.equal(page.status, 200);
  const pageBody = await page.text();
  assert.match(pageBody, /Codex Session Manager/i);
  assert.match(pageBody, /id="focus-button"/);
  assert.match(pageBody, /id="archive-button"/);
  assert.match(pageBody, /id="batch-export-selected"/);
  assert.match(pageBody, /id="batch-export-filter"/);
  assert.match(pageBody, /放大正文/);
  assert.match(pageBody, /id="delete-button"[\s\S]*id="focus-button"[\s\S]*<\/div>\s*<\/div>\s*<dl class="metadata-grid"/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const cookie = cookieFrom(page);
  assert.ok(cookie?.startsWith('codex_session_manager='));

  const styles = await fetch(`${app.url}/styles.css`);
  assert.equal(styles.status, 200);
  assert.match(styles.headers.get('content-type'), /text\/css/);
  assert.equal(styles.headers.get('cache-control'), 'no-store');
  const stylesBody = await styles.text();
  assert.match(stylesBody, /\[hidden\]\s*\{\s*display:\s*none\s*!important\s*\}/);
  assert.match(stylesBody, /\.workspace\.is-reading-focus/);
  assert.match(stylesBody, /\.session-list\{[^}]*overflow-y:scroll[^}]*scrollbar-gutter:stable/);
  assert.match(stylesBody, /\.session-detail\{[^}]*overflow-y:scroll[^}]*scrollbar-gutter:stable/);
  assert.match(stylesBody, /\.detail-title-copy h2\{white-space:nowrap;overflow:hidden;text-overflow:ellipsis\}/);

  const headers = { Cookie: cookie };
  const health = await json(await fetch(`${app.url}/api/health`, { headers }));
  assert.equal(health.ok, true);
  assert.equal(health.counts.active, 1);
  assert.equal(health.counts.archived, 1);

  const listed = await json(await fetch(`${app.url}/api/sessions?status=all`, { headers }));
  assert.equal(listed.sessions.length, 2);
  assert.deepEqual(new Set(listed.sessions.map((session) => session.status)), new Set(['active', 'archived']));

  const archived = await json(await fetch(`${app.url}/api/sessions/${ARCHIVED_ID}`, { headers }));
  assert.equal(archived.session.id, ARCHIVED_ID);
  assert.equal(archived.messages.at(-1).text, 'Archived successfully');

  const download = await fetch(`${app.url}/api/sessions/${ARCHIVED_ID}/export?format=markdown`, { headers });
  assert.equal(download.status, 200);
  assert.match(download.headers.get('content-disposition'), /attachment/);
  assert.match(await download.text(), /Archived successfully/);

  const forbidden = await fetch(`${app.url}/api/sessions/${ACTIVE_ID}/delete`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ permanent: false }),
  });
  assert.equal(forbidden.status, 403);

  const mutationHeaders = {
    ...headers,
    'Content-Type': 'application/json',
    'X-Codex-Session-Request': 'web',
  };
  const selectedBatchResponse = await fetch(`${app.url}/api/sessions/export-batch`, {
    method: 'POST',
    headers: mutationHeaders,
    body: JSON.stringify({ mode: 'selected', ids: [ACTIVE_ID, ARCHIVED_ID], format: 'markdown' }),
  });
  assert.equal(selectedBatchResponse.status, 200);
  assert.equal(selectedBatchResponse.headers.get('content-type'), 'application/zip');
  assert.match(selectedBatchResponse.headers.get('content-disposition'), /codex-sessions-.+\.zip/);
  const selectedBatch = Buffer.from(await selectedBatchResponse.arrayBuffer());
  assert.deepEqual(new Set(zipEntryNames(selectedBatch)), new Set([`${ACTIVE_ID}.md`, `${ARCHIVED_ID}.md`, 'manifest.json']));

  const filteredBatchResponse = await fetch(`${app.url}/api/sessions/export-batch`, {
    method: 'POST',
    headers: mutationHeaders,
    body: JSON.stringify({ mode: 'filter', status: 'archived', search: '', format: 'json' }),
  });
  assert.equal(filteredBatchResponse.status, 200);
  const filteredBatch = Buffer.from(await filteredBatchResponse.arrayBuffer());
  assert.deepEqual(zipEntryNames(filteredBatch), [`${ARCHIVED_ID}.json`, 'manifest.json']);

  const archivedMutation = await json(await fetch(`${app.url}/api/sessions/${ACTIVE_ID}/archive`, {
    method: 'POST',
    headers: mutationHeaders,
  }));
  assert.equal(archivedMutation.status, 'archived');
  await assert.rejects(access(fixture.activePath));
  await access(archivedMutation.rolloutPath);

  const archivedList = await json(await fetch(`${app.url}/api/sessions?status=archived`, { headers }));
  assert.ok(archivedList.sessions.some((session) => session.id === ACTIVE_ID));

  const unarchivedMutation = await json(await fetch(`${app.url}/api/sessions/${ACTIVE_ID}/unarchive`, {
    method: 'POST',
    headers: mutationHeaders,
  }));
  assert.equal(unarchivedMutation.status, 'active');
  assert.equal(unarchivedMutation.rolloutPath, fixture.activePath);
  await access(fixture.activePath);

  const deleted = await json(await fetch(`${app.url}/api/sessions/${ACTIVE_ID}/delete`, {
    method: 'POST',
    headers: mutationHeaders,
    body: JSON.stringify({ permanent: false }),
  }));
  assert.equal(deleted.id, ACTIVE_ID);
  await assert.rejects(access(fixture.activePath));

  const trash = await json(await fetch(`${app.url}/api/trash`, { headers }));
  assert.equal(trash.entries.length, 1);
  assert.equal(trash.entries[0].id, ACTIVE_ID);

  const restored = await json(await fetch(`${app.url}/api/trash/${ACTIVE_ID}/restore`, {
    method: 'POST',
    headers: mutationHeaders,
  }));
  assert.equal(restored.id, ACTIVE_ID);
  await access(fixture.activePath);

  await json(await fetch(`${app.url}/api/sessions/${ACTIVE_ID}/delete`, {
    method: 'POST',
    headers: mutationHeaders,
    body: JSON.stringify({ permanent: false }),
  }));
  const emptied = await json(await fetch(`${app.url}/api/trash/empty`, {
    method: 'POST',
    headers: mutationHeaders,
  }));
  assert.equal(emptied.removed, 1);
});
