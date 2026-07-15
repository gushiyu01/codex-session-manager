import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import {
  archiveSession,
  deleteSession,
  discoverSessions,
  emptyTrash,
  filterSessions,
  listTrash,
  loadSession,
  resolveSession,
  restoreSession,
  unarchiveSession,
} from './session-service.js';
import { exportSessions } from './exporter.js';
import { createZipFromFiles } from './zip.js';
import { publicSession } from './format.js';
import { resolveCodexHome } from './paths.js';

const COOKIE_NAME = 'codex_session_manager';
const MUTATION_HEADER = 'x-codex-session-request';
const MUTATION_VALUE = 'web';
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/styles.css', { file: 'styles.css', type: 'text/css; charset=utf-8' }],
  ['/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8' }],
]);
const EXPORT_TYPES = {
  markdown: 'text/markdown; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  json: 'application/json; charset=utf-8',
  jsonl: 'application/x-ndjson; charset=utf-8',
  raw: 'application/octet-stream',
};

function securityHeaders() {
  return {
    'Content-Security-Policy': [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      "connect-src 'self'",
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  };
}

function cookies(request) {
  const output = new Map();
  for (const item of String(request.headers.cookie || '').split(';')) {
    const separator = item.indexOf('=');
    if (separator === -1) continue;
    output.set(item.slice(0, separator).trim(), item.slice(separator + 1).trim());
  }
  return output;
}

function jsonResponse(response, status, data, extraHeaders = {}) {
  const payload = Buffer.from(`${JSON.stringify(data)}\n`);
  response.writeHead(status, {
    ...securityHeaders(),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  response.end(payload);
}

function emptyResponse(response, status, headers = {}) {
  response.writeHead(status, { ...securityHeaders(), 'Cache-Control': 'no-store', ...headers });
  response.end();
}

async function requestBody(request, maxBytes = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw Object.assign(new Error('Request body is too large'), { statusCode: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
  }
}

function publicTrash(entry) {
  return {
    entry: entry.entry,
    id: entry.id,
    title: entry.title,
    status: entry.status,
    deletedAt: entry.deletedAt,
    phase: entry.phase,
    originalRelativePath: entry.originalRelativePath,
  };
}

function errorStatus(error) {
  if (Number.isInteger(error?.statusCode)) return error.statusCode;
  const message = String(error?.message || error);
  if (/not found|no readable rollout/i.test(message)) return 404;
  if (/ambiguous|required|must be|unsupported|no sessions matched|cannot export/i.test(message)) return 400;
  return 500;
}

async function serveStatic(pathname, response, token) {
  const asset = STATIC_FILES.get(pathname);
  if (!asset) return false;
  try {
    const body = await readFile(path.join(PUBLIC_DIR, asset.file));
    response.writeHead(200, {
      ...securityHeaders(),
      'Content-Type': asset.type,
      'Content-Length': body.length,
      'Cache-Control': 'no-store',
      ...(asset.file === 'index.html'
        ? { 'Set-Cookie': `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict` }
        : {}),
    });
    response.end(body);
  } catch (error) {
    if (error?.code === 'ENOENT') jsonResponse(response, 500, { error: `Missing web asset: ${asset.file}` });
    else throw error;
  }
  return true;
}

function openBrowser(url, logger = console) {
  let command;
  let args;
  if (process.platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', (error) => logger.error?.(`Unable to open browser automatically: ${error.message}`));
    child.unref();
  } catch (error) {
    logger.error?.(`Unable to open browser automatically: ${error.message}`);
  }
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

export async function startWebServer(options = {}) {
  const host = options.host || '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('Web UI may only listen on 127.0.0.1');
  const port = options.port === undefined ? 3210 : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer between 0 and 65535');

  const codexHome = resolveCodexHome(options.codexHome);
  const logger = options.logger || console;
  const token = randomBytes(32).toString('base64url');

  const server = createServer(async (request, response) => {
    try {
      const origin = `http://${request.headers.host || `${host}:${port}`}`;
      const url = new URL(request.url || '/', origin);

      if (!url.pathname.startsWith('/api/')) {
        if (request.method !== 'GET' && request.method !== 'HEAD') {
          emptyResponse(response, 405, { Allow: 'GET, HEAD' });
          return;
        }
        if (request.method === 'HEAD') {
          const asset = STATIC_FILES.get(url.pathname);
          if (!asset) {
            jsonResponse(response, 404, { error: 'Not found' });
            return;
          }
          emptyResponse(response, 200, {
            'Content-Type': asset.type,
            ...(asset.file === 'index.html'
              ? { 'Set-Cookie': `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict` }
              : {}),
          });
          return;
        }
        if (!await serveStatic(url.pathname, response, token)) jsonResponse(response, 404, { error: 'Not found' });
        return;
      }

      if (cookies(request).get(COOKIE_NAME) !== token) {
        jsonResponse(response, 401, { error: 'Open the Web UI page before accessing the API' });
        return;
      }
      if (request.method !== 'GET' && request.headers[MUTATION_HEADER] !== MUTATION_VALUE) {
        jsonResponse(response, 403, { error: 'Missing local Web UI mutation header' });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/health') {
        const sessions = await discoverSessions({ codexHome });
        const trash = await listTrash({ codexHome });
        jsonResponse(response, 200, {
          ok: true,
          codexHome,
          counts: {
            total: sessions.length,
            active: sessions.filter((item) => item.status === 'active').length,
            archived: sessions.filter((item) => item.status === 'archived').length,
            trash: trash.length,
            missing: sessions.filter((item) => item.missingFile).length,
          },
          databaseError: sessions._context?.databaseError,
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/sessions') {
        const status = url.searchParams.get('status') || 'all';
        if (!['all', 'active', 'archived'].includes(status)) {
          jsonResponse(response, 400, { error: 'status must be all, active, or archived' });
          return;
        }
        const sessions = await discoverSessions({ codexHome });
        const selected = filterSessions(sessions, {
          status,
          search: url.searchParams.get('search') || undefined,
        });
        jsonResponse(response, 200, {
          sessions: selected.map(publicSession),
          total: selected.length,
        });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/sessions/export-batch') {
        const body = await requestBody(request, 1024 * 1024);
        const format = body.format || 'markdown';
        if (!Object.hasOwn(EXPORT_TYPES, format)) {
          jsonResponse(response, 400, { error: 'format must be markdown, json, jsonl, or raw' });
          return;
        }
        const mode = body.mode || 'selected';
        const sessions = await discoverSessions({ codexHome });
        let selector;
        let status = 'all';
        let search;
        if (mode === 'selected') {
          if (!Array.isArray(body.ids) || !body.ids.length) {
            jsonResponse(response, 400, { error: 'selected batch export requires at least one session id' });
            return;
          }
          if (body.ids.length > 5000 || body.ids.some((id) => typeof id !== 'string' || !id.trim())) {
            jsonResponse(response, 400, { error: 'selected batch export ids must contain 1 to 5000 strings' });
            return;
          }
          selector = body.ids;
        } else if (mode === 'filter') {
          status = body.status || 'all';
          if (!['all', 'active', 'archived'].includes(status)) {
            jsonResponse(response, 400, { error: 'status must be all, active, or archived' });
            return;
          }
          if (body.search !== undefined && typeof body.search !== 'string') {
            jsonResponse(response, 400, { error: 'search must be a string' });
            return;
          }
          search = body.search?.trim() || undefined;
          if (search && search.length > 500) {
            jsonResponse(response, 400, { error: 'search must be 500 characters or fewer' });
            return;
          }
          selector = 'all';
        } else {
          jsonResponse(response, 400, { error: 'mode must be selected or filter' });
          return;
        }

        const temporary = await mkdtemp(path.join(os.tmpdir(), 'codex-session-web-batch-export-'));
        try {
          const result = await exportSessions(selector, {
            codexHome,
            sessions,
            format,
            output: temporary,
            status,
            search,
            includeInternal: body.includeInternal === true,
          });
          const archive = await createZipFromFiles([
            ...result.files.map((filePath) => ({ path: filePath, name: path.basename(filePath) })),
            ...(result.manifest ? [{ path: result.manifest, name: 'manifest.json' }] : []),
          ]);
          const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
          response.writeHead(200, {
            ...securityHeaders(),
            'Content-Type': 'application/zip',
            'Content-Length': archive.length,
            'Content-Disposition': `attachment; filename="codex-sessions-${stamp}.zip"`,
            'Cache-Control': 'no-store',
          });
          response.end(archive);
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
        return;
      }

      const exportMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
      if (request.method === 'GET' && exportMatch) {
        const selector = decodeURIComponent(exportMatch[1]);
        const format = url.searchParams.get('format') || 'markdown';
        if (!Object.hasOwn(EXPORT_TYPES, format)) {
          jsonResponse(response, 400, { error: 'format must be markdown, json, jsonl, or raw' });
          return;
        }
        const temporary = await mkdtemp(path.join(os.tmpdir(), 'codex-session-web-export-'));
        try {
          const result = await exportSessions(selector, {
            codexHome,
            format,
            output: temporary,
            includeInternal: url.searchParams.get('includeInternal') === '1',
          });
          const filePath = result.files[0];
          const body = await readFile(filePath);
          response.writeHead(200, {
            ...securityHeaders(),
            'Content-Type': EXPORT_TYPES[format],
            'Content-Length': body.length,
            'Content-Disposition': `attachment; filename="${path.basename(filePath).replaceAll('"', '')}"`,
            'Cache-Control': 'no-store',
          });
          response.end(body);
        } finally {
          await rm(temporary, { recursive: true, force: true });
        }
        return;
      }

      const detailMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (request.method === 'GET' && detailMatch) {
        const sessions = await discoverSessions({ codexHome });
        const session = resolveSession(sessions, decodeURIComponent(detailMatch[1]));
        const includeInternal = url.searchParams.get('includeInternal') === '1';
        const content = await loadSession(session, { includeRecords: includeInternal });
        jsonResponse(response, 200, {
          session: publicSession(session),
          messages: content.messages.filter((message) => (
            includeInternal || message.role === 'user' || message.role === 'assistant'
          )),
          recordCount: content.recordCount,
          malformedLines: content.malformedLines,
          ...(includeInternal ? { records: content.records } : {}),
        });
        return;
      }

      const archiveMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/archive$/);
      if (request.method === 'POST' && archiveMatch) {
        const result = await archiveSession(decodeURIComponent(archiveMatch[1]), { codexHome });
        jsonResponse(response, 200, result);
        return;
      }

      const unarchiveMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/unarchive$/);
      if (request.method === 'POST' && unarchiveMatch) {
        const result = await unarchiveSession(decodeURIComponent(unarchiveMatch[1]), { codexHome });
        jsonResponse(response, 200, result);
        return;
      }

      const deleteMatch = url.pathname.match(/^\/api\/sessions\/([^/]+)\/delete$/);
      if (request.method === 'POST' && deleteMatch) {
        const body = await requestBody(request);
        const result = await deleteSession(decodeURIComponent(deleteMatch[1]), {
          codexHome,
          permanent: body.permanent === true,
        });
        jsonResponse(response, 200, result);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/trash') {
        const entries = await listTrash({ codexHome });
        jsonResponse(response, 200, { entries: entries.map(publicTrash) });
        return;
      }

      const restoreMatch = url.pathname.match(/^\/api\/trash\/([^/]+)\/restore$/);
      if (request.method === 'POST' && restoreMatch) {
        const result = await restoreSession(decodeURIComponent(restoreMatch[1]), { codexHome });
        jsonResponse(response, 200, result);
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/trash/empty') {
        const result = await emptyTrash({ codexHome });
        jsonResponse(response, 200, result);
        return;
      }

      jsonResponse(response, 404, { error: 'API route not found' });
    } catch (error) {
      const status = errorStatus(error);
      if (status >= 500) logger.error?.(error);
      if (!response.headersSent) jsonResponse(response, status, { error: error instanceof Error ? error.message : String(error) });
      else response.destroy(error);
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host}:${actualPort}`;
  logger.log?.(`Codex Session Manager: ${url}`);
  logger.log?.(`CODEX_HOME: ${codexHome}`);
  logger.log?.('Press Ctrl+C to stop.');
  if (options.open !== false) openBrowser(url, logger);

  return {
    server,
    url,
    host,
    port: actualPort,
    codexHome,
    close: () => closeServer(server),
  };
}

export const internal = {
  COOKIE_NAME,
  MUTATION_HEADER,
  MUTATION_VALUE,
  PUBLIC_DIR,
};
