#!/usr/bin/env node
/**
 * proxy.mjs — stdio ↔ Unix socket relay for PageHound shared daemon
 *
 * Drop-in replacement for cli.mjs in MCP config. Instead of spawning a new
 * bridge process per session, connects to the always-on daemon so all Claude
 * sessions share one memory store.
 *
 * Auto-starts the daemon if it is not running.
 *
 * MCP config:
 *   { "command": "node", "args": ["/path/bridge/src/proxy.mjs"] }
 */
import net          from 'node:net';
import { spawn }    from 'node:child_process';
import { homedir }  from 'node:os';
import { join, dirname } from 'node:path';
import { existsSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dir      = dirname(fileURLToPath(import.meta.url));
const socketPath = process.env.PAGEHOUND_SOCKET ?? join(homedir(), '.pagehound', 'bridge.sock');
const readyFile  = socketPath + '.ready';
const logFile    = process.env.PAGEHOUND_LOG_FILE ?? null;

const log = (...a) => process.stderr.write('[pagehound-proxy] ' + a.join(' ') + '\n');

// ── connect (with auto-start) ─────────────────────────────────────────────────
async function connect(retries = 0) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    sock.once('connect', () => resolve(sock));
    sock.once('error',   err => reject(Object.assign(err, { retries })));
  });
}

async function ensureConnected() {
  // 1. Try to connect to existing daemon.
  try { return await connect(); } catch { /* not running */ }

  // 2. Not running — start it.
  log('daemon not running — starting');
  const daemon = spawn(
    process.execPath,
    [join(__dir, 'daemon.mjs')],
    {
      detached: true,
      stdio:    'ignore',
      env:      {
        ...process.env,
        PAGEHOUND_SOCKET:   socketPath,
        PAGEHOUND_DATA_DIR: process.env.PAGEHOUND_DATA_DIR ?? join(homedir(), '.pagehound'),
      },
    },
  );
  daemon.unref(); // let parent exit independently

  // 3. Wait for ready file (daemon writes it after PGlite initialises).
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 200));
    if (existsSync(readyFile)) break;
  }

  // 4. Retry connection.
  for (let i = 0; i < 5; i++) {
    try { return await connect(); } catch { await new Promise(r => setTimeout(r, 300)); }
  }

  throw new Error('PageHound daemon did not start in time. Check ~/.pagehound/ for errors.');
}

// ── main ──────────────────────────────────────────────────────────────────────
let sock;
try {
  sock = await ensureConnected();
} catch (err) {
  // Send a valid MCP error response so Claude sees a clear message.
  process.stdout.write(JSON.stringify({
    jsonrpc: '2.0', id: null,
    error: { code: -32603, message: `PageHound proxy: ${err.message}` },
  }) + '\n');
  process.exit(1);
}

// 5. Send session-init header so daemon knows our cwd and log file.
const header = JSON.stringify({ type: 'session-init', cwd: process.cwd(), logFile }) + '\n';
sock.write(header);

// 6. Relay: stdin → socket, socket → stdout.
process.stdin.pipe(sock);
sock.pipe(process.stdout);

sock.on('error', err => { log('socket error:', err.message); process.exit(1); });
sock.on('close', ()  => process.exit(0));

process.on('SIGINT',  () => { sock.destroy(); process.exit(0); });
process.on('SIGTERM', () => { sock.destroy(); process.exit(0); });
