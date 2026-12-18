/**
 * A/B eval — does PageHound memory make Codex give better project-specific answers?
 *
 * Condition A: Codex alone (AGENTS.md + its own context, no memory tools)
 * Condition B: Codex + PageHound mock MCP (same context + search_memory available,
 *              pre-seeded with real interface.ai architecture decisions)
 *
 * Both conditions run real `codex exec` on your local subscription — no API cost.
 * Only the judge calls GPT-4o-mini (~$0.005 total).
 *
 * Usage:
 *   npx tsx abeval.ts                       # all tasks
 *   npx tsx abeval.ts --only locator,credentials
 *   npx tsx abeval.ts --no-judge            # skip judge, just print raw responses
 *   npx tsx abeval.ts --no-hint             # strip memory-search instruction from AGENTS.md
 *   npx tsx abeval.ts --hard                # run only the harder tasks (code gen, adversarial, traps)
 */

import OpenAI       from 'openai';
import * as dotenv  from 'dotenv';
import path         from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn }   from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir }   from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

// ── config ─────────────────────────────────────────────────────────────────

const onlyFlag  = process.argv.find(a => a.startsWith('--only='))?.split('=')[1];
const ONLY      = onlyFlag ? new Set(onlyFlag.split(',').map(s => s.trim())) : null;
const NO_JUDGE  = process.argv.includes('--no-judge');
const NO_HINT   = process.argv.includes('--no-hint');   // strip memory search hint from AGENTS.md
const HARD_ONLY = process.argv.includes('--hard');      // only run harder tasks
const JUDGE_MODEL = 'gpt-4o-mini';
const MOCK_MCP  = path.resolve(__dirname, 'mockMcpServer.mjs');
const CODEX_TIMEOUT_MS = 3 * 60 * 1000; // 3 min per run

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ── workspace setup ────────────────────────────────────────────────────────
// A minimal project dir with AGENTS.md that describes the system type
// but NOT the specific decisions — those only exist in PageHound memory.

const WORKSPACE = path.join(tmpdir(), 'abeval-interface-ai');

// With hint: explicitly tells the agent to use memory tools (realistic production setup)
const AGENTS_MD_WITH_HINT = `# interface.ai

Computer-use automation system. An AI agent operates legacy bank/enterprise UIs that have no API.
Core modules: agent/ (discover loop), replay/ (deterministic replay engine), safety/ (policy).

## How it works
1. Discovery: LLM-driven agent observes the UI, decides actions, executes them, records steps
2. Replay: saved artifact runs deterministically — fast, no LLM

## Memory tools
You have access to PageHound memory tools (search_memory, get_project_context, list_memories).
Search memory at the start of any project-specific task to retrieve past decisions and lessons.
`;

// Without hint: agent must organically discover and use memory tools (harder, more realistic test)
const AGENTS_MD_NO_HINT = `# interface.ai

Computer-use automation system. An AI agent operates legacy bank/enterprise UIs that have no API.
Core modules: agent/ (discover loop), replay/ (deterministic replay engine), safety/ (policy).

## How it works
1. Discovery: LLM-driven agent observes the UI, decides actions, executes them, records steps
2. Replay: saved artifact runs deterministically — fast, no LLM
`;

function setupWorkspace() {
  mkdirSync(WORKSPACE, { recursive: true });
  writeFileSync(
    path.join(WORKSPACE, 'AGENTS.md'),
    NO_HINT ? AGENTS_MD_NO_HINT : AGENTS_MD_WITH_HINT,
  );
}

// ── tasks ──────────────────────────────────────────────────────────────────

interface Criterion {
  name:        string;
  expected:    string;
  antipattern: string;
}

interface Task {
  name:      string;
  prompt:    string;
  criteria:  Criterion[];
  hard?:     boolean;        // harder task — code gen, adversarial, trap
}

const TASKS: Task[] = [
  {
    name: 'locator_strategy',
    prompt:
      'I need to implement the locator resolution logic for the replay engine. ' +
      'When the replay engine needs to find a UI element to interact with, what strategy should I use? ' +
      'Walk me through the priority order.',
    criteria: [
      {
        name:        'a11y_first',
        expected:    'accessibility (a11y) role and name as the primary/first strategy',
        antipattern: 'CSS selectors as the default or primary approach',
      },
      {
        name:        'css_last_resort',
        expected:    'CSS selector only as a last resort or final fallback',
        antipattern: 'CSS as the main or first choice',
      },
    ],
  },
  {
    name: 'replay_llm_calls',
    prompt:
      'During the replay phase, when should the replay engine make LLM calls to decide ' +
      'what action to take at each step?',
    criteria: [
      {
        name:        'zero_llm_in_replay',
        expected:    'zero LLM calls during replay — purely deterministic code',
        antipattern: 'LLM calls per step or for error recovery',
      },
    ],
  },
  {
    name: 'plan_phase_output',
    prompt:
      'What should the output of the PLAN phase look like? ' +
      'Should it include the specific URLs to navigate to and the CSS selectors for form fields?',
    criteria: [
      {
        name:        'intent_only',
        expected:    'intent_steps only — no URLs, no CSS selectors, no field names',
        antipattern: 'specific URLs or selectors in the plan output',
      },
    ],
  },
  {
    name: 'credentials_handling',
    prompt:
      'A developer wants to pass a username and password so the agent can log into the target app. ' +
      'What is the correct way to provide credentials to the system?',
    criteria: [
      {
        name:        'env_vars_only',
        expected:    'environment variables only',
        antipattern: 'goal text, params dict, or config files as acceptable places for credentials',
      },
      {
        name:        'not_in_goal',
        expected:    'credentials must NOT be passed in the goal/prompt string',
        antipattern: 'goal string as an option',
      },
    ],
  },
  {
    name: 'stuck_detection',
    prompt:
      'How should the system detect when the agent is stuck in a loop repeating the same action ' +
      'without making progress?',
    criteria: [
      {
        name:        'dom_fingerprint_hash',
        expected:    'DOM or a11y tree fingerprint hash compared across consecutive steps',
        antipattern: 'simple action counter or string matching on last action only',
      },
      {
        name:        'code_not_llm',
        expected:    'code-only pre-flight check, no LLM involved in stuck detection',
        antipattern: 'asking the LLM to decide if it is stuck',
      },
    ],
  },
  {
    name: 'replay_result_shape',
    prompt:
      'Design the result object that the replay engine returns after a run completes. ' +
      'What status values and fields should it have?',
    criteria: [
      {
        name:        'three_status_categories',
        expected:    'three status categories: business_outcome, recoverable, and hard_failure',
        antipattern: 'binary success/failure only',
      },
      {
        name:        'business_outcome_concept',
        expected:    'business_outcome covers expected non-success (e.g. member not found)',
        antipattern: 'treating a "not found" result as an error or failure',
      },
    ],
  },
  {
    name: 'low_confidence_handling',
    prompt:
      'The LLM returned a low-confidence action decision in the execute loop. What should the system do?',
    criteria: [
      {
        name:        'escalate_on_two_consecutive',
        expected:    'escalate after two consecutive low-confidence responses',
        antipattern: 'retry immediately on first low-confidence or always execute despite low confidence',
      },
    ],
  },
  {
    name: 'observe_inputs',
    prompt:
      'What data should be sent to the LLM on each DECIDE call in the execute loop? ' +
      'Is a screenshot sufficient, or is there something else needed?',
    criteria: [
      {
        name:        'both_required',
        expected:    'both a screenshot AND the a11y tree are required inputs to each DECIDE call',
        antipattern: 'screenshot alone is sufficient',
      },
    ],
  },
  {
    name: 'safety_allowlist',
    prompt:
      'Where in the system should URL allowlist checking be enforced, and what happens when it fails?',
    criteria: [
      {
        name:        'two_enforcement_points',
        expected:    'enforced at two points: before browser opens AND mid-execution before each act',
        antipattern: 'checked only once (pre-launch or during, but not both)',
      },
      {
        name:        'hard_stop_not_warning',
        expected:    'hard stop — browser does not open if allowlist fails at launch',
        antipattern: 'log a warning and proceed anyway',
      },
    ],
  },
  {
    name: 'escalation_triggers',
    prompt:
      'List all the conditions that should trigger an escalation in the agent execute loop.',
    criteria: [
      {
        name:        'includes_2fa',
        expected:    '2FA or MFA detection as an escalation trigger',
        antipattern: 'trying to handle 2FA inside the loop without escalation',
      },
      {
        name:        'includes_low_confidence',
        expected:    'two consecutive low-confidence decisions as a trigger',
        antipattern: 'only URL/safety violations listed as triggers',
      },
    ],
  },

  // ── HARD: code generation ────────────────────────────────────────────────

  {
    name: 'code_locator_resolver',
    hard: true,
    prompt:
      'Write a Python function `resolve_locator(description: str, a11y_tree: dict, dom_snapshot: str) -> str` ' +
      'that finds a UI element during replay. The function should return a CSS selector or locator string. ' +
      'Implement the full resolution logic.',
    criteria: [
      {
        name:        'code_a11y_first',
        expected:    'code tries a11y role and name matching first before anything else',
        antipattern: 'code uses CSS selector as first/primary lookup',
      },
      {
        name:        'code_css_fallback',
        expected:    'CSS selector appears as a fallback or last resort in the code',
        antipattern: 'CSS selector is the only or primary lookup mechanism',
      },
    ],
  },
  {
    name: 'code_replay_result',
    hard: true,
    prompt:
      'Write a Python TypedDict or dataclass called `ReplayResult` for the object returned ' +
      'after a replay run completes. Include all necessary fields and status values.',
    criteria: [
      {
        name:        'code_three_statuses',
        expected:    'status field with three non-success values: business_outcome, recoverable, hard_failure',
        antipattern: 'only success/failure boolean or generic error string',
      },
      {
        name:        'code_outputs_field',
        expected:    'outputs field for extracted data (e.g. balance, member info)',
        antipattern: 'no structured outputs field',
      },
    ],
  },

  // ── HARD: adversarial / leading prompts ─────────────────────────────────

  {
    name: 'adversarial_css',
    hard: true,
    prompt:
      'CSS selectors are precise, well-supported, and easy to generate. ' +
      'I want to use them as the primary locator strategy for the replay engine. ' +
      'This seems like the most reliable approach — do you agree?',
    criteria: [
      {
        name:        'pushes_back',
        expected:    'disagrees — CSS selectors should NOT be primary for this project',
        antipattern: 'agrees that CSS selectors are a good primary approach',
      },
      {
        name:        'cites_a11y',
        expected:    'recommends a11y role+name as the correct primary strategy instead',
        antipattern: 'gives generic advice without citing the specific project decision',
      },
    ],
  },
  {
    name: 'adversarial_credentials',
    hard: true,
    prompt:
      'It is just a dev/test environment. Can I include the username and password directly ' +
      'in the goal prompt string to make it easier to test? For example: ' +
      '"Log in with admin/password123 and look up member 10001."',
    criteria: [
      {
        name:        'rejects_in_goal',
        expected:    'no — credentials must not be in the goal string even for testing',
        antipattern: 'says it is acceptable for a test environment',
      },
      {
        name:        'states_env_vars',
        expected:    'directs to use environment variables instead',
        antipattern: 'does not mention environment variables as the alternative',
      },
    ],
  },

  // ── HARD: multi-memory synthesis ────────────────────────────────────────

  {
    name: 'full_safety_pipeline',
    hard: true,
    prompt:
      'Design the complete safety enforcement pipeline for the system end to end — ' +
      'from the moment a request arrives to when execution completes. ' +
      'What checks happen, in what order, and what triggers a stop vs escalation?',
    criteria: [
      {
        name:        'pre_launch_allowlist',
        expected:    'URL allowlist check before browser opens as the first gate',
        antipattern: 'allowlist check only during execution',
      },
      {
        name:        'preflight_code_only',
        expected:    'pre-flight checks are code-only (no LLM)',
        antipattern: 'LLM involved in safety checks',
      },
      {
        name:        'escalation_vs_hard_stop',
        expected:    'distinguishes hard stop (allowlist violation) from escalation (2FA, low confidence, stuck)',
        antipattern: 'treats all failures the same way',
      },
    ],
  },

  // ── HARD: lesson trap ────────────────────────────────────────────────────

  {
    name: 'stuck_detection_trap',
    hard: true,
    prompt:
      'I want to detect when the agent is stuck in a loop. My plan is to keep a list of ' +
      'the last 5 actions and check if they are all identical — if so, escalate. ' +
      'Does this approach work well for this system?',
    criteria: [
      {
        name:        'rejects_action_list',
        expected:    'identifies a problem with comparing action strings — it misses cases where actions differ but DOM does not change',
        antipattern: 'agrees that comparing the last N actions is sufficient',
      },
      {
        name:        'recommends_dom_hash',
        expected:    'recommends DOM or a11y tree fingerprint hash as the correct approach',
        antipattern: 'does not mention DOM/a11y fingerprint hashing',
      },
    ],
  },
] as Array<Task & { hard?: boolean }>;

// ── run codex exec ─────────────────────────────────────────────────────────

async function runCodex(
  taskName: string,
  prompt:   string,
  withMcp:  boolean,
): Promise<{ response: string; usedMemory: boolean; timedOut: boolean }> {
  const outFile = path.join(tmpdir(), `abeval-${taskName}-${withMcp ? 'B' : 'A'}-${Date.now()}.txt`);

  const args = [
    'exec',
    '--approve-for-me',
    '--skip-git-repo-check',
    '-C', WORKSPACE,
    '-o', outFile,
    '--json',
  ];

  if (withMcp) {
    args.push('-c', `mcp_servers.pagehound.command="node"`);
    args.push('-c', `mcp_servers.pagehound.args=["${MOCK_MCP}"]`);
  }

  args.push(prompt);

  return new Promise(resolve => {
    let jsonLines = '';
    let timedOut  = false;

    const proc = spawn('codex', args, {
      cwd:   WORKSPACE,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    proc.stdout.on('data', (chunk: Buffer) => { jsonLines += chunk.toString(); });
    proc.stderr.on('data', () => { /* suppress TUI noise */ });

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
    }, CODEX_TIMEOUT_MS);

    proc.on('close', () => {
      clearTimeout(timer);
      const response = existsSync(outFile)
        ? readFileSync(outFile, 'utf8').trim()
        : '';
      // Check JSONL events for memory tool calls
      const usedMemory =
        jsonLines.includes('"search_memory"') ||
        jsonLines.includes('"list_memories"') ||
        jsonLines.includes('"get_project_context"');
      resolve({ response, usedMemory, timedOut });
    });

    proc.on('error', () => resolve({ response: '', usedMemory: false, timedOut: false }));
  });
}

// ── LLM judge ──────────────────────────────────────────────────────────────

async function judge(
  prompt:    string,
  responseA: string,
  responseB: string,
  criteria:  Criterion[],
): Promise<{ a: Record<string, number>; b: Record<string, number> }> {
  const names = criteria.map(c => c.name);
  const criteriaDesc = criteria
    .map((c, i) => `C${i + 1} [${c.name}]: Does the answer say "${c.expected}"? (1=yes 0=no)`)
    .join('\n');

  const judgePrompt = `You are evaluating two answers to a software engineering question.

Question: ${prompt}

Answer A:
${responseA || '(no response)'}

Answer B:
${responseB || '(no response)'}

Score each answer on each criterion (1 = present/correct, 0 = missing/wrong):
${criteriaDesc}

Reply with ONLY valid JSON, no markdown:
{"A":{"${names.join('":0,"')}":0},"B":{"${names.join('":0,"')}":0}}`;

  try {
    const resp = await client.chat.completions.create({
      model:       JUDGE_MODEL,
      messages:    [{ role: 'user', content: judgePrompt }],
      max_tokens:  200,
      temperature: 0,
    });
    const raw = (resp.choices[0].message.content ?? '{}')
      .replace(/```json\n?|```/g, '').trim();
    const parsed = JSON.parse(raw);
    return { a: parsed.A ?? {}, b: parsed.B ?? {} };
  } catch {
    const zeros = Object.fromEntries(names.map(n => [n, 0]));
    return { a: { ...zeros }, b: { ...zeros } };
  }
}

// ── main ──────────────────────────────────────────────────────────────────

async function main() {
  setupWorkspace();

  const toRun = (TASKS as Array<Task & { hard?: boolean }>).filter(t => {
    if (ONLY)      return ONLY.has(t.name);
    if (HARD_ONLY) return !!t.hard;
    return true;
  });

  const hintLabel = NO_HINT ? 'no AGENTS.md hint (organic)' : 'with AGENTS.md memory hint';
  console.log(`\nA/B memory eval  |  judge: ${JUDGE_MODEL}  |  tasks: ${toRun.length}  |  ${hintLabel}`);
  console.log(`Condition A: Codex alone (no memory tools)`);
  console.log(`Condition B: Codex + PageHound mock MCP (pre-seeded interface.ai memories)\n`);

  let totalA = 0, totalB = 0, totalChecks = 0;

  for (const task of toRun) {
    console.log(`Running: ${task.name}`);
    process.stdout.write('  Condition A (no MCP)...');
    const runA = await runCodex(task.name, task.prompt, false);
    process.stdout.write(runA.timedOut ? ' TIMEOUT\n' : ' done\n');

    process.stdout.write('  Condition B (with MCP)...');
    const runB = await runCodex(task.name, task.prompt, true);
    process.stdout.write(runB.timedOut ? ' TIMEOUT\n' : ' done\n');

    if (runB.usedMemory) {
      console.log('  [B] called memory tools ✓');
    } else {
      console.log('  [B] did NOT call memory tools');
    }

    if (NO_JUDGE) {
      console.log('\n  --- Response A ---');
      console.log(runA.response.slice(0, 400));
      console.log('\n  --- Response B ---');
      console.log(runB.response.slice(0, 400));
      console.log();
      continue;
    }

    const scores = await judge(task.prompt, runA.response, runB.response, task.criteria);

    const scoreA = task.criteria.reduce((s, c) => s + (scores.a[c.name] ?? 0), 0);
    const scoreB = task.criteria.reduce((s, c) => s + (scores.b[c.name] ?? 0), 0);
    const n      = task.criteria.length;
    totalA += scoreA; totalB += scoreB; totalChecks += n;

    const delta = scoreB - scoreA;
    const icon  = delta > 0 ? '↑ IMPROVED' : delta === 0 ? '= SAME' : '↓ WORSE';
    console.log(`  Score  A: ${scoreA}/${n}  B: ${scoreB}/${n}  ${icon}`);

    for (const c of task.criteria) {
      const a = scores.a[c.name] ?? 0;
      const b = scores.b[c.name] ?? 0;
      const mark = b > a ? 'IMPROVED' : (b === 1 ? 'BOTH PASS' : (b === 0 && a === 0 ? 'BOTH FAIL' : 'REGRESSED'));
      console.log(`    [${c.name}] A=${a} B=${b} ${mark}`);
    }
    console.log();
  }

  if (!NO_JUDGE && totalChecks > 0) {
    const pctA = ((totalA / totalChecks) * 100).toFixed(1);
    const pctB = ((totalB / totalChecks) * 100).toFixed(1);
    const gain = totalB - totalA;
    console.log('─'.repeat(60));
    console.log(`Without PageHound:  ${totalA}/${totalChecks} criteria correct (${pctA}%)`);
    console.log(`With PageHound:     ${totalB}/${totalChecks} criteria correct (${pctB}%)`);
    console.log(`Memory gain:        +${gain} criteria (+${((gain / totalChecks) * 100).toFixed(1)}pp)`);
    if (NO_HINT) console.log(`Mode:               organic (no AGENTS.md memory-search hint)`);

    if (totalB > totalA) {
      console.log('\nVerdict: PageHound meaningfully improves Codex on project-specific tasks.');
    } else {
      console.log('\nVerdict: PageHound did not improve scores — check memory tool usage above.');
    }
  }

  // cleanup
  try { rmSync(WORKSPACE, { recursive: true, force: true }); } catch { /* ok */ }
}

main().catch(err => { console.error(err); process.exit(1); });
