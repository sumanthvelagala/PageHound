#!/usr/bin/env node
import { homedir }                  from 'node:os';
import { join }                     from 'node:path';
import { execSync }                 from 'node:child_process';
import { createBridge, DEFAULT_ORIGINS, DEFAULT_PORT } from './index.mjs';
import { createHandlers }           from './nodeHandlers.mjs';

const args  = process.argv.slice(2);
let port    = Number(process.env.PDF_SEARCH_PORT) || DEFAULT_PORT;
const extra = (process.env.PDF_SEARCH_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);
const log   = (...a) => console.error('[pdf-search-bridge]', ...a);

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--port') port = Number(args[++i]);
  else if (args[i] === '--origin') extra.push(args[++i]);
  else if (args[i] === '--help') {
    console.error('Usage: pdf-search-bridge [--port 9334] [--origin https://your-site.example]');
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
    const pid = execSync(`lsof -ti :${port}`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    if (pid) {
      const cmd = execSync(`ps -p ${pid} -o args=`, { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
      if (cmd.includes('cli.mjs')) {
        process.kill(Number(pid), 'SIGTERM');
      } else {
        log(`port ${port} is in use by another process (pid ${pid}). Use --port to pick a different port.`);
        process.exit(1);
      }
    }
  } catch { /* port is free */ }
}

// Standalone data dir: $PDF_SEARCH_DATA_DIR or ~/.pagehound/
const dataDir = process.env.PDF_SEARCH_DATA_DIR ?? join(homedir(), '.pagehound');

log(`Starting standalone mode — data at ${dataDir}`);
const localHandlers = await createHandlers(dataDir, log);

const bridge = createBridge({
  port,
  origins: [...DEFAULT_ORIGINS, ...extra],
  localHandlers,
  log,
});

await bridge.ready;
log('Ready. Browser tab optional — standalone mode active.');

bridge.closed.then(() => { bridge.close(); process.exit(0); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { bridge.close(); process.exit(0); });
