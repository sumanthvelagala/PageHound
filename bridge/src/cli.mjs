#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { createBridge, DEFAULT_ORIGINS, DEFAULT_PORT } from './index.mjs';
import { startSupervisor }                             from './supervisor.mjs';

const args = process.argv.slice(2);
let port = Number(process.env.PDF_SEARCH_PORT) || DEFAULT_PORT;
const extra = (process.env.PDF_SEARCH_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean);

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
try {
  const pid = execSync(`lsof -ti :${port}`, { stdio: ['ignore','pipe','ignore'] }).toString().trim();
  if (pid) {
    const cmd = execSync(`ps -p ${pid} -o args=`, { stdio: ['ignore','pipe','ignore'] }).toString();
    if (cmd.includes('cli.mjs')) {
      process.kill(Number(pid), 'SIGTERM');
    } else {
      console.error(`[pdf-search-bridge] port ${port} is in use by another process (pid ${pid}). Use --port to pick a different port.`);
      process.exit(1);
    }
  }
} catch { /* port is free */ }

const bridge = createBridge({ port, origins: [...DEFAULT_ORIGINS, ...extra] });
const log = (...a) => console.error('[pdf-search-bridge]', ...a);

// Start supervisor — watches ~/.claude/projects/ and auto-extracts memories
const supervisor = startSupervisor({
  callTab: bridge.callTab,
  sample:  bridge.sample,
  log,
});

bridge.closed.then(() => { supervisor.close(); bridge.close(); process.exit(0); });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { supervisor.close(); bridge.close(); process.exit(0); });
