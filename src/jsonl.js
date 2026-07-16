import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { zstdDecompressSync } from 'node:zlib';

const UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export async function readRolloutBuffer(filePath, { decompress = true } = {}) {
  const buffer = await readFile(filePath);
  if (decompress && filePath.endsWith('.zst')) return zstdDecompressSync(buffer);
  return buffer;
}

export async function readRolloutText(filePath) {
  return (await readRolloutBuffer(filePath, { decompress: true })).toString('utf8');
}

export function idFromFilename(filePath) {
  return path.basename(filePath).match(UUID_PATTERN)?.[0];
}

function parseLines(text) {
  const records = [];
  let malformedLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); }
    catch { malformedLines += 1; }
  }
  return { records, malformedLines };
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((item) => typeof item === 'string' ? item : item?.text || item?.input_text || item?.output_text || '').filter(Boolean).join('\n');
}

function withoutFirstEnvironmentContext(messages) {
  const index = messages.findIndex((message) => (
    message.role === 'user'
    && /^\s*<environment_context(?:\s[^>]*)?>[\s\S]*?<\/environment_context>\s*$/i.test(message.text)
  ));
  if (index < 0) return messages;
  return [...messages.slice(0, index), ...messages.slice(index + 1)];
}

export function summarizeRecords(records, filePath) {
  const metaRecord = records.find((record) => record?.type === 'session_meta');
  const payload = metaRecord?.payload || {};
  const id = payload.id || payload.session_id || idFromFilename(filePath);
  return {
    id,
    createdAt: payload.timestamp || metaRecord?.timestamp,
    cwd: payload.cwd,
    source: payload.source,
    threadSource: payload.thread_source,
    modelProvider: payload.model_provider,
    cliVersion: payload.cli_version,
    git: payload.git,
  };
}

export async function readSessionSummary(filePath) {
  const text = await readRolloutText(filePath);
  const { records, malformedLines } = parseLines(text);
  return { ...summarizeRecords(records, filePath), malformedLines };
}

export async function readSessionContent(filePath, { includeRecords = false } = {}) {
  const text = await readRolloutText(filePath);
  const { records, malformedLines } = parseLines(text);
  const responseMessages = [];
  const eventMessages = [];
  for (const record of records) {
    const payload = record?.payload || {};
    if (record?.type === 'response_item' && payload.type === 'message' && payload.role) {
      const textValue = contentText(payload.content);
      if (textValue) responseMessages.push({ role: payload.role, text: textValue, timestamp: record.timestamp });
    }
    if (record?.type === 'event_msg' && (payload.type === 'user_message' || payload.type === 'agent_message')) {
      const textValue = payload.message || contentText(payload.content);
      if (textValue) eventMessages.push({ role: payload.type === 'user_message' ? 'user' : 'assistant', text: textValue, timestamp: record.timestamp });
    }
  }
  const messages = withoutFirstEnvironmentContext(responseMessages.length ? responseMessages : eventMessages);
  return {
    ...summarizeRecords(records, filePath),
    messages,
    malformedLines,
    recordCount: records.length,
    ...(includeRecords ? { records } : {}),
  };
}

export async function readRawJsonl(filePath) {
  return readRolloutText(filePath);
}
