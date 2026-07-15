import path from 'node:path';
import {
  access,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
  copyFile,
  unlink,
  utimes,
} from 'node:fs/promises';
import {
  assertSessionPath,
  findRolloutFiles,
  findStateDatabase,
  isPathInside,
  normalizeNativePath,
  resolveCodexHome,
  statusFromPath,
} from './paths.js';
import { readSessionContent, readSessionSummary } from './jsonl.js';
import {
  deleteThread,
  readThreads,
  restoreThread,
  updateThreadArchiveState,
} from './sqlite-store.js';

const INDEX_FILE = 'session_index.jsonl';
const TRASH_DIR = 'session-manager-trash';

function epochToIso(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && !/^\d+$/.test(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.valueOf()) ? value : parsed.toISOString();
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return undefined;
  const milliseconds = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
  return new Date(milliseconds).toISOString();
}

function comparablePath(value) {
  const normalized = path.resolve(normalizeNativePath(value));
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function pathExists(candidate) {
  if (!candidate) return false;
  try {
    await access(candidate);
    return true;
  } catch {
    return false;
  }
}

async function readIndex(codexHome) {
  const filePath = path.join(codexHome, INDEX_FILE);
  let text = '';
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { records.push(JSON.parse(line)); } catch {}
  }
  return { filePath, text, records };
}

async function replaceTextFile(filePath, text) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temporary = `${filePath}.tmp-${token}`;
  const backup = `${filePath}.bak-${token}`;
  await writeFile(temporary, text, 'utf8');
  const hadOriginal = await pathExists(filePath);
  try {
    if (hadOriginal) await rename(filePath, backup);
    await rename(temporary, filePath);
    if (hadOriginal) await rm(backup, { force: true });
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    if (hadOriginal && await pathExists(backup) && !await pathExists(filePath)) {
      await rename(backup, filePath).catch(() => {});
    }
    throw error;
  }
}

async function removeIndexEntry(codexHome, id) {
  const state = await readIndex(codexHome);
  const kept = [];
  let removed;
  for (const line of state.text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const record = JSON.parse(line);
      if (record?.id === id) {
        removed ??= record;
        continue;
      }
    } catch {}
    kept.push(line);
  }
  if (removed) {
    await replaceTextFile(state.filePath, kept.length ? `${kept.join('\n')}\n` : '');
  }
  return { ...state, removed };
}

async function restoreIndexText(indexState) {
  if (!indexState) return;
  await replaceTextFile(indexState.filePath, indexState.text);
}

async function appendIndexEntry(codexHome, record) {
  if (!record) return;
  const state = await readIndex(codexHome);
  if (state.records.some((item) => item?.id === record.id)) return;
  const prefix = state.text && !state.text.endsWith('\n') ? `${state.text}\n` : state.text;
  await replaceTextFile(state.filePath, `${prefix}${JSON.stringify(record)}\n`);
}

async function moveFile(source, destination) {
  await mkdir(path.dirname(destination), { recursive: true });
  try {
    await rename(source, destination);
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    await copyFile(source, destination);
    await unlink(source);
  }
}

function requestError(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function rolloutDateParts(fileName) {
  const match = /^rollout-(\d{4})-(\d{2})-(\d{2})T/.exec(fileName);
  if (!match) return undefined;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return { year: match[1], month: match[2], day: match[3] };
}

function archiveDestination(codexHome, session, targetStatus) {
  const fileName = path.basename(session.rolloutPath);
  if (!session.id || session.id.startsWith('unknown:') || !fileName.includes(session.id)) {
    throw requestError(`Rollout filename does not match session ${session.id}`);
  }
  if (targetStatus === 'archived') {
    return assertSessionPath(codexHome, path.join(codexHome, 'archived_sessions', fileName));
  }
  const parts = rolloutDateParts(fileName);
  if (!parts) throw requestError(`Rollout filename is missing a valid timestamp: ${fileName}`);
  return assertSessionPath(
    codexHome,
    path.join(codexHome, 'sessions', parts.year, parts.month, parts.day, fileName),
  );
}

function definePrivate(target, name, value) {
  Object.defineProperty(target, name, {
    configurable: false,
    enumerable: false,
    writable: false,
    value,
  });
}

function makeSessionFromRow(codexHome, row, indexRecord) {
  const rolloutPath = row.rollout_path ? path.resolve(normalizeNativePath(row.rollout_path)) : undefined;
  const session = {
    id: row.id,
    title: row.title || indexRecord?.thread_name || row.first_user_message || '(untitled)',
    status: Number(row.archived) === 1 ? 'archived' : 'active',
    createdAt: epochToIso(row.created_at_ms ?? row.created_at),
    updatedAt: epochToIso(row.updated_at_ms ?? row.updated_at),
    archivedAt: epochToIso(row.archived_at),
    cwd: normalizeNativePath(row.cwd),
    source: row.source,
    threadSource: row.thread_source,
    modelProvider: row.model_provider,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    cliVersion: row.cli_version,
    tokensUsed: Number(row.tokens_used || 0),
    firstUserMessage: row.first_user_message,
    preview: row.preview,
    rolloutPath,
    fileExists: false,
    fileSize: 0,
    malformedLines: 0,
    metadataSource: 'sqlite',
  };
  if (rolloutPath && statusFromPath(codexHome, rolloutPath) !== 'unknown') {
    session.status = statusFromPath(codexHome, rolloutPath);
  }
  definePrivate(session, '_dbRow', row);
  definePrivate(session, '_indexRecord', indexRecord);
  return session;
}

function makeSessionFromFile(codexHome, file, indexRecord) {
  const session = {
    id: file.summary.id,
    title: indexRecord?.thread_name || '(untitled)',
    status: statusFromPath(codexHome, file.path),
    createdAt: epochToIso(file.summary.createdAt),
    updatedAt: epochToIso(file.mtimeMs),
    cwd: normalizeNativePath(file.summary.cwd),
    source: file.summary.source,
    threadSource: file.summary.threadSource,
    modelProvider: file.summary.modelProvider,
    cliVersion: file.summary.cliVersion,
    git: file.summary.git,
    rolloutPath: file.path,
    fileExists: true,
    fileSize: file.size,
    malformedLines: file.summary.malformedLines || 0,
    metadataSource: 'rollout',
  };
  definePrivate(session, '_indexRecord', indexRecord);
  return session;
}

function mergeFile(session, file, codexHome) {
  if (!file) return session;
  session.rolloutPath = file.path;
  session.fileExists = true;
  session.fileSize = file.size;
  session.malformedLines = file.summary.malformedLines || 0;
  session.status = statusFromPath(codexHome, file.path) === 'unknown'
    ? session.status
    : statusFromPath(codexHome, file.path);
  session.createdAt ||= epochToIso(file.summary.createdAt);
  session.updatedAt ||= epochToIso(file.mtimeMs);
  session.cwd ||= normalizeNativePath(file.summary.cwd);
  session.source ||= file.summary.source;
  session.threadSource ||= file.summary.threadSource;
  session.modelProvider ||= file.summary.modelProvider;
  session.cliVersion ||= file.summary.cliVersion;
  session.git ||= file.summary.git;
  session.metadataSource = 'sqlite+rollout';
  return session;
}

export async function discoverSessions(options = {}) {
  const codexHome = resolveCodexHome(options.codexHome);
  const [rolloutPaths, stateDb, indexState] = await Promise.all([
    findRolloutFiles(codexHome),
    findStateDatabase(codexHome),
    readIndex(codexHome),
  ]);
  const indexById = new Map(indexState.records.filter((item) => item?.id).map((item) => [item.id, item]));

  const files = [];
  for (const filePath of rolloutPaths) {
    try {
      const [summary, info] = await Promise.all([readSessionSummary(filePath), stat(filePath)]);
      files.push({ path: path.resolve(filePath), summary, size: info.size, mtimeMs: info.mtimeMs });
    } catch (error) {
      files.push({
        path: path.resolve(filePath),
        summary: { id: undefined, malformedLines: 1 },
        size: 0,
        mtimeMs: 0,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const filesById = new Map();
  const filesByPath = new Map();
  for (const file of files) {
    filesByPath.set(comparablePath(file.path), file);
    if (file.summary.id) {
      const current = filesById.get(file.summary.id);
      if (!current || file.mtimeMs > current.mtimeMs) filesById.set(file.summary.id, file);
    }
  }

  let rows = [];
  let databaseError;
  if (stateDb) {
    try { rows = readThreads(stateDb); }
    catch (error) { databaseError = error instanceof Error ? error.message : String(error); }
  }

  const sessions = [];
  const consumedFiles = new Set();
  for (const row of rows) {
    const indexRecord = indexById.get(row.id);
    const session = makeSessionFromRow(codexHome, row, indexRecord);
    const byPath = row.rollout_path ? filesByPath.get(comparablePath(row.rollout_path)) : undefined;
    const file = byPath || filesById.get(row.id);
    if (file) {
      mergeFile(session, file, codexHome);
      consumedFiles.add(file.path);
    } else {
      session.fileExists = Boolean(session.rolloutPath && await pathExists(session.rolloutPath));
      session.missingFile = !session.fileExists;
    }
    sessions.push(session);
  }

  for (const file of files) {
    if (consumedFiles.has(file.path)) continue;
    const indexRecord = file.summary.id ? indexById.get(file.summary.id) : undefined;
    const session = makeSessionFromFile(codexHome, file, indexRecord);
    if (!session.id) session.id = `unknown:${path.basename(file.path)}`;
    if (file.error) session.fileError = file.error;
    sessions.push(session);
  }

  sessions.sort((a, b) => {
    const left = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
    const right = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
    return right - left || String(a.id).localeCompare(String(b.id));
  });

  definePrivate(sessions, '_context', { codexHome, stateDb, databaseError });
  return sessions;
}

export function filterSessions(sessions, options = {}) {
  const status = options.status || 'all';
  const search = options.search?.trim().toLowerCase();
  let output = sessions.filter((session) => status === 'all' || session.status === status);
  if (search) {
    output = output.filter((session) => [
      session.id,
      session.title,
      session.cwd,
      session.firstUserMessage,
      session.preview,
    ].some((value) => String(value || '').toLowerCase().includes(search)));
  }
  if (Number.isFinite(options.limit) && options.limit >= 0) output = output.slice(0, options.limit);
  return output;
}

export function resolveSession(sessions, selector) {
  if (!selector) throw new Error('A session id or unique id prefix is required');
  const exact = sessions.filter((session) => session.id === selector);
  if (exact.length === 1) return exact[0];
  const byPrefix = sessions.filter((session) => String(session.id).startsWith(selector));
  if (byPrefix.length === 1) return byPrefix[0];
  if (byPrefix.length > 1) {
    throw new Error(`Session selector "${selector}" is ambiguous (${byPrefix.length} matches)`);
  }
  throw new Error(`Session not found: ${selector}`);
}

export async function loadSession(session, options = {}) {
  if (!session.rolloutPath || !session.fileExists) {
    throw new Error(`Session ${session.id} has no readable rollout file`);
  }
  return readSessionContent(session.rolloutPath, options);
}

async function setSessionArchiveStatus(selector, targetStatus, options = {}) {
  const sessions = options.sessions || await discoverSessions(options);
  const codexHome = sessions._context?.codexHome || resolveCodexHome(options.codexHome);
  const stateDb = sessions._context?.stateDb || await findStateDatabase(codexHome);
  const session = resolveSession(sessions, selector);
  if (session.status === targetStatus) {
    throw requestError(
      targetStatus === 'archived'
        ? `Session ${session.id} is already archived`
        : `Session ${session.id} is already active`,
      409,
    );
  }
  if (!session.rolloutPath || !session.fileExists) {
    throw requestError(`Session ${session.id} has no readable rollout file`, 404);
  }

  const source = assertSessionPath(codexHome, session.rolloutPath);
  const sourceStatus = statusFromPath(codexHome, source);
  if (sourceStatus !== session.status) {
    throw requestError(`Session ${session.id} has an inconsistent rollout location`, 409);
  }
  const destination = archiveDestination(codexHome, session, targetStatus);
  if (await pathExists(destination)) {
    throw requestError(`Cannot change archive status because rollout already exists: ${destination}`, 409);
  }

  const originalInfo = await stat(source);
  let moved = false;
  try {
    await moveFile(source, destination);
    moved = true;
    if (targetStatus === 'active') {
      await utimes(destination, originalInfo.atime, new Date());
    }
    const movedInfo = await stat(destination);
    const archivedAt = targetStatus === 'archived' ? Math.floor(Date.now() / 1000) : null;
    if (stateDb) {
      updateThreadArchiveState(stateDb, session.id, {
        rollout_path: destination,
        archived: targetStatus === 'archived' ? 1 : 0,
        archived_at: archivedAt,
        updated_at: Math.floor(movedInfo.mtimeMs / 1000),
        updated_at_ms: Math.floor(movedInfo.mtimeMs),
      });
    }
    return {
      id: session.id,
      title: session.title,
      previousStatus: session.status,
      status: targetStatus,
      archivedAt: archivedAt === null ? null : new Date(archivedAt * 1000).toISOString(),
      rolloutPath: destination,
    };
  } catch (error) {
    if (moved) {
      await moveFile(destination, source).catch(() => {});
      if (await pathExists(source)) {
        await utimes(source, originalInfo.atime, originalInfo.mtime).catch(() => {});
      }
    }
    throw error;
  }
}

export async function archiveSession(selector, options = {}) {
  return setSessionArchiveStatus(selector, 'archived', options);
}

export async function unarchiveSession(selector, options = {}) {
  return setSessionArchiveStatus(selector, 'active', options);
}

export async function deleteSession(selector, options = {}) {
  const sessions = options.sessions || await discoverSessions(options);
  const context = sessions._context || {
    codexHome: resolveCodexHome(options.codexHome),
    stateDb: await findStateDatabase(resolveCodexHome(options.codexHome)),
  };
  const session = resolveSession(sessions, selector);
  const codexHome = context.codexHome;
  const filePath = session.rolloutPath ? assertSessionPath(codexHome, session.rolloutPath) : undefined;

  if (options.dryRun) {
    return {
      dryRun: true,
      id: session.id,
      status: session.status,
      rolloutPath: filePath,
      databasePath: context.stateDb,
      permanent: Boolean(options.permanent),
    };
  }

  const trashRoot = path.join(codexHome, TRASH_DIR);
  const stamp = new Date().toISOString().replace(/[-:.]/g, '');
  const entryName = `${stamp}-${session.id}`;
  const entryPath = path.join(trashRoot, entryName);
  if (!isPathInside(trashRoot, entryPath)) throw new Error('Unsafe trash path');
  await mkdir(entryPath, { recursive: true });

  const dbRow = session._dbRow;
  const manifest = {
    version: 1,
    phase: 'prepared',
    deletedAt: new Date().toISOString(),
    id: session.id,
    title: session.title,
    status: session.status,
    originalRelativePath: filePath ? path.relative(codexHome, filePath) : undefined,
    storedFile: filePath ? path.basename(filePath) : undefined,
    stateDatabase: context.stateDb ? path.basename(context.stateDb) : undefined,
    dbRow,
    indexRecord: session._indexRecord,
  };
  const manifestPath = path.join(entryPath, 'manifest.json');
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  let moved = false;
  let indexState;
  let deletedDbRow;
  try {
    if (filePath && await pathExists(filePath)) {
      await moveFile(filePath, path.join(entryPath, manifest.storedFile));
      moved = true;
    }
    indexState = await removeIndexEntry(codexHome, session.id);
    if (context.stateDb) deletedDbRow = deleteThread(context.stateDb, session.id);
    manifest.dbRow ||= deletedDbRow;
    manifest.indexRecord ||= indexState.removed;
    manifest.phase = 'deleted';
    await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  } catch (error) {
    if (deletedDbRow && context.stateDb) {
      try { restoreThread(context.stateDb, deletedDbRow); } catch {}
    }
    if (indexState) await restoreIndexText(indexState).catch(() => {});
    if (moved && filePath) {
      await moveFile(path.join(entryPath, manifest.storedFile), filePath).catch(() => {});
    }
    await rm(entryPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }

  if (options.permanent) {
    if (!isPathInside(trashRoot, entryPath)) throw new Error('Unsafe permanent-delete path');
    await rm(entryPath, { recursive: true, force: true });
  }

  return {
    id: session.id,
    title: session.title,
    status: session.status,
    permanent: Boolean(options.permanent),
    trashEntry: options.permanent ? undefined : entryName,
  };
}

export async function listTrash(options = {}) {
  const codexHome = resolveCodexHome(options.codexHome);
  const trashRoot = path.join(codexHome, TRASH_DIR);
  let entries;
  try {
    entries = await readdir(trashRoot, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const output = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const entryPath = path.join(trashRoot, entry.name);
    try {
      const manifest = JSON.parse(await readFile(path.join(entryPath, 'manifest.json'), 'utf8'));
      const item = { entry: entry.name, ...manifest };
      definePrivate(item, '_entryPath', entryPath);
      output.push(item);
    } catch {}
  }
  output.sort((a, b) => String(b.deletedAt).localeCompare(String(a.deletedAt)));
  definePrivate(output, '_context', { codexHome, trashRoot });
  return output;
}

function resolveTrashEntry(entries, selector) {
  const matches = entries.filter((entry) => (
    entry.entry === selector
    || entry.id === selector
    || entry.entry.startsWith(selector)
    || String(entry.id).startsWith(selector)
  ));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`Trash selector "${selector}" is ambiguous (${matches.length} matches)`);
  throw new Error(`Trash entry not found: ${selector}`);
}

export async function restoreSession(selector, options = {}) {
  const entries = options.entries || await listTrash(options);
  const context = entries._context || {
    codexHome: resolveCodexHome(options.codexHome),
    trashRoot: path.join(resolveCodexHome(options.codexHome), TRASH_DIR),
  };
  const entry = resolveTrashEntry(entries, selector);
  const entryPath = entry._entryPath || path.join(context.trashRoot, entry.entry);
  if (!isPathInside(context.trashRoot, entryPath)) throw new Error('Unsafe trash entry path');

  const destination = entry.originalRelativePath
    ? assertSessionPath(context.codexHome, path.resolve(context.codexHome, entry.originalRelativePath))
    : undefined;
  if (destination && await pathExists(destination)) throw new Error(`Cannot restore because rollout already exists: ${destination}`);

  const stateDb = entry.stateDatabase
    ? path.join(context.codexHome, entry.stateDatabase)
    : await findStateDatabase(context.codexHome);
  let moved = false;
  let indexAdded = false;
  try {
    if (destination && entry.storedFile) {
      const stored = path.join(entryPath, entry.storedFile);
      if (!await pathExists(stored)) throw new Error(`Trash rollout file is missing: ${stored}`);
      await moveFile(stored, destination);
      moved = true;
    }
    if (entry.indexRecord) {
      await appendIndexEntry(context.codexHome, entry.indexRecord);
      indexAdded = true;
    }
    if (stateDb && entry.dbRow) {
      const row = {
        ...entry.dbRow,
        rollout_path: destination || entry.dbRow.rollout_path,
        archived: entry.status === 'archived' ? 1 : 0,
      };
      restoreThread(stateDb, row);
    }
  } catch (error) {
    if (indexAdded) await removeIndexEntry(context.codexHome, entry.id).catch(() => {});
    if (moved && destination) {
      await moveFile(destination, path.join(entryPath, entry.storedFile)).catch(() => {});
    }
    throw error;
  }

  await rm(entryPath, { recursive: true, force: true });
  return { id: entry.id, title: entry.title, status: entry.status, restoredPath: destination };
}

export async function emptyTrash(options = {}) {
  const codexHome = resolveCodexHome(options.codexHome);
  const trashRoot = path.join(codexHome, TRASH_DIR);
  if (!isPathInside(codexHome, trashRoot)) throw new Error('Unsafe trash root');
  const entries = await listTrash({ codexHome });
  await rm(trashRoot, { recursive: true, force: true });
  return { removed: entries.length };
}

export const internal = {
  INDEX_FILE,
  TRASH_DIR,
  readIndex,
  replaceTextFile,
};
