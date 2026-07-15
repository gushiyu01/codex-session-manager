import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { stdin as processStdin, stdout as processStdout, stderr as processStderr } from 'node:process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkDatabase } from './sqlite-store.js';
import { findStateDatabase, resolveCodexHome } from './paths.js';
import { readRawJsonl } from './jsonl.js';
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
import {
  formatSessionDetail,
  formatSessionTable,
  formatTrashTable,
  publicSession,
} from './format.js';
import { exportSessions } from './exporter.js';
import { startWebServer } from './web-server.js';

const VALUE_OPTIONS = new Set([
  'codex-home', 'status', 'search', 'limit', 'output', 'format', 'max-messages', 'port',
]);
const BOOLEAN_OPTIONS = new Set([
  'help', 'version', 'json', 'active', 'archived', 'all', 'raw',
  'include-internal', 'yes', 'permanent', 'dry-run', 'no-open',
]);
const SHORT_OPTIONS = {
  h: 'help',
  v: 'version',
  y: 'yes',
  o: 'output',
  f: 'format',
  n: 'limit',
};

function parseArgs(argv) {
  const positional = [];
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--') {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (token.startsWith('--')) {
      const equal = token.indexOf('=');
      const name = token.slice(2, equal === -1 ? undefined : equal);
      const inline = equal === -1 ? undefined : token.slice(equal + 1);
      if (!name) throw new Error('Invalid option --');
      if (VALUE_OPTIONS.has(name)) {
        const value = inline ?? argv[++index];
        if (value === undefined || value.startsWith('--')) throw new Error(`Option --${name} requires a value`);
        options[name] = value;
      } else {
        if (!BOOLEAN_OPTIONS.has(name)) throw new Error(`Unknown option: --${name}`);
        if (inline !== undefined) throw new Error(`Option --${name} does not accept a value`);
        options[name] = true;
      }
      continue;
    }
    if (token.startsWith('-') && token !== '-') {
      const short = token.slice(1);
      if (short.length !== 1 || !SHORT_OPTIONS[short]) throw new Error(`Unknown option: ${token}`);
      const name = SHORT_OPTIONS[short];
      if (VALUE_OPTIONS.has(name)) {
        const value = argv[++index];
        if (value === undefined) throw new Error(`Option -${short} requires a value`);
        options[name] = value;
      } else options[name] = true;
      continue;
    }
    positional.push(token);
  }
  return { positional, options };
}

function selectedStatus(options) {
  const explicit = options.status;
  if (explicit && !['all', 'active', 'archived'].includes(explicit)) {
    throw new Error('--status must be all, active, or archived');
  }
  if (options.active) return 'active';
  if (options.archived) return 'archived';
  return explicit || 'all';
}

function numberOption(options, name) {
  if (options[name] === undefined) return undefined;
  const value = Number(options[name]);
  if (!Number.isInteger(value) || value < 0) throw new Error(`--${name} must be a non-negative integer`);
  return value;
}

function write(stream, value) {
  stream.write(String(value));
}

async function packageVersion() {
  const packagePath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  return JSON.parse(await readFile(packagePath, 'utf8')).version;
}

async function confirm(message, runtime) {
  if (!runtime.stdin.isTTY || !runtime.stdout.isTTY) return false;
  const readline = createInterface({ input: runtime.stdin, output: runtime.stdout });
  try {
    const answer = await readline.question(`${message} [y/N] `);
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    readline.close();
  }
}

function helpText() {
  return `codex-session-manager - manage local Codex sessions\n\nUsage:\n  codex-session-manager [command] [options]\n\nCommands:\n  web                          Open the local browser management UI\n  ui                           Alias for web\n  list                         List active and archived sessions (default)\n  show <id|prefix>             Show session metadata and conversation\n  archive <id|prefix>          Move an active session to archived sessions\n  unarchive <id|prefix>        Restore an archived session to active sessions\n  delete <id|prefix>           Safely move a session to the tool trash\n  export <id|prefix|all>       Export one or all sessions\n  trash list                   List recoverable deleted sessions\n  trash restore <id|prefix>    Restore a deleted session\n  trash empty                  Permanently empty the tool trash\n  doctor                       Check Codex session storage health\n\nWeb options:\n  --port <number>              Local port (default: 3210)\n  --no-open                    Start without opening the default browser\n\nGlobal options:\n  --codex-home <path>          Override CODEX_HOME (default: ~/.codex)\n  --json                       Emit machine-readable JSON\n  -h, --help                   Show help\n  -v, --version                Show version\n\nList options:\n  --status <all|active|archived>\n  --active | --archived        Status shortcuts\n  --search <text>              Search id, title, cwd, or preview\n  -n, --limit <number>         Limit result count\n\nShow options:\n  --raw                        Print the complete original JSONL (decompressed if needed)\n  --include-internal           Include developer/system messages or raw records in JSON\n  --max-messages <number>      Keep only the last N displayed messages\n\nDelete options:\n  -y, --yes                    Skip confirmation (required when non-interactive)\n  --permanent                  Do not retain a recoverable trash copy\n  --dry-run                    Show what would be changed\n\nExport options:\n  -f, --format <markdown|json|jsonl|raw>\n  -o, --output <path>          File for one session; directory for export all\n  --include-internal           Include developer/system messages and raw records\n  --status/--active/--archived Filter export all (default includes archived)\n\nExamples:\n  npx codex-session-manager web\n  npx codex-session-manager web --port 4321 --no-open\n  npx codex-session-manager list --archived\n  npx codex-session-manager show 019f63ac\n  npx codex-session-manager archive 019f63ac\n  npx codex-session-manager unarchive 019f63ac\n  npx codex-session-manager export all --format markdown -o ./codex-export\n  npx codex-session-manager delete 019f63ac --yes\n  npx codex-session-manager trash restore 019f63ac\n`;
}

function trimMessages(content, maxMessages) {
  if (maxMessages === undefined || content.messages.length <= maxMessages) return content;
  return { ...content, messages: content.messages.slice(-maxMessages) };
}

export async function runCli(argv, overrides = {}) {
  const runtime = {
    stdin: overrides.stdin || processStdin,
    stdout: overrides.stdout || processStdout,
    stderr: overrides.stderr || processStderr,
  };
  const { positional, options } = parseArgs(argv);
  if (options.version) {
    write(runtime.stdout, `${await packageVersion()}\n`);
    return 0;
  }
  if (options.help) {
    write(runtime.stdout, helpText());
    return 0;
  }

  const command = positional[0] || 'list';
  const codexHome = resolveCodexHome(options['codex-home']);

  if (command === 'web' || command === 'ui') {
    await startWebServer({
      codexHome,
      port: options.port === undefined ? 3210 : Number(options.port),
      open: !options['no-open'],
      logger: {
        log: (message) => write(runtime.stdout, `${message}\n`),
        error: (message) => write(runtime.stderr, `${message}\n`),
      },
    });
    return 0;
  }

  if (command === 'list' || command === 'ls') {
    const sessions = await discoverSessions({ codexHome });
    const selected = filterSessions(sessions, {
      status: selectedStatus(options),
      search: options.search,
      limit: numberOption(options, 'limit'),
    });
    if (options.json) write(runtime.stdout, `${JSON.stringify(selected.map(publicSession), null, 2)}\n`);
    else {
      write(runtime.stdout, `CODEX_HOME: ${codexHome}\n`);
      write(runtime.stdout, formatSessionTable(selected));
      write(runtime.stdout, `Total: ${selected.length}\n`);
    }
    return 0;
  }

  if (command === 'show' || command === 'view') {
    const selector = positional[1];
    const sessions = await discoverSessions({ codexHome });
    const session = resolveSession(sessions, selector);
    if (options.raw) {
      if (!session.rolloutPath || !session.fileExists) throw new Error(`Session ${session.id} has no readable rollout file`);
      const raw = await readRawJsonl(session.rolloutPath);
      write(runtime.stdout, raw.endsWith('\n') ? raw : `${raw}\n`);
      return 0;
    }
    let content = await loadSession(session, { includeRecords: Boolean(options['include-internal'] && options.json) });
    content = trimMessages(content, numberOption(options, 'max-messages'));
    if (options.json) {
      const messages = content.messages.filter((message) => (
        options['include-internal'] || message.role === 'user' || message.role === 'assistant'
      ));
      write(runtime.stdout, `${JSON.stringify({
        session: publicSession(session),
        messages,
        recordCount: content.recordCount,
        malformedLines: content.malformedLines,
        ...(options['include-internal'] ? { records: content.records } : {}),
      }, null, 2)}\n`);
    } else {
      write(runtime.stdout, formatSessionDetail(session, content, {
        includeInternal: Boolean(options['include-internal']),
      }));
      write(runtime.stdout, '\n');
    }
    return 0;
  }

  if (command === 'archive' || command === 'unarchive') {
    const selector = positional[1];
    if (!selector) throw new Error(`${command} requires a session id or prefix`);
    const sessions = await discoverSessions({ codexHome });
    const result = command === 'archive'
      ? await archiveSession(selector, { codexHome, sessions })
      : await unarchiveSession(selector, { codexHome, sessions });
    if (options.json) write(runtime.stdout, `${JSON.stringify(result, null, 2)}
`);
    else write(runtime.stdout, command === 'archive'
      ? `Archived session ${result.id} to ${result.rolloutPath}.
`
      : `Unarchived session ${result.id} to ${result.rolloutPath}.
`);
    return 0;
  }

  if (command === 'delete' || command === 'rm') {
    const selector = positional[1];
    const sessions = await discoverSessions({ codexHome });
    const session = resolveSession(sessions, selector);
    if (!options.yes && !options['dry-run']) {
      const accepted = await confirm(
        `Delete ${session.status} session ${session.id} (${session.title})${options.permanent ? ' permanently' : ''}?`,
        runtime,
      );
      if (!accepted) {
        throw new Error('Deletion cancelled. Use --yes for non-interactive use.');
      }
    }
    const result = await deleteSession(selector, {
      codexHome,
      sessions,
      dryRun: Boolean(options['dry-run']),
      permanent: Boolean(options.permanent),
    });
    if (options.json) write(runtime.stdout, `${JSON.stringify(result, null, 2)}\n`);
    else if (result.dryRun) write(runtime.stdout, `Dry run: ${JSON.stringify(result, null, 2)}\n`);
    else write(runtime.stdout, options.permanent
      ? `Permanently deleted session ${result.id}.\n`
      : `Deleted session ${result.id}; recover with: codex-session-manager trash restore ${result.id}\n`);
    return 0;
  }

  if (command === 'export') {
    const selector = positional[1];
    if (!selector) throw new Error('export requires a session id/prefix or "all"');
    const format = options.format || 'markdown';
    if (!['markdown', 'md', 'json', 'jsonl', 'raw'].includes(format)) {
      throw new Error('--format must be markdown, json, jsonl, or raw');
    }
    const result = await exportSessions(selector, {
      codexHome,
      format,
      output: options.output,
      includeInternal: Boolean(options['include-internal']),
      status: selectedStatus(options),
      search: options.search,
    });
    if (options.json) write(runtime.stdout, `${JSON.stringify(result, null, 2)}\n`);
    else {
      write(runtime.stdout, `Exported ${result.count} session(s):\n`);
      for (const file of result.files) write(runtime.stdout, `  ${file}\n`);
      if (result.manifest) write(runtime.stdout, `Manifest: ${result.manifest}\n`);
    }
    return 0;
  }

  if (command === 'trash') {
    const subcommand = positional[1] || 'list';
    if (subcommand === 'list' || subcommand === 'ls') {
      const entries = await listTrash({ codexHome });
      if (options.json) write(runtime.stdout, `${JSON.stringify(entries, null, 2)}\n`);
      else write(runtime.stdout, formatTrashTable(entries));
      return 0;
    }
    if (subcommand === 'restore') {
      const selector = positional[2];
      if (!selector) throw new Error('trash restore requires an id or prefix');
      const result = await restoreSession(selector, { codexHome });
      if (options.json) write(runtime.stdout, `${JSON.stringify(result, null, 2)}\n`);
      else write(runtime.stdout, `Restored session ${result.id} to ${result.restoredPath || 'Codex state database'}.\n`);
      return 0;
    }
    if (subcommand === 'empty') {
      if (!options.yes) {
        const accepted = await confirm('Permanently empty the Codex session manager trash?', runtime);
        if (!accepted) throw new Error('Trash empty cancelled. Use --yes for non-interactive use.');
      }
      const result = await emptyTrash({ codexHome });
      if (options.json) write(runtime.stdout, `${JSON.stringify(result, null, 2)}\n`);
      else write(runtime.stdout, `Permanently removed ${result.removed} trash entr${result.removed === 1 ? 'y' : 'ies'}.\n`);
      return 0;
    }
    throw new Error(`Unknown trash command: ${subcommand}`);
  }

  if (command === 'doctor') {
    const sessions = await discoverSessions({ codexHome });
    const stateDb = await findStateDatabase(codexHome);
    let database;
    try { database = checkDatabase(stateDb); }
    catch (error) { database = { available: Boolean(stateDb), quickCheck: 'error', error: error.message }; }
    const report = {
      codexHome,
      stateDatabase: stateDb,
      database,
      databaseReadError: sessions._context?.databaseError,
      activeSessions: sessions.filter((item) => item.status === 'active').length,
      archivedSessions: sessions.filter((item) => item.status === 'archived').length,
      missingRollouts: sessions.filter((item) => item.missingFile).length,
      malformedRollouts: sessions.filter((item) => item.malformedLines > 0).length,
    };
    if (options.json) write(runtime.stdout, `${JSON.stringify(report, null, 2)}\n`);
    else write(runtime.stdout, [
      `CODEX_HOME: ${report.codexHome}`,
      `State DB: ${report.stateDatabase || 'missing'}`,
      `DB quick_check: ${report.database.quickCheck}`,
      `Active sessions: ${report.activeSessions}`,
      `Archived sessions: ${report.archivedSessions}`,
      `Missing rollouts: ${report.missingRollouts}`,
      `Malformed rollouts: ${report.malformedRollouts}`,
      report.databaseReadError ? `DB read error: ${report.databaseReadError}` : undefined,
    ].filter(Boolean).join('\n') + '\n');
    return report.database.quickCheck === 'ok' || report.database.quickCheck === 'missing' ? 0 : 2;
  }

  throw new Error(`Unknown command: ${command}. Run with --help.`);
}

export const internal = { parseArgs, selectedStatus, helpText };
