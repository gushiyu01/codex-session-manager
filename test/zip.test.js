import test from 'node:test';
import assert from 'node:assert/strict';
import { createZip } from '../src/zip.js';

function entryNames(buffer) {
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

test('creates a valid store-only ZIP with UTF-8 entry names', () => {
  const archive = createZip([
    { name: 'session.md', data: '# Session\n' },
    { name: 'manifest.json', data: '{"count":1}\n' },
  ], { date: new Date('2026-07-15T10:00:00Z') });
  assert.equal(archive.readUInt32LE(0), 0x04034b50);
  assert.deepEqual(entryNames(archive), ['session.md', 'manifest.json']);
  assert.match(archive.toString('utf8'), /Session/);
});
