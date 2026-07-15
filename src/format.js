import path from 'node:path';

function crop(value, width) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (text.length <= width) return text;
  return `${text.slice(0, Math.max(1, width - 1))}?`;
}

function pad(value, width) {
  const text = crop(value, width);
  return text + ' '.repeat(Math.max(0, width - text.length));
}

export function formatBytes(value) {
  const bytes = Number(value || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function publicSession(session) {
  return {
    id: session.id,
    title: session.title,
    status: session.status,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    archivedAt: session.archivedAt,
    cwd: session.cwd,
    source: session.source,
    threadSource: session.threadSource,
    modelProvider: session.modelProvider,
    model: session.model,
    reasoningEffort: session.reasoningEffort,
    cliVersion: session.cliVersion,
    tokensUsed: session.tokensUsed,
    firstUserMessage: session.firstUserMessage,
    preview: session.preview,
    rolloutPath: session.rolloutPath,
    fileExists: session.fileExists,
    fileSize: session.fileSize,
    malformedLines: session.malformedLines,
    missingFile: session.missingFile,
    fileError: session.fileError,
    metadataSource: session.metadataSource,
  };
}

export function formatSessionTable(sessions) {
  if (!sessions.length) return 'No Codex sessions found.\n';
  const widths = { status: 9, updated: 19, id: 12, title: 42, cwd: 38, size: 10 };
  const header = [
    pad('STATUS', widths.status),
    pad('UPDATED', widths.updated),
    pad('ID', widths.id),
    pad('TITLE', widths.title),
    pad('CWD', widths.cwd),
    pad('SIZE', widths.size),
  ].join('  ');
  const rows = sessions.map((session) => [
    pad(session.status, widths.status),
    pad(session.updatedAt ? session.updatedAt.replace('T', ' ').slice(0, 19) : '-', widths.updated),
    pad(String(session.id).slice(0, 12), widths.id),
    pad(session.title || '(untitled)', widths.title),
    pad(session.cwd || '-', widths.cwd),
    pad(session.fileExists ? formatBytes(session.fileSize) : 'missing', widths.size),
  ].join('  '));
  return `${header}\n${'-'.repeat(header.length)}\n${rows.join('\n')}\n`;
}

export function formatSessionDetail(session, content, { includeInternal = false } = {}) {
  const metadata = [
    ['ID', session.id],
    ['Title', session.title],
    ['Status', session.status],
    ['Created', session.createdAt],
    ['Updated', session.updatedAt],
    ['CWD', session.cwd],
    ['Source', session.source],
    ['Model', session.model || session.modelProvider],
    ['Tokens', session.tokensUsed],
    ['Rollout', session.rolloutPath],
    ['Records', content.recordCount],
  ].filter(([, value]) => value !== undefined && value !== null && value !== '');
  const visibleMessages = content.messages.filter((message) => (
    includeInternal || message.role === 'user' || message.role === 'assistant'
  ));
  const sections = visibleMessages.map((message, index) => {
    const timestamp = message.timestamp ? ` ? ${message.timestamp}` : '';
    return `\n[${index + 1}] ${String(message.role).toUpperCase()}${timestamp}\n${message.text}\n`;
  });
  return `${metadata.map(([key, value]) => `${key}: ${value}`).join('\n')}\n\nConversation (${visibleMessages.length} messages)\n${'='.repeat(32)}${sections.join('')}`;
}

export function formatTrashTable(entries) {
  if (!entries.length) return 'Codex session trash is empty.\n';
  const widths = { deleted: 19, id: 12, status: 9, title: 48 };
  const header = [
    pad('DELETED', widths.deleted),
    pad('ID', widths.id),
    pad('STATUS', widths.status),
    pad('TITLE', widths.title),
  ].join('  ');
  const rows = entries.map((entry) => [
    pad(String(entry.deletedAt || '').replace('T', ' ').slice(0, 19), widths.deleted),
    pad(String(entry.id || '').slice(0, 12), widths.id),
    pad(entry.status || '-', widths.status),
    pad(entry.title || '(untitled)', widths.title),
  ].join('  '));
  return `${header}\n${'-'.repeat(header.length)}\n${rows.join('\n')}\n`;
}

export function displayPath(value) {
  return value ? path.resolve(value) : value;
}
