import os from 'node:os';
import path from 'node:path';
import { readdir, stat } from 'node:fs/promises';

export function normalizeNativePath(value) {
  if (!value) return value;
  if (process.platform !== 'win32') return value;
  if (value.startsWith('\\\\?\\UNC\\')) return '\\\\' + value.slice(8);
  if (value.startsWith('\\\\?\\')) return value.slice(4);
  return value;
}

export function resolveCodexHome(explicitHome) {
  const raw = explicitHome || process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  const expanded = raw === '~'
    ? os.homedir()
    : raw.startsWith('~' + path.sep)
      ? path.join(os.homedir(), raw.slice(2))
      : raw;
  return path.resolve(normalizeNativePath(expanded));
}

export function isPathInside(parent, candidate) {
  const relative = path.relative(
    path.resolve(normalizeNativePath(parent)),
    path.resolve(normalizeNativePath(candidate)),
  );
  return relative === '' || (
    !relative.startsWith('..' + path.sep)
    && relative !== '..'
    && !path.isAbsolute(relative)
  );
}

export function assertSessionPath(codexHome, candidate) {
  const normalized = path.resolve(normalizeNativePath(candidate));
  const roots = [
    path.join(codexHome, 'sessions'),
    path.join(codexHome, 'archived_sessions'),
  ];
  if (!roots.some((root) => isPathInside(root, normalized))) {
    throw new Error(`Refusing to modify rollout outside Codex session directories: ${normalized}`);
  }
  return normalized;
}

export function statusFromPath(codexHome, filePath) {
  const normalized = path.resolve(normalizeNativePath(filePath));
  if (isPathInside(path.join(codexHome, 'archived_sessions'), normalized)) return 'archived';
  if (isPathInside(path.join(codexHome, 'sessions'), normalized)) return 'active';
  return 'unknown';
}

export async function findStateDatabase(codexHome) {
  let entries;
  try {
    entries = await readdir(codexHome, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined;
    throw error;
  }

  const candidates = [];
  for (const entry of entries) {
    const match = /^state_(\d+)\.sqlite$/.exec(entry.name);
    if (!entry.isFile() || !match) continue;
    const fullPath = path.join(codexHome, entry.name);
    const info = await stat(fullPath);
    candidates.push({
      path: fullPath,
      generation: Number(match[1]),
      mtimeMs: info.mtimeMs,
    });
  }
  candidates.sort((a, b) => b.generation - a.generation || b.mtimeMs - a.mtimeMs);
  return candidates[0]?.path;
}

async function walk(directory, output) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) await walk(fullPath, output);
    else if (
      entry.isFile()
      && (entry.name.endsWith('.jsonl') || entry.name.endsWith('.jsonl.zst'))
    ) output.push(fullPath);
  }
}

export async function findRolloutFiles(codexHome) {
  const output = [];
  await walk(path.join(codexHome, 'sessions'), output);
  await walk(path.join(codexHome, 'archived_sessions'), output);
  return output;
}
