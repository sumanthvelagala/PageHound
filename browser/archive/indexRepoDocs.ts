#!/usr/bin/env npx tsx
/**
 * indexRepoDocs.ts — Download and index official docs for SWE-bench repos into PageHound.
 *
 * Usage:
 *   npx tsx indexRepoDocs.ts                  # index all repos
 *   npx tsx indexRepoDocs.ts --repo=pytest     # index one repo
 *   npx tsx indexRepoDocs.ts --list            # list what's already indexed
 *   npx tsx indexRepoDocs.ts --clear           # remove all indexed repo docs
 *
 * Downloads PDFs from ReadTheDocs and indexes them via PageHound MCP bridge.
 */

import { spawnSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// ── Repo doc sources ─────────────────────────────────────────────────────────

const REPO_DOCS: Record<string, { name: string; urls: string[] }> = {
  'pytest-dev/pytest': {
    name: 'pytest',
    urls: [
      'https://readthedocs.org/projects/pytest/downloads/pdf/stable/',
      'https://docs.pytest.org/_/downloads/en/stable/pdf/',
      'https://media.readthedocs.org/pdf/pytest/stable/pytest.pdf',
    ],
  },
  'astropy/astropy': {
    name: 'astropy',
    urls: [
      'https://readthedocs.org/projects/astropy/downloads/pdf/stable/',
      'https://docs.astropy.org/en/stable/_/downloads/en/stable/pdf/',
      'https://media.readthedocs.org/pdf/astropy/stable/astropy.pdf',
    ],
  },
  'pylint-dev/pylint': {
    name: 'pylint',
    urls: [
      'https://readthedocs.org/projects/pylint/downloads/pdf/stable/',
      'https://pylint.readthedocs.io/_/downloads/en/stable/pdf/',
      'https://media.readthedocs.org/pdf/pylint/stable/pylint.pdf',
    ],
  },
  'pydata/xarray': {
    name: 'xarray',
    urls: [
      'https://readthedocs.org/projects/xarray/downloads/pdf/stable/',
      'https://xarray.readthedocs.io/_/downloads/en/stable/pdf/',
      'https://media.readthedocs.org/pdf/xarray/stable/xarray.pdf',
    ],
  },
  'psf/requests': {
    name: 'requests',
    urls: [
      'https://requests.readthedocs.io/_/downloads/en/latest/pdf/',
      'https://media.readthedocs.org/pdf/requests/latest/requests.pdf',
    ],
  },
  'pallets/flask': {
    name: 'flask',
    urls: [
      'https://flask.palletsprojects.com/_/downloads/en/stable/pdf/',
      'https://flask.readthedocs.io/_/downloads/en/stable/pdf/',
      'https://media.readthedocs.org/pdf/flask/stable/flask.pdf',
    ],
  },
  'mwaskom/seaborn': {
    name: 'seaborn',
    urls: [
      'https://seaborn.pydata.org/_/downloads/en/stable/pdf/',
      'https://media.readthedocs.org/pdf/seaborn/stable/seaborn.pdf',
    ],
  },
};

// ── Config ───────────────────────────────────────────────────────────────────

const DOCS_DIR  = join(import.meta.dirname ?? process.cwd(), 'memdev-docs');
const BRIDGE    = join(import.meta.dirname ?? process.cwd(), '..', 'bridge', 'src', 'cli.mjs');
const DATA_DIR  = join(homedir(), '.pagehound');

// ── Helpers ──────────────────────────────────────────────────────────────────

function log(msg: string) { console.log(msg); }

async function downloadPdf(name: string, urls: string[]): Promise<string | null> {
  const dest = join(DOCS_DIR, `${name}.pdf`);
  if (existsSync(dest)) {
    log(`  ${name}: already downloaded`);
    return dest;
  }

  for (const url of urls) {
    log(`  ${name}: downloading from ${url}`);
    const r = spawnSync('curl', ['-L', '--silent', '-o', dest, url], {
      stdio: 'pipe',
      timeout: 60_000,
    });
    if (existsSync(dest)) {
      const bytes = readFileSync(dest);
      const isPdf = bytes.slice(0, 4).toString() === '%PDF';
      if (isPdf && bytes.length > 10_000) {
        log(`  ${name}: downloaded (${(bytes.length / 1024 / 1024).toFixed(1)} MB)`);
        return dest;
      }
      log(`  ${name}: got ${bytes.length} bytes, isPDF=${isPdf} — trying next URL`);
      spawnSync('rm', ['-f', dest]);
    }
  }
  log(`  ${name}: FAILED to download from all URLs`);
  return null;
}

async function callBridgeTool(tool: string, args: Record<string, unknown>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', [BRIDGE], {
      env: { ...process.env, PAGEHOUND_DATA_DIR: DATA_DIR },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let buffer = '';
    let msgId = 1;

    proc.stderr.on('data', (d: Buffer) => {
      const line = d.toString();
      // Bridge logs "Ready" on stderr when initialized
      if (line.includes('Ready')) {
        // Send initialize first
        const init = JSON.stringify({
          jsonrpc: '2.0', id: msgId++, method: 'initialize',
          params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'indexer', version: '1.0' } },
        });
        proc.stdin.write(init + '\n');
      }
    });

    proc.stdout.on('data', (d: Buffer) => {
      buffer += d.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 1) {
            // init response — send the tool call
            const call = JSON.stringify({
              jsonrpc: '2.0', id: msgId++, method: 'tools/call',
              params: { name: tool, arguments: args },
            });
            proc.stdin.write(call + '\n');
          } else if (msg.id === 2) {
            proc.kill();
            if (msg.error) reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
            else resolve(msg.result);
          }
        } catch { /* skip non-JSON */ }
      }
    });

    proc.on('error', reject);
    setTimeout(() => { proc.kill(); reject(new Error('timeout')); }, 5 * 60_000);
  });
}

async function ingestPdf(pdfPath: string): Promise<void> {
  log(`  ingesting ${pdfPath.split('/').pop()}...`);
  const result = await callBridgeTool('ingest_document', { path: pdfPath }) as { content?: { text?: string }[] };
  const text = result?.content?.[0]?.text ?? JSON.stringify(result);
  log(`  → ${text.slice(0, 120)}`);
}

async function listIndexed(): Promise<void> {
  const result = await callBridgeTool('list_documents', {}) as { content?: { text?: string }[] };
  const text = result?.content?.[0]?.text ?? 'none';
  log('Indexed documents:');
  log(text);
}

// ── Main ─────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const repoFilter = args.find(a => a.startsWith('--repo='))?.split('=')[1];
const doList     = args.includes('--list');
const doClear    = args.includes('--clear');

mkdirSync(DOCS_DIR, { recursive: true });

if (doList) {
  await listIndexed();
  process.exit(0);
}

if (doClear) {
  log('Clearing all indexed docs...');
  const list = await callBridgeTool('list_documents', {}) as { content?: { text?: string }[] };
  const text = list?.content?.[0]?.text ?? '';
  // parse names from list output and remove each
  const names = text.split('\n').filter(l => l.trim() && !l.startsWith('No '));
  for (const name of names) {
    const clean = name.replace(/^\d+\.\s*/, '').trim();
    if (clean) {
      log(`  removing ${clean}`);
      await callBridgeTool('remove_document', { name: clean }).catch(e => log(`  error: ${e.message}`));
    }
  }
  log('Done.');
  process.exit(0);
}

const repos = repoFilter
  ? Object.entries(REPO_DOCS).filter(([k]) => k.includes(repoFilter))
  : Object.entries(REPO_DOCS);

log(`=== Indexing docs for ${repos.length} repos ===\n`);

for (const [repo, { name, urls }] of repos) {
  log(`── ${repo} ──`);
  const pdfPath = await downloadPdf(name, urls);
  if (!pdfPath) { log(`  skipping ${repo}\n`); continue; }
  await ingestPdf(pdfPath).catch(e => log(`  ingest error: ${e.message}`));
  log('');
}

log('=== Done ===');
await listIndexed();
process.exit(0);
