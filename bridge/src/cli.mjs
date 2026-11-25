#!/usr/bin/env node
import { createBridge, DEFAULT_ORIGINS, DEFAULT_PORT } from './index.mjs';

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

const bridge = createBridge({ port, origins: [...DEFAULT_ORIGINS, ...extra] });
bridge.closed.then(() => { bridge.close(); process.exit(0); });   // Claude closed stdin
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { bridge.close(); process.exit(0); });
