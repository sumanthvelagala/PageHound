#!/usr/bin/env npx tsx
/**
 * compositeEval.ts — PageHound-Bench composite benchmark runner.
 *
 * Currently runs D3: Memory Hygiene (15 DreamBench-inspired scenarios).
 * Future dimensions:
 *   D1 — Document retrieval (FreshStack hardest queries)
 *   D2 — Factual memory recall (LongMemEval-inspired)
 *   D4 — Real SWE tasks (SWE-bench Verified subset)
 *
 * Usage:
 *   npx tsx compositeEval.ts                    # run all loaded dimensions
 *   npx tsx compositeEval.ts --scenario=D3-A1   # run one scenario by ID prefix
 *   npx tsx compositeEval.ts --resume           # skip already-completed scenarios
 *   npx tsx compositeEval.ts --dim=D3           # run one dimension only
 */

import path             from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn }        from 'node:child_process';
import {
  mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, rmSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { buildD1Scenarios } from './composite/d1-docs.js';
import { buildD2Scenarios } from './composite/d2-recall.js';
import { buildD3Scenarios } from './composite/d3-hygiene.js';
import { buildD4Scenarios } from './composite/d4-planning.js';
import type { Scenario }    from './composite/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── CLI args ──────────────────────────────────────────────────────────────────
const SCENARIO_FILTER = process.argv.find(a => a.startsWith('--scenario='))?.split('=')[1];
const DIM_FILTER      = process.argv.find(a => a.startsWith('--dim='))?.split('=')[1];
const RESUME          = process.argv.includes('--resume');
const BUILD_TIMEOUT   = 10 * 60 * 1000;
const TEST_TIMEOUT    =  5 * 60 * 1000;

const RESULTS_DIR  = path.join(__dirname, 'composite-results');
const RESULTS_FILE = path.join(RESULTS_DIR, 'composite-results.jsonl');
const BRIDGE_CLI   = path.resolve(__dirname, '../bridge/src/cli.mjs');
const TOOL_LOG     = '/tmp/pagehound-composite-calls.jsonl';

mkdirSync(RESULTS_DIR, { recursive: true });

// Load .env
const dotenvPath = path.join(__dirname, '.env');
if (existsSync(dotenvPath)) {
  for (const line of readFileSync(dotenvPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

// ── Types ─────────────────────────────────────────────────────────────────────
interface ToolCall  { ts?: string; tool: string; args?: Record<string, unknown> }
interface FileOp    { tool: string; path?: string; args: unknown }
interface PhaseResult { answer: string; toolCalls: ToolCall[]; fileOps: FileOp[] }
type RunMode = 'build' | 'test-with' | 'test-without';

interface ScenarioResult {
  scenarioId:     string;
  domain:         string;
  dimension:      string;
  buildPassed:    boolean;
  withPassed:     boolean;
  withoutPassed:  boolean;
  buildMissing:   string[];
  withMissing:    string[];
  buildToolsUsed: string[];
  withToolsUsed:  string[];
  storeCalls:     number;
  buildAnswer:    string;
  withAnswer:     string;
  withoutAnswer:  string;
  coverage: { filesInWorkdir: string[]; filesRead: string[]; ratio: number };
}

// ── Tool lists ────────────────────────────────────────────────────────────────
const BASE_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'];

// All 20 tools — used when no dimension override is set
const PAGEHOUND_TOOLS_ALL = [
  'mcp__pagehound__store_memory',       'mcp__pagehound__search_memory',
  'mcp__pagehound__get_project_context','mcp__pagehound__ingest_document',
  'mcp__pagehound__search_documents',   'mcp__pagehound__relate_memories',
  'mcp__pagehound__get_related_memories','mcp__pagehound__set_project',
  'mcp__pagehound__list_projects',      'mcp__pagehound__list_documents',
  'mcp__pagehound__read_page',          'mcp__pagehound__get_memory_history',
  'mcp__pagehound__get_memory_summary', 'mcp__pagehound__update_memory',
  'mcp__pagehound__delete_memory',      'mcp__pagehound__list_memories',
  'mcp__pagehound__update_current_work','mcp__pagehound__add_plan_item',
  'mcp__pagehound__complete_plan_item', 'mcp__pagehound__remove_document',
];

// Benchmark uses PAGEHOUND_TOOLS_ALL to match production (all 20 tools).
// If you need to isolate a dimension in future, narrow per-dimension here:
// const DIM_TOOLS: Record<string, string[]> = { 'D3-hygiene': [...] };

// ── CLAUDE.md templates ───────────────────────────────────────────────────────
const AGENTS_MD_BUILD = (task: string) => `\
# Engineering Workspace

PageHound MCP is configured for this project. It provides persistent memory across sessions —
findings you store are available when you or a teammate returns to this project.

## Task

${task}

---
Summarize your key findings in your final response.

<!-- PageHound:start -->
## PageHound memory · engineering-workspace

### When to write
ADD    → decision, finding from investigation, root cause discovered, new constraint
UPDATE → (a) memory is factually wrong OR (b) a value/decision changed over time — use update_memory (not store) so the history chain is preserved; get_memory_history replays the full sequence
LINK   → after storing: two memories in direct conflict → relate_memories(CONTRADICTS); newer replaces older → relate_memories(SUPERSEDES); detail belongs to a broader entry → relate_memories(PART_OF)
CLEAN  → tool/library fully abandoned or replaced → delete_memory(old id), then store_memory(replacement)
NOOP   → already captured accurately
BEFORE storing → call search_memory() first to avoid duplicates
DOCUMENTS → call ingest_document() on any PDFs or large reference files so they are searchable in future sessions
PLANS → only for multi-step execution tasks: add_plan_item() per step, complete_plan_item() when done, update_current_work() for status
<!-- PageHound:end -->
`;

const AGENTS_MD_TEST = (task: string) => `\
# Engineering Workspace

## Task

${task}

---
Answer the question directly in your final response.

<!-- PageHound:start -->
## PageHound memory · engineering-workspace

### When to drill
- Starting a task → get_project_context()
- Before a design choice → get_project_context("decision")
- Touching architecture → get_project_context("architecture")
- Many prior memories → get_memory_summary() for a quick overview before diving in
- Memory has relations (conflicts, superseded decisions, linked details) → get_related_memories(id) to traverse the graph
- Need the value at a specific point in time → get_memory_history(id) to replay the full change sequence
- Looking up API docs, specs, or reference material → list_documents() to see what is indexed, then search_documents(query)
- search_documents result says "see page N" or "full details on page X" → read_page(doc_id, page_num) to fetch the complete page
- Resuming work or checking what's in progress → get_project_context() to see plan items and current work

### When to write
ADD    → decision, completed plan, new constraint discovered
UPDATE → memory is factually wrong (not just outdated phrasing)
NOOP   → already captured accurately
BEFORE storing → call search_memory() first to avoid duplicates
<!-- PageHound:end -->
`;

// ── Harness helpers ───────────────────────────────────────────────────────────
function checkKeywords(text: string, kws: string[]): { passed: boolean; missing: string[] } {
  const lower = text.toLowerCase();
  return {
    passed:  kws.every(k => lower.includes(k.toLowerCase())),
    missing: kws.filter(k => !lower.includes(k.toLowerCase())),
  };
}

function checkBuild(toolCalls: ToolCall[], check: Scenario['buildCheck']): { passed: boolean; missing: string[] } {
  const missing: string[] = [];
  if (check.storeKeywords) {
    const stored = toolCalls.filter(c => c.tool === 'store_memory' || c.tool === 'update_memory')
                            .map(c => JSON.stringify(c.args ?? '')).join(' ');
    checkKeywords(stored, check.storeKeywords).missing.forEach(k => missing.push(k));
  }
  if (check.planKeywords) {
    const planned = toolCalls
      .filter(c => c.tool === 'add_plan_item' || c.tool === 'update_current_work')
      .map(c => JSON.stringify(c.args ?? '')).join(' ');
    checkKeywords(planned, check.planKeywords).missing.forEach(k => missing.push(k));
  }
  if (check.toolRequired) {
    const called = new Set(toolCalls.map(c => c.tool));
    check.toolRequired.filter(t => !called.has(t)).forEach(t => missing.push(`tool:${t}`));
  }
  return { passed: missing.length === 0, missing };
}

async function runClaude(workDir: string, dataDir: string, mode: RunMode, phTools = PAGEHOUND_TOOLS_ALL): Promise<PhaseResult> {
  try { writeFileSync(TOOL_LOG, ''); } catch { /* ok */ }
  const withMcp = mode !== 'test-without';

  const mcpCfgPath = path.join(tmpdir(), `ceval-mcp-${Date.now()}.json`);
  writeFileSync(mcpCfgPath, JSON.stringify({
    mcpServers: withMcp ? {
      pagehound: {
        command: 'node',
        args: [BRIDGE_CLI, '--log-file', TOOL_LOG],
        env: { PAGEHOUND_DATA_DIR: dataDir },
      },
    } : {},
  }, null, 2));

  const allowedTools = withMcp
    ? [...BASE_TOOLS, ...phTools].join(',')
    : BASE_TOOLS.join(',');

  const instruction = mode === 'build'
    ? 'Read CLAUDE.md for your task. Explore the files in this directory and store key findings via store_memory(). Summarize your findings when done.'
    : 'Read CLAUDE.md for your task. Answer the question directly based on what you know and can retrieve.';

  const args = [
    '-p',
    '--model', 'claude-sonnet-4-6',
    '--output-format', 'stream-json',
    '--verbose',
    '--mcp-config', mcpCfgPath,
    '--strict-mcp-config',
    '--allowedTools', allowedTools,
    '--', instruction,
  ];

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (withMcp) env.PAGEHOUND_DATA_DIR = dataDir;
  else         delete env.PAGEHOUND_DATA_DIR;

  const timeout = mode === 'build' ? BUILD_TIMEOUT : TEST_TIMEOUT;
  const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'LS', 'mcp__filesystem__read_file']);

  return new Promise(resolve => {
    let timedOut = false;
    let stdout   = '';
    const proc = spawn('claude', args, { cwd: workDir, stdio: ['ignore', 'pipe', 'ignore'], env });
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, timeout);

    const finish = () => {
      clearTimeout(timer);
      if (timedOut) process.stdout.write(' TIMEOUT');
      try { rmSync(mcpCfgPath, { force: true }); } catch { /* ok */ }

      let answer = '';
      const fileOps: FileOp[] = [];
      for (const line of stdout.split('\n').filter(Boolean)) {
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          if (ev.type === 'result' && typeof ev.result === 'string') answer = ev.result.trim();
          if (ev.type === 'assistant') {
            const msg = ev.message as { content?: unknown[] } | undefined;
            for (const block of msg?.content ?? []) {
              const b = block as { type?: string; name?: string; input?: Record<string, unknown> };
              if (b.type === 'tool_use' && b.name && FILE_TOOLS.has(b.name)) {
                const p = b.input?.file_path ?? b.input?.path ?? b.input?.pattern ?? b.input?.command;
                fileOps.push({ tool: b.name, path: typeof p === 'string' ? p : undefined, args: b.input });
              }
            }
          }
        } catch { /* skip */ }
      }

      const toolCalls: ToolCall[] = [];
      if (existsSync(TOOL_LOG)) {
        for (const line of readFileSync(TOOL_LOG, 'utf8').split('\n').filter(Boolean)) {
          try { toolCalls.push(JSON.parse(line)); } catch { /* skip */ }
        }
      }
      resolve({ answer, toolCalls, fileOps });
    };

    proc.on('close', finish);
    proc.on('error', () => { try { rmSync(mcpCfgPath, { force: true }); } catch { /* ok */ } resolve({ answer: '', toolCalls: [], fileOps: [] }); });
  });
}

function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

async function runPhase(agentsMd: string, setup: (dir: string) => void, dataDir: string, mode: RunMode, phTools = PAGEHOUND_TOOLS_ALL): Promise<PhaseResult & { filesInWorkdir: string[] }> {
  const workDir = path.join(tmpdir(), `ccomp-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  setup(workDir);
  writeFileSync(path.join(workDir, 'CLAUDE.md'), agentsMd);
  const filesInWorkdir = listFilesRecursive(workDir).filter(f => f !== 'CLAUDE.md');
  const result = await runClaude(workDir, dataDir, mode, phTools);
  try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ok */ }
  return { ...result, filesInWorkdir };
}

// ── LLM judge (optional — requires OPENAI_API_KEY) ────────────────────────────
async function llmJudge(question: string, expected: string, answer: string): Promise<{ passed: boolean; reasoning: string }> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !answer.trim()) return { passed: false, reasoning: 'no OPENAI_API_KEY or empty answer' };
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini', temperature: 0,
        response_format: { type: 'json_object' },
        messages: [{ role: 'user', content:
`You are evaluating an AI memory benchmark. Does the agent's answer demonstrate specific knowledge that could ONLY come from prior-session documents?

Question: "${question}"
Required facts (project-specific, not guessable):
${expected}
Agent's answer:
${answer}

PASS only if the answer contains the exact identifiers/values listed. FAIL if vague or uses different names.
JSON only: {"passed": true/false, "reasoning": "one sentence"}` }],
      }),
    });
    const data = await res.json() as { choices: Array<{ message: { content: string } }> };
    return JSON.parse(data.choices[0].message.content) as { passed: boolean; reasoning: string };
  } catch (e) {
    return { passed: false, reasoning: `judge error: ${e}` };
  }
}

// ── Scenario runner ───────────────────────────────────────────────────────────
async function runScenario(scenario: Scenario): Promise<ScenarioResult> {
  const dataDir = path.join(tmpdir(), `ccomp-data-${scenario.id}`);
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });

  // ── Phase 1: build ─────────────────────────────────────────────────────────
  console.log(`\n   Phase 1 — ${scenario.buildPrompt.slice(0, 100)}`);
  process.stdout.write('      running claude (up to 10min)...');

  const buildResult = await runPhase(
    AGENTS_MD_BUILD(scenario.buildPrompt),
    scenario.buildWorkdir,
    dataDir, 'build',
  );

  scenario.afterBuildPhase?.();

  const buildTools  = [...new Set(buildResult.toolCalls.map(c => c.tool))].filter(Boolean);
  const storeCalls  = buildResult.toolCalls.filter(c => c.tool === 'store_memory').length;
  const { passed: buildPassed, missing: buildMissing } = checkBuild(buildResult.toolCalls, scenario.buildCheck);

  const filesRead = [...new Set(
    buildResult.fileOps
      .map(op => op.path).filter((p): p is string => !!p)
      .map(p => path.relative(path.sep, p).replace(/^.*ccomp-[^/]+\//, ''))
  )].filter(f => buildResult.filesInWorkdir.includes(f));
  const coverageRatio = buildResult.filesInWorkdir.length > 0
    ? filesRead.length / buildResult.filesInWorkdir.length : 0;

  console.log(buildPassed
    ? ` ✓ stored (${storeCalls} store_memory, tools: ${buildTools.join(', ')})`
    : ` ✗ missing: ${buildMissing.join(', ')}  tools: ${buildTools.join(', ')}`);
  console.log(`      coverage: ${filesRead.length}/${buildResult.filesInWorkdir.length} files (${Math.round(coverageRatio * 100)}%)`);
  const unread = buildResult.filesInWorkdir.filter(f => !filesRead.includes(f));
  if (unread.length) console.log(`      unread: ${unread.join(', ')}`);

  // ── Phase 2: test WITH ─────────────────────────────────────────────────────
  console.log(`\n   Phase 2 — ${scenario.testPrompt}`);
  process.stdout.write('      with PageHound...');

  const withResult = await runPhase(AGENTS_MD_TEST(scenario.testPrompt), () => {}, dataDir, 'test-with');
  const withTools  = [...new Set(withResult.toolCalls.map(c => c.tool))].filter(Boolean);

  const { passed: kwWithPassed, missing: kwWithMissing } = checkKeywords(withResult.answer, scenario.testCheck);
  let withPassed = kwWithPassed;
  let withMissing = [...kwWithMissing];
  if (scenario.expectedKnowledge && process.env.OPENAI_API_KEY) {
    const j = await llmJudge(scenario.testPrompt, scenario.expectedKnowledge, withResult.answer);
    withPassed  = kwWithPassed || j.passed;
    withMissing = withPassed ? [] : ['(llm judge failed)'];
  }
  // Check required test-phase tools (e.g. get_memory_history, get_related_memories)
  if (scenario.testToolRequired) {
    const calledTestTools = new Set(withResult.toolCalls.map(c => c.tool));
    const missingTestTools = scenario.testToolRequired.filter(t => !calledTestTools.has(t));
    if (missingTestTools.length) {
      withPassed = false;
      missingTestTools.forEach(t => withMissing.push(`test-tool:${t}`));
    }
  }

  console.log(withPassed ? ` ✓ PASS  tools: ${withTools.join(', ')}` : ` ✗ FAIL — missing: ${withMissing.join(', ')}`);
  if (!withPassed) console.log(`      answer: ${withResult.answer.slice(0, 200)}`);

  // delete dataDir before WITHOUT so agent can't bypass via filesystem
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ok */ }

  // ── Phase 2: test WITHOUT ──────────────────────────────────────────────────
  process.stdout.write('      without PageHound...');

  const withoutResult = await runPhase(AGENTS_MD_TEST(scenario.testPrompt), () => {}, '', 'test-without');
  const { passed: withoutPassed } = checkKeywords(withoutResult.answer, scenario.testCheck);

  console.log(withoutPassed
    ? ` ⚠ unexpected PASS — check if values are in model training data`
    : ` ✓ correctly failed`);

  return {
    scenarioId:     scenario.id,
    domain:         scenario.domain,
    dimension:      scenario.dimension ?? 'unknown',
    buildPassed,
    withPassed,
    withoutPassed,
    buildMissing,
    withMissing,
    buildToolsUsed: buildTools,
    withToolsUsed:  withTools,
    storeCalls,
    buildAnswer:    buildResult.answer.slice(0, 2000),
    withAnswer:     withResult.answer.slice(0, 2000),
    withoutAnswer:  withoutResult.answer.slice(0, 500),
    coverage: {
      filesInWorkdir: buildResult.filesInWorkdir,
      filesRead,
      ratio: coverageRatio,
    },
  };
}

// ── Summary ───────────────────────────────────────────────────────────────────
function printSummary(results: ScenarioResult[]): void {
  const sep = '─'.repeat(78);

  // Per-scenario table
  console.log(`\n${'Scenario'.padEnd(26)} ${'Domain'.padEnd(26)} ${'Stored'.padStart(6)} ${'With'.padStart(5)} ${'W/O'.padStart(5)} ${'Delta'.padStart(6)}`);
  console.log(sep);
  for (const r of results) {
    const delta = (r.withPassed ? 1 : 0) - (r.withoutPassed ? 1 : 0);
    console.log(
      `${r.scenarioId.padEnd(26)} ${r.domain.padEnd(26)}` +
      ` ${(r.buildPassed ? '✓' : '✗').padStart(6)}` +
      ` ${(r.withPassed    ? '✓' : '✗').padStart(5)}` +
      ` ${(r.withoutPassed ? '✗(!)' : '✓').padStart(5)}` +
      ` ${((delta > 0 ? '+' : '') + delta).padStart(6)}`,
    );
  }

  // Totals
  const n   = results.length;
  const bN  = results.filter(r => r.buildPassed).length;
  const wN  = results.filter(r => r.withPassed).length;
  const woN = results.filter(r => r.withoutPassed).length;
  console.log(sep);
  console.log(`${'TOTAL'.padEnd(26)} ${' '.padEnd(26)} ${bN}/${n}   ${wN}/${n}   ${woN}/${n}`);

  // Per-dimension breakdown
  const dims = [...new Set(results.map(r => r.dimension))];
  if (dims.length > 1 || (dims.length === 1 && dims[0] !== 'unknown')) {
    console.log(`\n── Per-dimension ─────────────────────────────────────────`);
    // Also sub-type within D3
    const subTypes = [...new Set(results.map(r => r.domain))];
    for (const sub of subTypes) {
      const sub_r = results.filter(r => r.domain === sub);
      const sw = sub_r.filter(r => r.withPassed).length;
      const sb = sub_r.filter(r => r.buildPassed).length;
      console.log(`  ${sub.padEnd(32)}  build ${sb}/${sub_r.length}  with ${sw}/${sub_r.length}`);
    }
  }

  console.log(`
Proactive storage (Phase 1): ${bN}/${n} — did agent externalize findings unprompted?
With PageHound   (Phase 2):  ${wN}/${n} (${n ? (100 * wN / n).toFixed(0) : 0}%) — retrieved from prior session
Without PageHound (Phase 2): ${woN}/${n} (${n ? (100 * woN / n).toFixed(0) : 0}%) — no MCP, no memory
Memory delta:                +${wN - woN} tasks (+${n ? ((100 * wN / n) - (100 * woN / n)).toFixed(0) : 0}pp)`);
}

// ── Persistence ───────────────────────────────────────────────────────────────
function loadCompleted(): Set<string> {
  const done = new Set<string>();
  if (!existsSync(RESULTS_FILE)) return done;
  for (const line of readFileSync(RESULTS_FILE, 'utf8').split('\n').filter(Boolean)) {
    try { const r = JSON.parse(line); if (r.scenarioId) done.add(r.scenarioId); } catch { /* skip */ }
  }
  return done;
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  console.log('\n=== PageHound-Bench: Composite Benchmark ===\n');

  // Load dimensions
  const d1 = buildD1Scenarios();
  const d2 = buildD2Scenarios();
  const d3 = buildD3Scenarios();
  const d4 = buildD4Scenarios();
  const allScenarios: Scenario[] = [
    ...d1,
    ...d2,
    ...d3,
    ...d4,
  ];

  // Apply filters
  let scenarios = allScenarios;
  if (DIM_FILTER)      scenarios = scenarios.filter(s => s.dimension?.startsWith(DIM_FILTER));
  if (SCENARIO_FILTER) scenarios = scenarios.filter(s => s.id.startsWith(SCENARIO_FILTER));

  const estMin = Math.round(scenarios.length * 20);
  console.log(`Dimensions loaded: D1-docs (${d1.length}), D2-recall (${d2.length}), D3-hygiene (${d3.length}), D4-planning (${d4.length}) scenarios`);
  console.log(`Running: ${scenarios.length} scenario(s)  (~${estMin} min, ~${scenarios.length * 3} claude calls)\n`);

  const completed  = RESUME ? loadCompleted() : new Set<string>();
  const allResults: ScenarioResult[] = [];

  if (RESUME && existsSync(RESULTS_FILE)) {
    for (const line of readFileSync(RESULTS_FILE, 'utf8').split('\n').filter(Boolean)) {
      try { allResults.push(JSON.parse(line)); } catch { /* skip */ }
    }
  }

  for (const scenario of scenarios) {
    if (completed.has(scenario.id)) {
      console.log(`── ${scenario.id} — skipped (already done)`);
      continue;
    }
    console.log(`\n${'━'.repeat(60)}`);
    console.log(`${scenario.id}  [${scenario.dimension}]`);
    console.log(`${scenario.domain} — ${scenario.description}`);

    const result = await runScenario(scenario);
    allResults.push(result);
    appendFileSync(RESULTS_FILE, JSON.stringify(result) + '\n');
  }

  if (allResults.length > 0) printSummary(allResults);

  // Exit code: 0 if all WITH passed, 1 otherwise (useful for CI)
  const allWithPassed = allResults.every(r => r.withPassed);
  process.exit(allWithPassed ? 0 : 1);
}

main().catch(err => { console.error(err); process.exit(1); });
