/**
 * daemon.mjs — always-on PageHound bridge
 *
 * Listens on a Unix socket. Each connection gets its own MCP session backed
 * by a single shared PGlite instance, so all Claude sessions share one memory store.
 *
 * Usage:
 *   node daemon.mjs [--socket ~/.pagehound/bridge.sock] [--data ~/.pagehound]
 *
 * Env vars (all optional):
 *   PAGEHOUND_SOCKET    path to Unix socket  (default ~/.pagehound/bridge.sock)
 *   PAGEHOUND_DATA_DIR  path to pgdata dir   (default ~/.pagehound)
 */
import net        from 'node:net';
import { homedir } from 'node:os';
import { join }   from 'node:path';
import { existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';

import { createMcpSession }  from './index.mjs';
import { createHandlers }    from './nodeHandlers.mjs';

const log = (...a) => process.stderr.write('[pagehound-daemon] ' + a.join(' ') + '\n');

// ── arg / env parsing ─────────────────────────────────────────────────────────
const args = process.argv.slice(2);
let socketPath = process.env.PAGEHOUND_SOCKET ?? join(homedir(), '.pagehound', 'bridge.sock');
let dataDir    = process.env.PAGEHOUND_DATA_DIR ?? process.env.PDF_SEARCH_DATA_DIR ?? join(homedir(), '.pagehound');

for (let i = 0; i < args.length; i++) {
  if      (args[i] === '--socket') socketPath = args[++i];
  else if (args[i] === '--data')   dataDir    = args[++i];
}

// ── stale socket detection ────────────────────────────────────────────────────
// If the socket file exists but nothing is listening, remove it.
if (existsSync(socketPath)) {
  const alive = await new Promise(resolve => {
    const probe = net.createConnection(socketPath);
    probe.once('connect', () => { probe.destroy(); resolve(true); });
    probe.once('error',   () => resolve(false));
  });
  if (alive) {
    log('daemon already running — exiting');
    process.exit(0);
  }
  log('removing stale socket');
  unlinkSync(socketPath);
}

mkdirSync(join(homedir(), '.pagehound'), { recursive: true });

// ── shared PGlite instance ────────────────────────────────────────────────────
log(`starting — data at ${dataDir}`);
const localHandlers = await createHandlers(dataDir, log);
log('PGlite ready');

// ── Unix socket server ────────────────────────────────────────────────────────
const server = net.createServer(conn => {
  // First message on each connection is a session-init frame (not MCP).
  // Format: { "type": "session-init", "cwd": "...", "logFile": "..." }\n
  // After that frame, the rest of the stream is plain MCP (JSON-RPC, newline-delimited).
  let sessionCwd     = process.cwd();
  let sessionLogFile = null;
  let headerDone     = false;
  let buffer         = '';

  // Split on newlines, extract header before passing to MCP session.
  const { readable, writable } = new TransformStream();

  // We handle the raw socket data ourselves until the header is consumed.
  function onData(chunk) {
    buffer += chunk.toString('utf8');
    const nl = buffer.indexOf('\n');
    if (nl === -1) return; // header not yet complete

    const headerLine = buffer.slice(0, nl);
    buffer = buffer.slice(nl + 1);
    headerDone = true;
    conn.removeListener('data', onData);

    try {
      const h = JSON.parse(headerLine);
      if (h?.type === 'session-init') {
        if (typeof h.cwd     === 'string') sessionCwd     = h.cwd;
        if (typeof h.logFile === 'string') sessionLogFile = h.logFile;
      }
    } catch { /* non-header first line — treat as first MCP message, prepend it */ }

    // Start the MCP session using conn as a duplex stream, with remaining buffer replayed.
    startSession(sessionCwd, sessionLogFile, conn, buffer);
    buffer = '';
  }

  conn.on('data', onData);
  conn.on('error', err => log('connection error:', err.message));
});

function startSession(cwd, logFile, conn, leftover) {
  // Wrap the raw socket into the shape createMcpSession expects (input/output).
  // createMcpSession reads from input line-by-line and writes to output.
  // We pass the socket for both; leftover bytes are re-emitted as a 'data' event.
  const { session } = createMcpSession(conn, conn, {
    callTool:    (tool, args, agent) => localHandlers(tool, args, agent),
    claudeMdDir: cwd,
    toolCallLog: logFile,
    log,
  });

  if (leftover) {
    // Re-emit buffered bytes that arrived before we started the session.
    conn.emit('data', Buffer.from(leftover, 'utf8'));
  }

  conn.on('close', () => session.close());
}

server.listen(socketPath, () => {
  log(`listening on ${socketPath}`);
  // Write a ready-file so proxy can wait for us.
  writeFileSync(socketPath + '.ready', String(process.pid));
});

server.on('error', err => { log('server error:', err.message); process.exit(1); });

// ── graceful shutdown ─────────────────────────────────────────────────────────
async function shutdown() {
  log('shutting down');
  server.close();
  try { unlinkSync(socketPath); }         catch { /* ok */ }
  try { unlinkSync(socketPath + '.ready'); } catch { /* ok */ }
  // Give PGlite a moment to finish in-flight writes.
  await new Promise(r => setTimeout(r, 300));
  process.exit(0);
}

process.on('SIGINT',  shutdown);
process.on('SIGTERM', shutdown);
