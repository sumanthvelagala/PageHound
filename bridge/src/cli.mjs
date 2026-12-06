#!/usr/bin/env node
import { homedir }                  from 'node:os';
import { join }                     from 'node:path';
import { execSync }                 from 'node:child_process';
import { createBridge, DEFAULT_ORIGINS, DEFAULT_PORT } from './index.mjs';
import { createHandlers }           from './nodeHandlers.mjs';

const args  = process.argv.slice(2);
let port    = Number(process.env.PAGEHOUND_PORT) || Number(process.env.PDF_SEARCH_PORT) || DEFAULT_PORT;
let toolCallLog = process.env.PAGEHOUND_LOG_FILE ?? null;
const extra = (process.env.PAGEHOUND_ORIGINS ?? process.env.PDF_SEARCH_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
const log   = (...a) => console.error('[pagehound]', ...a);

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') port = Number(args[++i]);
  else if (args[i] === '--origin') extra.push(args[++i]);
  else if (args[i] === '--log-file') toolCallLog = args[++i];
  else if (args[i] === '--help') {
    console.error('Usage: pagehound [--port 9334] [--origin https://your-site.example] [--log-file /path/to/tool-calls.jsonl]');
    process.exit(0);
  }
}
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Invalid --port');
  process.exit(2);
}

// If the port is already in use, only kill it if it's our own stale bridge.
// lsof/ps are POSIX-only; skip this check on Windows (bridge will fail to listen and log a clear error).
if (process.platform !== 'win32') {
  try {
    const raw = execSync(`lsof -ti :${port}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    // Sanitize: lsof may return multiple PIDs (one per line); take first, ensure it's an integer.
    const pid = Number(raw.split('\n')[0].trim());
    if (Number.isInteger(pid) && pid > 0) {
      const cmd = execSync(`ps -p ${pid} -o args=`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
      if (cmd.includes('cli.mjs')) {
        process.kill(pid, 'SIGTERM');
      } else {
        log(`port ${port} is in use by another process (pid ${pid}). Use --port to pick a different port.`);
        process.exit(1);
      }
    }
  } catch { /* port is free */ }
}

// Standalone data dir: $PAGEHOUND_DATA_DIR (or legacy $PDF_SEARCH_DATA_DIR) or ~/.pagehound/
const dataDir = process.env.PAGEHOUND_DATA_DIR ?? process.env.PDF_SEARCH_DATA_DIR ?? join(homedir(), '.pagehound');

log(`Starting standalone mode — data at ${dataDir}`);
const localHandlers = await createHandlers(dataDir, log);

const bridge = createBridge({
  port,
  origins: [...DEFAULT_ORIGINS, ...extra],
  localHandlers,
  log,
  toolCallLog,
});

await bridge.ready;
log('Ready. Browser tab optional — standalone mode active.');

bridge.closed.then(() => { bridge.close(); process.exit(0); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { bridge.close(); process.exit(0); });
