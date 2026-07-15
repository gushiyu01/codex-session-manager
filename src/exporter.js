import path from 'node:path';
import { mkdir, stat, writeFile, copyFile } from 'node:fs/promises';
import { readRolloutBuffer, readRawJsonl } from './jsonl.js';
import {
  discoverSessions,
  filterSessions,
  loadSession,
  resolveSession,
} from './session-service.js';
import { publicSession } from './format.js';

function safeName(value) {
  return String(value).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/\s+/g, '-').slice(0, 120);
}

function extensionFor(format, rolloutPath) {
  if (format === 'markdown' || format === 'md') return '.md';
  if (format === 'json') return '.json';
  if (format === 'jsonl') return '.jsonl';
  if (format === 'raw') return rolloutPath?.endsWith('.jsonl.zst') ? '.jsonl.zst' : '.jsonl';
  throw new Error(`Unsupported export format: ${format}`);
}

function visibleMessages(messages, includeInternal) {
  return messages.filter((message) => includeInternal || message.role === 'user' || message.role === 'assistant');
}

function markdownFor(session, content, includeInternal) {
  const messages = visibleMessages(content.messages, includeInternal);
  const lines = [
    `# ${session.title || session.id}`,
    '',
    `- **Session ID:** \`${session.id}\``,
    `- **Status:** ${session.status}`,
    `- **Created:** ${session.createdAt || '-'}`,
    `- **Updated:** ${session.updatedAt || '-'}`,
    `- **CWD:** \`${session.cwd || '-'}\``,
    `- **Source:** ${session.source || '-'}`,
    `- **Rollout:** \`${session.rolloutPath || '-'}\``,
    '',
    '## Conversation',
    '',
  ];
  for (const message of messages) {
    lines.push(`### ${String(message.role).toUpperCase()}${message.timestamp ? ` ? ${message.timestamp}` : ''}`);
    lines.push('');
    lines.push(message.text);
    lines.push('');
  }
  return `${lines.join('\n')}\n`;
}

async function isDirectory(candidate) {
  try { return (await stat(candidate)).isDirectory(); }
  catch { return false; }
}

async function destinationFor(session, options, multiple) {
  const format = options.format || 'markdown';
  const extension = extensionFor(format, session.rolloutPath);
  const defaultDirectory = path.resolve(options.cwd || process.cwd(), 'codex-session-exports');
  const requested = options.output ? path.resolve(options.output) : defaultDirectory;
  if (multiple || !options.output || await isDirectory(requested) || !path.extname(requested)) {
    await mkdir(requested, { recursive: true });
    return path.join(requested, `${safeName(session.id)}${extension}`);
  }
  await mkdir(path.dirname(requested), { recursive: true });
  return requested;
}

async function exportOne(session, options, multiple) {
  if (!session.rolloutPath || !session.fileExists) {
    throw new Error(`Cannot export ${session.id}: rollout file is missing`);
  }
  const format = options.format || 'markdown';
  const destination = await destinationFor(session, options, multiple);
  if (format === 'raw') {
    await copyFile(session.rolloutPath, destination);
    return destination;
  }
  if (format === 'jsonl') {
    await writeFile(destination, await readRawJsonl(session.rolloutPath), 'utf8');
    return destination;
  }
  const content = await loadSession(session, { includeRecords: Boolean(options.includeInternal) });
  if (format === 'markdown' || format === 'md') {
    await writeFile(destination, markdownFor(session, content, Boolean(options.includeInternal)), 'utf8');
    return destination;
  }
  if (format === 'json') {
    const output = {
      session: publicSession(session),
      messages: visibleMessages(content.messages, Boolean(options.includeInternal)),
      recordCount: content.recordCount,
      malformedLines: content.malformedLines,
      ...(options.includeInternal ? { records: content.records } : {}),
    };
    await writeFile(destination, `${JSON.stringify(output, null, 2)}\n`, 'utf8');
    return destination;
  }
  throw new Error(`Unsupported export format: ${format}`);
}

export async function exportSessions(selector, options = {}) {
  const sessions = options.sessions || await discoverSessions(options);
  let selected;
  if (selector === 'all') {
    selected = filterSessions(sessions, {
      status: options.status || 'all',
      search: options.search,
    });
  } else if (Array.isArray(selector)) {
    const unique = [...new Set(selector.map((value) => String(value).trim()).filter(Boolean))];
    selected = unique.map((value) => resolveSession(sessions, value));
  } else {
    selected = [resolveSession(sessions, selector)];
  }
  if (!selected.length) throw new Error('No sessions matched the export filters');

  const multiple = selected.length > 1 || selector === 'all' || Array.isArray(selector);
  if (multiple && options.output && path.extname(path.resolve(options.output))) {
    throw new Error('Batch export --output must be a directory');
  }

  const files = [];
  for (const session of selected) {
    files.push(await exportOne(session, options, multiple));
  }

  let manifest;
  if (multiple) {
    const directory = options.output
      ? path.resolve(options.output)
      : path.resolve(options.cwd || process.cwd(), 'codex-session-exports');
    await mkdir(directory, { recursive: true });
    manifest = path.join(directory, 'manifest.json');
    await writeFile(manifest, `${JSON.stringify({
      exportedAt: new Date().toISOString(),
      format: options.format || 'markdown',
      count: selected.length,
      includesArchived: selected.some((session) => session.status === 'archived'),
      sessions: selected.map(publicSession),
      files: files.map((file) => path.basename(file)),
    }, null, 2)}\n`, 'utf8');
  }

  return { count: files.length, files, manifest };
}

export async function rawExportBuffer(filePath) {
  return readRolloutBuffer(filePath, { decompress: false });
}
