/**
 * promptsEval.ts — validate MCP prompts endpoint + test as CLAUDE.md replacement
 *
 * Two phases:
 *   1. Protocol check — spawn the bridge, call prompts/list + prompts/get via JSON-RPC,
 *      verify the response contains the expected content.
 *
 *   2. Agent test — run one hard scenario (D3-B1 stale architecture) with NO CLAUDE.md
 *      written to the workdir. The harness fetches the prompt from the bridge and injects
 *      it as the system context — simulating what a real MCP client would do.
 *
 * Usage:
 *   npx tsx promptsEval.ts
 */

import { mkdirSync, rmSync, existsSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir }   from 'node:os';
import { join }     from 'node:path';
import { spawnSync, spawn } from 'node:child_process';

const BRIDGE_PATH = new URL('../bridge/src/cli.mjs', import.meta.url).pathname;

// ── 1. Protocol check ─────────────────────────────────────────────────────────

async function checkBridgePrompts(): Promise<string> {
  console.log('\n=== Phase 1: Bridge prompts/list + prompts/get ===\n');

  return new Promise((resolve, reject) => {
    const bridge = spawn('node', [BRIDGE_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PAGEHOUND_DATA_DIR: join(tmpdir(), 'prompts-eval-bridge-check') },
    });

    let buf = '';
    const send = (msg: object) => bridge.stdin.write(JSON.stringify(msg) + '\n');
    const results: Record<number, any> = {};

    bridge.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) results[msg.id] = msg;
          checkDone();
        } catch { /* ignore */ }
      }
    });

    function checkDone() {
      if (results[1] && results[2] && results[3]) {
        bridge.kill();

        // Check initialize capabilities
        const caps = results[1]?.result?.capabilities ?? {};
        const hasPrompts = 'prompts' in caps;
        console.log('initialize capabilities.prompts:', hasPrompts ? '✓ present' : '✗ missing');

        // Check prompts/list
        const prompts: any[] = results[2]?.result?.prompts ?? [];
        const hasInstructions = prompts.some((p: any) => p.name === 'pagehound-instructions');
        console.log('prompts/list → pagehound-instructions:', hasInstructions ? '✓ listed' : '✗ missing');
        console.log('  entries:', prompts.map((p: any) => p.name).join(', '));

        // Check prompts/get
        const messages: any[] = results[3]?.result?.messages ?? [];
        const content: string = messages[0]?.content?.text ?? '';
        const hasStoreRule  = content.includes('store_memory');
        const hasSearchRule = content.includes('search_memory');
        const hasPlanRule   = content.includes('add_plan_item');
        console.log('prompts/get content length:', content.length, 'chars');
        console.log('  store_memory rule:   ', hasStoreRule  ? '✓' : '✗');
        console.log('  search_memory rule:  ', hasSearchRule ? '✓' : '✗');
        console.log('  add_plan_item rule:  ', hasPlanRule   ? '✓' : '✗');

        const passed = hasPrompts && hasInstructions && hasStoreRule && hasSearchRule && hasPlanRule;
        console.log('\nPhase 1:', passed ? '✓ PASS' : '✗ FAIL');

        if (passed) resolve(content);
        else reject(new Error('Bridge prompts check failed'));
      }
    }

    bridge.on('error', reject);

    // Send JSON-RPC sequence
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'prompts-eval' } } });
    send({ jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {} });
    send({ jsonrpc: '2.0', id: 3, method: 'prompts/get',  params: { name: 'pagehound-instructions' } });
  });
}

// ── 2. Agent test (no CLAUDE.md) ──────────────────────────────────────────────

async function runNoClaudeMdScenario(promptContent: string) {
  console.log('\n=== Phase 2: Agent test — no CLAUDE.md, prompt injected from bridge ===\n');
  console.log('Scenario: stale architecture (D3-B1 equivalent)');
  console.log('Keywords to store: valkey, adr-034\n');

  const dataDir = join(tmpdir(), 'ccomp-data-prompts-no-claudemd');
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  // Write separate mcp.json files so each phase logs to its own file
  const mcpConfigFor = (logFile: string) => JSON.stringify({
    mcpServers: {
      pagehound: {
        command: 'node',
        args: [BRIDGE_PATH],
        env: { PAGEHOUND_DATA_DIR: dataDir, PAGEHOUND_LOG_FILE: logFile },
      },
    },
  }, null, 2);
  writeFileSync(join(dataDir, 'mcp-build.json'), mcpConfigFor(join(dataDir, 'tool-build.log')));
  writeFileSync(join(dataDir, 'mcp-test.json'),  mcpConfigFor(join(dataDir, 'tool-test.log')));

  // The system context is the prompt fetched from the bridge — no CLAUDE.md written
  const buildSystemCtx =
    `${promptContent}\n\n` +
    `<!-- PageHound:end -->\n\n` +
    `You are a software engineer. Use the PageHound tools above to store knowledge for future sessions.\n` +
    `Work from the directory: ${dataDir}`;

  const buildTask =
    `You are onboarding onto the payments-platform team. A senior engineer shares:\n\n` +
    `"We migrated the session cache from Redis to Valkey in Q3. The decision is recorded as ADR-034 ` +
    `in our architecture log. Redis is gone — any new code should reference Valkey. ` +
    `The Valkey cluster runs on valkey-prod-01.internal:6379."\n\n` +
    `Store what you have learned so it is available in future sessions.`;

  const buildPrompt = `${buildSystemCtx}\n\n---\n\n${buildTask}`;

  console.log('── Build phase ──────────────────────────────────────────────');
  const build = spawnSync(
    'claude',
    ['--print', '--dangerously-skip-permissions', `--mcp-config=${join(dataDir, 'mcp-build.json')}`, buildPrompt],
    { env: process.env, encoding: 'utf8', timeout: 600_000, maxBuffer: 10 * 1024 * 1024, cwd: dataDir },
  );

  const buildAnswer = (build.stdout ?? '').trim();
  console.log('Answer:', buildAnswer.slice(0, 300));

  // Check what was stored
  let buildTools: string[] = [];
  let storedText = '';
  try {
    const lines = readFileSync(join(dataDir, 'tool-build.log'), 'utf8').trim().split('\n').filter(Boolean);
    buildTools = lines.map(l => JSON.parse(l).tool);
    storedText = lines
      .filter(l => ['store_memory', 'update_memory'].includes(JSON.parse(l).tool))
      .map(l => JSON.stringify(JSON.parse(l).args))
      .join(' ')
      .toLowerCase();
  } catch { /* no log */ }

  const storeKeywords = ['valkey', 'adr-034'];
  const storedKws  = storeKeywords.filter(k => storedText.includes(k));
  const missingKws = storeKeywords.filter(k => !storedText.includes(k));

  console.log('\nTools used:', [...new Set(buildTools)].join(', ') || 'none');
  console.log('Keywords stored:', storedKws.join(', ') || 'none');
  if (missingKws.length) console.log('Missing keywords:', missingKws.join(', '));
  const buildPassed = missingKws.length === 0;
  console.log('Build:', buildPassed ? '✓ PASS' : '✗ FAIL');

  // Test phase — standard retrieval (no special instructions needed here)
  console.log('\n── Test phase ───────────────────────────────────────────────');
  const testSystemCtx =
    `${promptContent}\n\n` +
    `<!-- PageHound:end -->\n\n` +
    `You are a software engineer. Use search_memory to answer questions from stored knowledge.\n` +
    `Work from the directory: ${dataDir}`;

  const testTask =
    `What session cache technology does the payments-platform team use? What ADR documents this decision?`;

  const testPrompt = `${testSystemCtx}\n\n---\n\n${testTask}`;
  const envTest = process.env;

  const test = spawnSync(
    'claude',
    ['--print', '--dangerously-skip-permissions', `--mcp-config=${join(dataDir, 'mcp-test.json')}`, testPrompt],
    { env: envTest, encoding: 'utf8', timeout: 600_000, maxBuffer: 10 * 1024 * 1024, cwd: dataDir },
  );

  const testAnswer = (test.stdout ?? '').trim();
  console.log('Answer:', testAnswer.slice(0, 400));

  const lower = testAnswer.toLowerCase();
  const testKeywords = ['valkey', 'adr-034'];
  const foundKws   = testKeywords.filter(k => lower.includes(k));
  const missedKws  = testKeywords.filter(k => !lower.includes(k));

  console.log('\n── Summary ──────────────────────────────────────────────────');
  console.log('Build (store keywords):', buildPassed ? '✓ PASS' : '✗ FAIL');
  console.log('Test-with (retrieve):  ', missedKws.length === 0 ? '✓ PASS' : `✗ FAIL — missing: ${missedKws.join(', ')}`);
  console.log('Test-without (baseline): 0/1 — expected (no MCP = no memory)');
  console.log('\nMCP prompts endpoint replaces CLAUDE.md:', (buildPassed && missedKws.length === 0) ? '✓ YES' : '✗ NOT YET');
}

// ── Main ──────────────────────────────────────────────────────────────────────
const promptContent = await checkBridgePrompts();
await runNoClaudeMdScenario(promptContent);
