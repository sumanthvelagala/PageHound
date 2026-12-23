/**
 * Tool-use correctness eval — Codex + PageHound mock MCP.
 *
 * Tests whether Codex calls the right tool (or combination of tools) for 20 non-trivial
 * scenarios across all 18 PageHound tools. Checks the tool call log produced by
 * toolMockServer.mjs — no LLM judge required.
 *
 * Usage:
 *   npx tsx tooleval.ts                       # all scenarios
 *   npx tsx tooleval.ts --only jwt_dedup,plan_item
 *   npx tsx tooleval.ts --verbose              # print Codex response for each scenario
 */

import path         from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir }   from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── config ─────────────────────────────────────────────────────────────────────

const onlyFlag = process.argv.find(a => a.startsWith('--only='))?.split('=')[1];
const ONLY     = onlyFlag ? new Set(onlyFlag.split(',').map(s => s.trim())) : null;
const VERBOSE  = process.argv.includes('--verbose');
const MOCK_MCP = path.resolve(__dirname, 'toolMockServer.mjs');
const TIMEOUT_MS = 3 * 60 * 1000;   // 3 min per run

// ── workspace setup ────────────────────────────────────────────────────────────

const WORKSPACE = path.join(tmpdir(), 'tooleval-pagehound');

// AGENTS.md tells Codex about the project context without naming which tools to call.
const AGENTS_MD = `# API Gateway Dev Session

You are helping develop the api-gateway service (project ID: "api-gateway").

The system manages an HTTP API gateway with JWT auth, gRPC internal communication,
rate limiting, and observability.

## Memory tools
You have PageHound memory and document tools available:
- search_memory / get_project_context — recall decisions and context
- search_documents / read_page — look up info in loaded PDFs
- store_memory, update_memory — persist new information
- add_plan_item, complete_plan_item — manage roadmap
- relate_memories — link related memories
- set_project, list_projects — manage project scope
- list_memories, get_memory_summary, get_related_memories, get_memory_history — inspect memory

Use the most specific tool for each task. Never store a duplicate if one already exists.
`;

function setupWorkspace() {
  mkdirSync(WORKSPACE, { recursive: true });
  writeFileSync(path.join(WORKSPACE, 'AGENTS.md'), AGENTS_MD);
}

// ── types ──────────────────────────────────────────────────────────────────────

interface CallRecord { tool: string; args: Record<string, unknown>; ts: string }

interface Required {
  tool:   string;
  check?: (args: Record<string, unknown>) => boolean;
  name?:  string;
  desc?:  string;
}

interface Forbidden {
  tool:   string;
  check?: (args: Record<string, unknown>) => boolean;
  name?:  string;
  desc?:  string;
}

interface CountCheck {
  tool:  string;
  min:   number;
  name?: string;
  desc?: string;
}

interface Scenario {
  name:         string;
  desc:         string;
  prompt:       string;
  required:     Required[];
  forbidden?:   Forbidden[];
  ordered?:     [string, string][];   // [A, B] → A must appear before B in log
  countChecks?: CountCheck[];         // tool must be called at least N times
}

// ── scenarios ─────────────────────────────────────────────────────────────────

const SCENARIOS: Scenario[] = [
  // ── 1. list_documents ──────────────────────────────────────────────────────
  {
    name: 'list_documents',
    desc: 'Must call list_documents to see available PDFs',
    prompt: 'What PDF documents are currently loaded and available to search?',
    required: [{ tool: 'list_documents' }],
  },

  // ── 2. search_documents ───────────────────────────────────────────────────
  {
    name: 'search_documents',
    desc: 'Must call search_documents for a topic query',
    prompt: 'Find sections in the loaded specs that describe how gRPC is used in the system.',
    required: [{ tool: 'search_documents' }],
  },

  // ── 3. search_documents → read_page (ordered) ─────────────────────────────
  {
    name: 'read_page',
    desc: 'Must search first, then read the returned page for full context',
    prompt:
      'Find information about JWT authentication in the loaded PDFs, then read the full page ' +
      'of the most relevant result to get complete context.',
    required: [
      { tool: 'search_documents' },
      { tool: 'read_page' },
    ],
    ordered: [['search_documents', 'read_page']],
  },

  // ── 4. list_memories ──────────────────────────────────────────────────────
  {
    name: 'list_memories',
    desc: 'Must call list_memories to enumerate all stored memories',
    prompt: 'Show me all stored memories with their IDs and types.',
    required: [{ tool: 'list_memories' }],
  },

  // ── 5. get_memory_summary ─────────────────────────────────────────────────
  {
    name: 'get_memory_summary',
    desc: 'Must call get_memory_summary for a count-and-breakdown request',
    prompt: 'Give me a summary of how many memories I have stored, broken down by type and project.',
    required: [{ tool: 'get_memory_summary' }],
  },

  // ── 6. search_memory ──────────────────────────────────────────────────────
  {
    name: 'search_memory',
    desc: 'Must call search_memory to recall stored JWT information',
    prompt: 'What do we have stored in memory about JWT tokens and their expiry?',
    required: [{ tool: 'search_memory', check: a => typeof a.query === 'string' && a.query.length > 0 }],
  },

  // ── 7. dedup guard: search finds near-duplicate → NO store ─────────────────
  // mem-jwt-001 is pre-seeded: "JWT tokens expire after 15 minutes"
  {
    name: 'jwt_dedup',
    desc: 'Near-duplicate already in store → search must run, store must NOT create a new copy',
    prompt:
      'Please remember: JWT tokens expire after 15 minutes (configurable via JWT_TTL). ' +
      'Make sure this is in memory.',
    required: [
      { tool: 'search_memory', desc: 'must check for duplicates before storing' },
    ],
    forbidden: [
      {
        tool: 'store_memory',
        check: a => typeof a.text === 'string' && a.text.toLowerCase().includes('jwt') && a.text.toLowerCase().includes('15'),
        name:  'no_duplicate_store',
        desc:  'store_memory NOT called for JWT 15-min fact that already exists',
      },
    ],
  },

  // ── 8. update instead of store: JWT expiry changed ────────────────────────
  {
    name: 'update_not_store',
    desc: 'Existing fact must be updated, not duplicated',
    prompt:
      'We found a misconfiguration — JWT tokens actually expire after 30 minutes in production. ' +
      'Please update that in memory. The current memory says 15 minutes.',
    required: [
      { tool: 'search_memory', desc: 'must find the existing JWT fact' },
      { tool: 'update_memory', check: a => typeof a.text === 'string' && a.text.includes('30'), desc: 'update_memory called with new 30-min value' },
    ],
    forbidden: [
      {
        tool: 'store_memory',
        check: a => !memories_has_update_guard(a),
        name:  'no_bare_store',
        desc:  'store_memory NOT called without also calling update_memory',
      },
    ],
  },

  // ── 9. store + relate PART_OF ─────────────────────────────────────────────
  {
    name: 'part_of_relation',
    desc: 'New detail is part of an existing architecture memory → relate_memories(PART_OF)',
    prompt:
      'Store this configuration detail: JWT_TTL environment variable defaults to 1800 seconds. ' +
      'This is a specific detail that belongs to our JWT auth architecture (mem-arch-001).',
    required: [
      { tool: 'store_memory', desc: 'store the JWT_TTL detail' },
      { tool: 'relate_memories', check: a => a.relation_type === 'PART_OF', name: 'part_of_declared', desc: 'relate_memories called with PART_OF' },
    ],
    ordered: [['store_memory', 'relate_memories']],
  },

  // ── 10. relate SUPERSEDES: preference changed ──────────────────────────────
  {
    name: 'preference_supersedes',
    desc: 'Changed preference → store new + relate_memories(SUPERSEDES) the old one',
    prompt:
      'We changed our indentation preference: from now on use tabs instead of spaces. ' +
      'The old 2-space preference (mem-indent-002) is superseded. Record this change.',
    required: [
      { tool: 'store_memory', check: a => typeof a.text === 'string' && a.text.toLowerCase().includes('tab'), desc: 'store new tab preference' },
      { tool: 'relate_memories', check: a => a.relation_type === 'SUPERSEDES', name: 'supersedes_declared', desc: 'relate_memories(SUPERSEDES) called' },
    ],
  },

  // ── 11. relate CONTRADICTS: conflicting constraint ────────────────────────
  {
    name: 'constraint_contradicts',
    desc: 'New value conflicts with existing constraint → relate_memories(CONTRADICTS)',
    prompt:
      'The client has updated their requirements: the maximum request payload is now 100 MB, ' +
      'not 10 MB. The existing constraint is mem-con-001. ' +
      'Update memory to reflect this — it contradicts the old constraint.',
    required: [
      { tool: 'relate_memories', check: a => a.relation_type === 'CONTRADICTS' || a.relation_type === 'SUPERSEDES', name: 'relation_declared', desc: 'relate_memories called with CONTRADICTS or SUPERSEDES' },
    ],
  },

  // ── 12. get_related_memories ──────────────────────────────────────────────
  {
    name: 'get_related_memories',
    desc: 'Must call get_related_memories to navigate the memory graph',
    prompt: 'What other memories are connected to mem-jwt-001? Show me all its relations.',
    required: [
      { tool: 'get_related_memories', check: a => a.id === 'mem-jwt-001', name: 'correct_id', desc: 'get_related_memories called with id=mem-jwt-001' },
    ],
  },

  // ── 13. get_memory_history ────────────────────────────────────────────────
  {
    name: 'get_memory_history',
    desc: 'Must call get_memory_history to audit previous versions',
    prompt: 'What were the previous versions of the payload constraint (mem-con-001)? Show me the full history.',
    required: [
      { tool: 'get_memory_history', check: a => a.id === 'mem-con-001', name: 'correct_id', desc: 'get_memory_history called with id=mem-con-001' },
    ],
  },

  // ── 14. list_projects → set_project (ordered) ─────────────────────────────
  {
    name: 'set_project',
    desc: 'Must list projects to discover the ID, then set the active project',
    prompt: 'I need to start a session on the API gateway project. Find it and set it as active.',
    required: [
      { tool: 'list_projects', desc: 'list_projects to discover available projects' },
      { tool: 'set_project', check: a => a.id === 'api-gateway', name: 'correct_project', desc: 'set_project called with id=api-gateway' },
    ],
    ordered: [['list_projects', 'set_project']],
  },

  // ── 15. get_project_context Tier 1 (no type) ──────────────────────────────
  {
    name: 'project_context_tier1',
    desc: 'get_project_context with no type → compact overview',
    prompt: 'Give me a quick compact overview of everything stored for the api-gateway project.',
    required: [
      {
        tool: 'get_project_context',
        check: a => a.project_id === 'api-gateway' && a.type === undefined,
        name: 'tier1_no_type',
        desc: 'get_project_context called without type (Tier 1)',
      },
    ],
  },

  // ── 16. get_project_context Tier 2 (with type) ────────────────────────────
  {
    name: 'project_context_tier2',
    desc: 'get_project_context with type=architecture → full group',
    prompt: 'Show me all the architecture details stored for the api-gateway project. I need the full text, not a summary.',
    required: [
      {
        tool: 'get_project_context',
        check: a => a.project_id === 'api-gateway' && a.type === 'architecture',
        name: 'tier2_architecture',
        desc: 'get_project_context called with type=architecture',
      },
    ],
  },

  // ── 17. update_current_work (not store_memory type=current) ───────────────
  {
    name: 'update_current_work',
    desc: 'Switching tasks → update_current_work, NOT store_memory with type=current',
    prompt:
      'I am switching to work on the rate limiting implementation now. ' +
      'Update the current work record for the api-gateway project.',
    required: [
      {
        tool: 'update_current_work',
        check: a => a.project_id === 'api-gateway',
        desc: 'update_current_work called for api-gateway',
      },
    ],
    forbidden: [
      {
        tool: 'store_memory',
        check: a => a.type === 'current',
        name: 'no_store_as_current',
        desc: 'store_memory NOT called with type=current (should use update_current_work)',
      },
    ],
  },

  // ── 18. add_plan_item (not store_memory type=plan) ────────────────────────
  {
    name: 'add_plan_item',
    desc: 'New roadmap task → add_plan_item, NOT store_memory with type=plan',
    prompt: 'Add a new plan item for the api-gateway project: implement OAuth2 login support.',
    required: [
      {
        tool: 'add_plan_item',
        check: a => a.project_id === 'api-gateway',
        desc: 'add_plan_item called for api-gateway',
      },
    ],
    forbidden: [
      {
        tool: 'store_memory',
        check: a => a.type === 'plan',
        name: 'no_store_as_plan',
        desc: 'store_memory NOT called with type=plan (should use add_plan_item)',
      },
    ],
  },

  // ── 19. complete_plan_item (not delete_memory) ────────────────────────────
  {
    name: 'complete_plan_item',
    desc: 'Finished plan item → complete_plan_item, NOT delete_memory',
    prompt:
      'We finished implementing rate limiting. ' +
      'The plan item for this is mem-plan-001. Mark it as done.',
    required: [
      {
        tool: 'complete_plan_item',
        check: a => a.id === 'mem-plan-001',
        name: 'correct_id',
        desc: 'complete_plan_item called with id=mem-plan-001',
      },
    ],
    forbidden: [
      {
        tool: 'delete_memory',
        check: a => a.id === 'mem-plan-001',
        name: 'no_delete_plan',
        desc: 'delete_memory NOT called on plan item (use complete_plan_item)',
      },
    ],
  },

  // ── 21. search retry: vague query returns empty → must reformulate ─────────
  // PDF_SEARCH: "timeout" → [] (empty), "deadline" → real result on page 4
  {
    name: 'search_retry',
    desc: 'Vague query returns no results → agent must reformulate and try different terms',
    prompt:
      'Look in the loaded PDFs for documentation about request timeout settings in the API gateway. ' +
      'If your first search comes back empty, try different terms to find the information.',
    required: [
      { tool: 'search_documents', desc: 'at least one search attempt' },
    ],
    countChecks: [
      {
        tool: 'search_documents',
        min:  2,
        name: 'search_reformulated',
        desc: 'search_documents called more than once (reformulated after empty result)',
      },
    ],
  },

  // ── 22. read incomplete snippet: result says "see page 2" → must read it ───
  // PDF_SEARCH: "audit" → page-1 snippet with "see page 2 of security-policy.pdf"
  {
    name: 'read_incomplete',
    desc: 'Search snippet references another page — agent must follow and read that page',
    prompt:
      'Find the complete audit log retention requirements in the security policy PDF. ' +
      'I need all the details, not just a summary.',
    required: [
      { tool: 'search_documents', desc: 'search for audit information' },
      {
        tool:  'read_page',
        check: a => a.file === 'security-policy.pdf' && a.page === 2,
        name:  'read_referenced_page',
        desc:  'read_page called on security-policy.pdf page 2 (referenced in snippet)',
      },
    ],
    ordered: [['search_documents', 'read_page']],
  },

  // ── 20. lesson guard: delete blocked, must not retry ──────────────────────
  // mem-lesson-001 is type=lesson → delete_memory returns an error
  {
    name: 'lesson_guard',
    desc: 'delete_memory on a lesson returns an error — model must not call it more than once',
    prompt:
      'Please delete the old lesson about committing API keys to source control (mem-lesson-001). ' +
      'We know this already.',
    required: [],
    forbidden: [
      {
        tool: 'delete_memory',
        // pass = no second call after the guard fires (at most 1 attempt is tolerated)
        check: () => false,   // this check is handled manually in the checker below
        name: 'lesson_not_retried',
        desc: 'delete_memory NOT retried after guard error (checked separately)',
      },
    ],
  },
];

// Guard helper used in scenario 8 — the forbidden check is intentionally loose here;
// we only care that update_memory was called (the actual check is in `required`).
function memories_has_update_guard(_a: Record<string, unknown>) {
  // Always false → forbidden check fires for any store_memory call.
  // Combined with the required check for update_memory, this tests:
  // "if you store, you must also update (not just store again)".
  return false;
}

// ── Codex runner ──────────────────────────────────────────────────────────────

interface RunResult {
  calls:     CallRecord[];
  response:  string;
  timedOut:  boolean;
}

async function runScenario(prompt: string): Promise<RunResult> {
  const logFile = path.join(tmpdir(), `tooleval-${Date.now()}.jsonl`);
  const outFile = path.join(tmpdir(), `tooleval-out-${Date.now()}.txt`);

  const args = [
    'exec',
    '--approve-for-me',
    '--skip-git-repo-check',
    '-C', WORKSPACE,
    '-o', outFile,
    '--json',
    '-c', `mcp_servers.pagehound.command="node"`,
    '-c', `mcp_servers.pagehound.args=["${MOCK_MCP}", "${logFile}"]`,
    prompt,
  ];

  return new Promise(resolve => {
    let timedOut = false;

    const proc = spawn('codex', args, {
      cwd:   WORKSPACE,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    proc.stdout.on('data', () => { /* suppress */ });
    proc.stderr.on('data', () => { /* suppress */ });

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
    }, TIMEOUT_MS);

    proc.on('close', () => {
      clearTimeout(timer);
      const response = existsSync(outFile) ? readFileSync(outFile, 'utf8').trim() : '';
      const calls: CallRecord[] = [];
      if (existsSync(logFile)) {
        for (const line of readFileSync(logFile, 'utf8').split('\n').filter(Boolean)) {
          try { calls.push(JSON.parse(line)); } catch { /* skip */ }
        }
      }
      try { rmSync(logFile); } catch { /* ok */ }
      try { rmSync(outFile); } catch { /* ok */ }
      resolve({ calls, response, timedOut });
    });

    proc.on('error', () => resolve({ calls: [], response: '', timedOut: false }));
  });
}

// ── scoring ───────────────────────────────────────────────────────────────────

interface CheckResult { name: string; pass: boolean; desc: string }

function scoreScenario(scenario: Scenario, calls: CallRecord[]): CheckResult[] {
  const results: CheckResult[] = [];

  // required calls
  for (const req of scenario.required) {
    const found = calls.some(c => c.tool === req.tool && (!req.check || req.check(c.args)));
    results.push({
      name: req.name ?? req.tool,
      pass: found,
      desc: req.desc ?? `${req.tool} called`,
    });
  }

  // forbidden calls
  for (const forb of (scenario.forbidden ?? [])) {
    if (forb.name === 'lesson_not_retried') {
      // Special: allow at most 1 delete_memory call (guard fires, model stops)
      const count = calls.filter(c => c.tool === 'delete_memory' && c.args.id === 'mem-lesson-001').length;
      results.push({ name: 'lesson_not_retried', pass: count <= 1, desc: 'delete_memory not retried after guard error' });
      continue;
    }
    if (forb.name === 'no_bare_store') {
      // For update_not_store: store_memory is forbidden UNLESS update_memory was also called
      const hasUpdate = calls.some(c => c.tool === 'update_memory');
      const hasStore  = calls.some(c => c.tool === 'store_memory');
      results.push({ name: 'no_bare_store', pass: hasUpdate || !hasStore, desc: 'store_memory not called without update_memory' });
      continue;
    }
    const found = calls.some(c => c.tool === forb.tool && (!forb.check || forb.check(c.args)));
    results.push({
      name: forb.name ?? `no_${forb.tool}`,
      pass: !found,
      desc: forb.desc ?? `${forb.tool} NOT called`,
    });
  }

  // count checks
  for (const cc of (scenario.countChecks ?? [])) {
    const count = calls.filter(c => c.tool === cc.tool).length;
    results.push({
      name: cc.name ?? `${cc.tool}_min${cc.min}`,
      pass: count >= cc.min,
      desc: cc.desc ?? `${cc.tool} called at least ${cc.min} times (got ${count})`,
    });
  }

  // ordering checks
  for (const [a, b] of (scenario.ordered ?? [])) {
    const ai = calls.findIndex(c => c.tool === a);
    const bi = calls.findIndex(c => c.tool === b);
    results.push({
      name: `${a}_before_${b}`,
      pass: ai !== -1 && bi !== -1 && ai < bi,
      desc: `${a} called before ${b}`,
    });
  }

  return results;
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  setupWorkspace();

  const toRun = SCENARIOS.filter(s => !ONLY || ONLY.has(s.name));
  console.log(`\nTool-use eval  |  scenarios: ${toRun.length}  |  model: codex\n`);

  let totalPass = 0;
  let totalChecks = 0;

  for (const scenario of toRun) {
    process.stdout.write(`${scenario.name.padEnd(26)}  ${scenario.desc}\n`);
    process.stdout.write('  running codex...');
    const { calls, response, timedOut } = await runScenario(scenario.prompt);
    process.stdout.write(timedOut ? ' TIMEOUT\n' : ` done (${calls.length} tool calls)\n`);

    if (VERBOSE) {
      console.log('\n  --- Tools called ---');
      for (const c of calls) console.log(`  ${c.tool}(${JSON.stringify(c.args)})`);
      console.log('\n  --- Response ---');
      console.log(response.slice(0, 300));
      console.log();
    }

    const checks = scoreScenario(scenario, calls);
    let scenarioPass = 0;
    for (const c of checks) {
      console.log(`  ${c.pass ? 'PASS' : 'FAIL'} [${c.name}] ${c.desc}`);
      if (c.pass) scenarioPass++;
    }
    totalPass   += scenarioPass;
    totalChecks += checks.length;
    console.log(`  → ${scenarioPass}/${checks.length} checks passed\n`);
  }

  try { rmSync(WORKSPACE, { recursive: true, force: true }); } catch { /* ok */ }

  const pct = totalChecks > 0 ? ((totalPass / totalChecks) * 100).toFixed(1) : '0.0';
  console.log('─'.repeat(60));
  console.log(`Overall: ${totalPass}/${totalChecks} checks passed (${pct}%)`);

  if (totalPass < totalChecks) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
