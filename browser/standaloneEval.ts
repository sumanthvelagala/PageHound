/**
 * End-to-end eval: Codex + real standalone bridge + real PDF.
 *
 * Tests the full 3c flow:
 *   Session 1 — ingest PDF, search it, store a memory
 *   Session 2 — fresh codex process, same data dir → recall the memory
 *
 * Run: cd browser && npx tsx standaloneEval.ts
 */
import { spawn }                     from 'node:child_process';
import { tmpdir }                    from 'node:os';
import { join, dirname }             from 'node:path';
import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath }             from 'node:url';

const HERE      = dirname(fileURLToPath(import.meta.url));
const ROOT      = join(HERE, '..');
const BRIDGE    = join(ROOT, 'bridge/src/cli.mjs');
const PDF_PATH  = join(ROOT, 'papers/attention_is_all_you_need.pdf');
const DATA_DIR  = join(tmpdir(), `pagehound-e2e-${Date.now()}`);
const TIMEOUT   = 180_000;   // 3 min — first run downloads embedding model

mkdirSync(DATA_DIR, { recursive: true });

function runCodex(prompt: string): Promise<{ output: string; timedOut: boolean }> {
  const outFile = join(tmpdir(), `se-out-${Date.now()}.txt`);
  const args = [
    'exec',
    '--approve-for-me',
    '--skip-git-repo-check',
    '-C', ROOT,
    '-o', outFile,
    '--json',
    '-c', `mcp_servers.pagehound.command="node"`,
    '-c', `mcp_servers.pagehound.args=["${BRIDGE}"]`,
    prompt,
  ];

  return new Promise(resolve => {
    const proc = spawn('codex', args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Pass PDF_SEARCH_DATA_DIR through env — Codex inherits it and the MCP server child gets it
      env: { ...process.env, PDF_SEARCH_DATA_DIR: DATA_DIR },
    });

    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGTERM'); }, TIMEOUT);

    proc.stdout.on('data', () => {});
    proc.stderr.on('data', () => {});

    proc.on('close', () => {
      clearTimeout(timer);
      const output = existsSync(outFile) ? readFileSync(outFile, 'utf8').trim() : '(no output)';
      resolve({ output, timedOut });
    });
  });
}

// ── scoring helpers ───────────────────────────────────────────────────────────
function check(label: string, pass: boolean, detail = '') {
  const mark = pass ? '✔' : '✘';
  console.log(`  ${mark} ${label}${detail ? '  — ' + detail : ''}`);
  return pass;
}

// ── run ───────────────────────────────────────────────────────────────────────
console.log('PageHound standalone E2E eval');
console.log(`Data dir : ${DATA_DIR}`);
console.log(`PDF      : ${PDF_PATH}`);
console.log(`Bridge   : ${BRIDGE}\n`);

let passed = 0, failed = 0;
function tally(ok: boolean) { ok ? passed++ : failed++; }

// ── Session 1 ─────────────────────────────────────────────────────────────────
console.log('── Session 1: ingest, search, store memory ──────────────────────');
const s1Prompt =
  `You have access to PageHound MCP tools. Do these steps in order:\n` +
  `1. Call ingest_document with path "${PDF_PATH}"\n` +
  `2. Call search_documents with query "multi-head attention mechanism"\n` +
  `3. Call store_memory with a one-sentence fact about how many attention heads ` +
  `the Transformer base model uses (type "fact"). Use what you found in the search.\n` +
  `Report what you found and what you stored.`;

process.stdout.write('  Running codex session 1 (may take 1-2 min on first run)...');
const s1 = await runCodex(s1Prompt);
console.log(s1.timedOut ? ' TIMEOUT' : ' done');

tally(check('session 1 completed', !s1.timedOut));
tally(check('output mentions attention heads', /head|attention/i.test(s1.output),
  s1.output.slice(0, 200).replace(/\n/g, ' ')));

console.log('\n  Codex output:\n' + s1.output.slice(0, 800).split('\n').map(l => '    ' + l).join('\n'));

// ── Session 2 ─────────────────────────────────────────────────────────────────
console.log('\n── Session 2: recall memory from previous session ───────────────');
const s2Prompt =
  `You have access to PageHound MCP tools and a fresh context (no memory of session 1).\n` +
  `1. Call search_memory with query "attention heads Transformer"\n` +
  `2. Report exactly what you find — if no memories exist say so clearly.\n` +
  `3. Call list_documents to see what PDFs are indexed.`;

process.stdout.write('  Running codex session 2...');
const s2 = await runCodex(s2Prompt);
console.log(s2.timedOut ? ' TIMEOUT' : ' done');

tally(check('session 2 completed', !s2.timedOut));
tally(check('session 2 recalls memory', /head|attention|8/i.test(s2.output),
  s2.output.slice(0, 200).replace(/\n/g, ' ')));
tally(check('session 2 sees indexed document', /attention_is_all_you_need|pdf/i.test(s2.output)));

console.log('\n  Codex output:\n' + s2.output.slice(0, 600).split('\n').map(l => '    ' + l).join('\n'));

// ── result ────────────────────────────────────────────────────────────────────
console.log(`\n${'─'.repeat(60)}`);
console.log(`Standalone E2E eval  |  ${passed + failed} checks  |  ${passed} passed  |  ${failed} failed`);
if (failed === 0) console.log('All checks passed ✔');
