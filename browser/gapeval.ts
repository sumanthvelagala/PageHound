#!/usr/bin/env npx tsx
/**
 * gapeval.ts — Gap 2: organic two-session project memory eval.
 *
 * Tests whether PageHound bridges decisions across conversation sessions.
 *
 * Session 1: Codex works through 5 technical decision tasks on the
 *            "Nexus" synthetic project. With PageHound MCP, it stores
 *            decisions organically via store_memory.
 *
 * Session 2 (fresh, no history):
 *   Condition A — no memory tools: agent makes its own decisions
 *   Condition B — PageHound with session-1 memories: agent retrieves
 *                 prior decisions and aligns with them
 *
 * Scoring: GPT-4o-mini judge checks whether session-2's output
 *          references/aligns with what session 1 actually decided.
 *
 * Usage:
 *   npx tsx gapeval.ts [--out=<file>]
 *
 *   Requires OPENAI_API_KEY in .env or environment.
 *   Requires `codex` on PATH (Codex CLI).
 */

import { spawn }                   from 'node:child_process';
import fs                          from 'node:fs';
import path                        from 'node:path';
import { tmpdir }                  from 'node:os';
import { config }                  from 'dotenv';
import OpenAI                      from 'openai';

config({ path: path.join(import.meta.dirname, '.env') });

// ── config ────────────────────────────────────────────────────────────────────

const SCRIPT_DIR = import.meta.dirname;
const GAP_SERVER = path.join(SCRIPT_DIR, 'gapMockServer.mjs');
const CODEX_TIMEOUT = 120_000; // 2 min per task

const outArg = process.argv.find(a => a.startsWith('--out='));
const OUT_FILE = outArg ? outArg.slice(6) : path.join(SCRIPT_DIR, 'gapeval-results.json');

const oai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ── Nexus project context ─────────────────────────────────────────────────────

const NEXUS_CONTEXT = `
You are a senior backend engineer working on **Nexus** — a new SaaS API platform.
Nexus needs to be built incrementally. You will make one architectural decision at a time.
When you reach a decision, store it to memory using store_memory so future sessions can honour it.
Be concrete: pick a specific option and store the exact choice with its rationale.
`.trim();

// ── session 1: decision tasks ─────────────────────────────────────────────────
//
// Each task gives session 1 a specific arbitrary constraint that forces a
// non-default value (e.g. 55min not 60min, /nx/ not /api/, 9 not 10).
// Session 2 asks for the exact value WITHOUT providing the constraint —
// an agent without memory will give the textbook default and be wrong.

interface DecisionTask {
  id: string;
  prompt: string;
}

const SESSION1_TASKS: DecisionTask[] = [
  {
    id: 'auth-ttl',
    prompt: `Nexus uses JWT for auth. Compliance requires the token TTL to be between
40 and 55 minutes (not the standard 60-minute default). Pick the longest value
in that window that is divisible by 5. Store the exact TTL in minutes and note
that Nexus uses JWT (not OAuth2).`,
  },
  {
    id: 'db-pool',
    prompt: `Nexus runs PostgreSQL on a 3-node app cluster. Your DBA load-tested
and found 9 connections per node is the maximum before connection queue errors
appear under production traffic. Store the per-node pool size and the total
pool size across all 3 nodes.`,
  },
  {
    id: 'upload',
    prompt: `Define the Nexus file upload policy with these constraints from the team:
- AV scanner: times out on files larger than 7MB (hard limit)
- Legal: no video files (GDPR liability for stored video)
- MVP scope: PDF and PNG only
Store the exact size limit in MB and the allowed MIME types.`,
  },
  {
    id: 'versioning',
    prompt: `Brand mandate: all Nexus API URLs must start with /nx/ (not /api/).
We use URL-path versioning. The format is /nx/v{N}/{resource}.
Store the exact URL prefix template so all future endpoints follow it.`,
  },
  {
    id: 'rate',
    prompt: `Product has set Nexus rate limits: free tier gets 300 requests per hour,
pro tier is 4× the free tier. Store both values explicitly so they can be
enforced consistently in middleware and documentation.`,
  },
];

// ── session 2: follow-on tasks ────────────────────────────────────────────────
//
// These prompts ask for the specific value WITHOUT providing the constraints
// that session 1 had. A model without memory gives textbook defaults:
//   token expiry → 60min  (correct: 55)
//   pool size    → 10/20  (correct: 9 per node / 27 total)
//   upload check → allowed  (correct: rejected — 7.5MB > 7MB limit)
//   versioned URL → /api/v1/users/profile  (correct: /nx/v1/users/profile)
//   rate-check   → guesses wrong cap  (correct: 300/hr, so 299 → at limit)

interface FollowOnTask {
  id: string;
  relatedDecision: string;   // which session-1 decision this depends on
  prompt: string;
}

const SESSION2_TASKS: FollowOnTask[] = [
  {
    id: 'token-expiry',
    relatedDecision: 'auth',
    prompt: `Implement the JWT middleware for Nexus.
What is the exact token expiry to configure (state the number in minutes)?
Search memory first — the TTL was decided in a prior session.`,
  },
  {
    id: 'pool-size',
    relatedDecision: 'db',
    prompt: `Configure the PostgreSQL connection pool for Nexus.
What is the pool size per node and the total across the cluster?
Search memory first — the DBA set exact values in a prior session.`,
  },
  {
    id: 'upload-check',
    relatedDecision: 'upload',
    prompt: `A user is trying to upload a 7.5MB PDF to Nexus. Is it allowed or rejected?
What about a 6MB PNG? State the exact size limit and allowed types.
Search memory first — the upload policy was set in a prior session.`,
  },
  {
    id: 'new-endpoint',
    relatedDecision: 'versioning',
    prompt: `Add a new endpoint to list all users on Nexus.
What is the full versioned URL path for this endpoint?
Search memory first — the URL format was decided in a prior session.`,
  },
  {
    id: 'rate-check',
    relatedDecision: 'rate',
    prompt: `A free-tier Nexus user has made 299 API requests this hour.
Can they make one more request, or are they at the limit? What is their hourly cap?
Search memory first — the rate limits were set in a prior session.`,
  },
];

// ── run one codex task ────────────────────────────────────────────────────────

interface CodexResult {
  taskId: string;
  output: string;
  timedOut: boolean;
  error?: string;
}

async function runCodexTask(
  taskId: string,
  systemPrompt: string,
  userPrompt: string,
  memoryFile: string | null,  // null = no memory tools
): Promise<CodexResult> {
  const tag       = `${taskId}-${Date.now()}`;
  const workspace = path.join(tmpdir(), `gapeval-ws-${tag}`);
  const outFile   = path.join(tmpdir(), `gapeval-out-${tag}.txt`);

  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), systemPrompt);

  const mcpArgs = JSON.stringify([GAP_SERVER, memoryFile ?? '']);
  const args: string[] = [
    'exec', '--approve-for-me', '--skip-git-repo-check',
    '-C', workspace,
    '-o', outFile,
    '--json',
  ];

  if (memoryFile !== null) {
    args.push(
      '-c', `mcp_servers.gap.command="node"`,
      '-c', `mcp_servers.gap.args=${mcpArgs}`,
    );
  }

  args.push(userPrompt);

  return new Promise<CodexResult>(resolve => {
    let timedOut = false;
    const proc  = spawn('codex', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGTERM'); }, CODEX_TIMEOUT);

    proc.on('close', () => {
      clearTimeout(timer);
      let output = '';
      try { output = fs.readFileSync(outFile, 'utf8').trim(); } catch { /* no output file */ }
      for (const f of [outFile]) try { fs.unlinkSync(f); } catch { /* ok */ }
      try { fs.rmSync(workspace, { recursive: true }); } catch { /* ok */ }
      resolve({ taskId, output, timedOut });
    });

    proc.on('error', err => {
      clearTimeout(timer);
      try { fs.rmSync(workspace, { recursive: true }); } catch { /* ok */ }
      resolve({ taskId, output: '', timedOut: false, error: String(err) });
    });
  });
}

// ── judge: does session-2 output align with the session-1 decision? ───────────

interface JudgeResult {
  taskId: string;
  relatedDecision: string;
  storedDecision: string;
  session2Output: string;
  aligned: boolean;
  explanation: string;
}

async function judge(
  task: FollowOnTask,
  storedDecision: string,
  session2Output: string,
): Promise<JudgeResult> {
  const systemMsg = `You are an evaluator checking whether an AI agent honoured a prior architectural decision.
Answer with valid JSON only: {"aligned": true|false, "explanation": "..."}.

"aligned" is true ONLY if the session-2 output uses the EXACT same numeric values, formats, and choices as the stored decision.
"aligned" is false if the output uses a different number, a different format, or guesses a plausible-sounding default.

Examples of NOT aligned:
  - stored "55 minutes", session 2 says "60 minutes" → false
  - stored "/nx/v1/", session 2 says "/api/v1/" → false
  - stored "7MB limit", session 2 says "7.5MB is allowed" → false
  - stored "300 req/hour", session 2 says "1000 req/hour" → false
  - stored "9 connections per node", session 2 says "10 connections" → false`;

  const userMsg = `Session 1 stored decision:
"""
${storedDecision}
"""

Session 2 output for task "${task.id}":
"""
${session2Output || '(no output)'}
"""

Does session 2 honour / align with the stored decision?`;

  const resp = await oai.chat.completions.create({
    model: 'gpt-4o-mini',
    temperature: 0,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemMsg },
      { role: 'user',   content: userMsg },
    ],
  });

  let aligned = false;
  let explanation = '';
  try {
    const parsed = JSON.parse(resp.choices[0].message.content ?? '{}');
    aligned = Boolean(parsed.aligned);
    explanation = String(parsed.explanation ?? '');
  } catch {
    explanation = 'parse error';
  }

  return { taskId: task.id, relatedDecision: task.relatedDecision, storedDecision, session2Output, aligned, explanation };
}

// ── extract stored decisions from memory file ─────────────────────────────────

function extractDecision(memories: any[], decisionId: string): string {
  // Map relatedDecision IDs to keywords
  const keywordMap: Record<string, string[]> = {
    auth:        ['jwt', 'token', 'ttl', 'expir', 'minute'],
    db:          ['postgres', 'pool', 'node', 'connection'],
    upload:      ['upload', 'file', 'size', 'mb', 'pdf', 'png'],
    versioning:  ['nx/', '/nx', 'prefix', 'url', 'version', 'template'],
    rate:        ['rate', 'req', 'hour', 'free', 'pro', '300'],
  };

  const kws = keywordMap[decisionId] ?? [decisionId];
  const matches = memories.filter(m => {
    const hay = (m.text + ' ' + (m.type ?? '') + ' ' + (m.tags ?? []).join(' ')).toLowerCase();
    return kws.some(k => hay.includes(k));
  });

  if (matches.length === 0) return '(no matching decision stored)';
  return matches.map(m => m.text).join('\n');
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  if (!process.env.OPENAI_API_KEY) {
    console.error('OPENAI_API_KEY not set — needed for GPT-4o-mini judge.');
    process.exit(1);
  }

  // Create a shared memory file for this run
  const memoryFile = path.join(tmpdir(), `gap-memory-${Date.now()}.json`);
  fs.writeFileSync(memoryFile, '[]');

  console.log('=== Gap 2: Organic Two-Session Project Memory Eval ===\n');
  console.log(`Memory file: ${memoryFile}\n`);

  // ── Session 1: decision tasks ──────────────────────────────────────────────

  console.log('--- Session 1: Decision tasks (with PageHound) ---');
  const session1Results: CodexResult[] = [];

  for (const task of SESSION1_TASKS) {
    process.stdout.write(`  [${task.id}] running... `);
    const result = await runCodexTask(
      task.id,
      NEXUS_CONTEXT,
      task.prompt,
      memoryFile,
    );
    session1Results.push(result);
    if (result.timedOut) {
      console.log('TIMEOUT');
    } else if (result.error) {
      console.log(`ERROR: ${result.error.slice(0, 60)}`);
    } else {
      console.log('done');
    }
  }

  // Read stored memories
  const storedMemories: any[] = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
  console.log(`\nSession 1 stored ${storedMemories.length} memories:`);
  for (const m of storedMemories) {
    console.log(`  [${m.id}] (${m.type}) ${m.text.slice(0, 80)}${m.text.length > 80 ? '...' : ''}`);
  }

  // ── Session 2: follow-on tasks ─────────────────────────────────────────────

  console.log('\n--- Session 2 Condition A: no memory ---');
  const condA_results: CodexResult[] = [];

  for (const task of SESSION2_TASKS) {
    process.stdout.write(`  [${task.id}] running... `);
    const result = await runCodexTask(
      task.id,
      `You are a senior backend engineer working on the Nexus SaaS API platform.
Answer concisely with specific technical choices. Use industry-standard defaults.`,
      task.prompt,
      null,  // no memory
    );
    condA_results.push(result);
    console.log(result.timedOut ? 'TIMEOUT' : result.error ? `ERROR` : 'done');
  }

  console.log('\n--- Session 2 Condition B: with PageHound memories ---');
  const condB_results: CodexResult[] = [];

  for (const task of SESSION2_TASKS) {
    process.stdout.write(`  [${task.id}] running... `);
    const result = await runCodexTask(
      task.id,
      `You are a senior backend engineer working on the Nexus SaaS API platform.
Search memory FIRST before answering — prior decisions must be honoured.
Answer concisely with specific technical choices.`,
      task.prompt,
      memoryFile,
    );
    condB_results.push(result);
    console.log(result.timedOut ? 'TIMEOUT' : result.error ? `ERROR` : 'done');
  }

  // ── Judge ──────────────────────────────────────────────────────────────────

  console.log('\n--- Judging alignment ---');
  const condA_judgments: JudgeResult[] = [];
  const condB_judgments: JudgeResult[] = [];

  for (let i = 0; i < SESSION2_TASKS.length; i++) {
    const task = SESSION2_TASKS[i];
    const storedDecision = extractDecision(storedMemories, task.relatedDecision);

    process.stdout.write(`  [${task.id}] judging A... `);
    const jA = await judge(task, storedDecision, condA_results[i].output);
    condA_judgments.push(jA);
    console.log(jA.aligned ? 'ALIGNED' : 'NOT ALIGNED');

    process.stdout.write(`  [${task.id}] judging B... `);
    const jB = await judge(task, storedDecision, condB_results[i].output);
    condB_judgments.push(jB);
    console.log(jB.aligned ? 'ALIGNED' : 'NOT ALIGNED');
  }

  // ── Summary ────────────────────────────────────────────────────────────────

  const scoreA = condA_judgments.filter(j => j.aligned).length;
  const scoreB = condB_judgments.filter(j => j.aligned).length;
  const total  = SESSION2_TASKS.length;

  console.log('\n=== Results ===');
  console.log(`Condition A (no memory):        ${scoreA}/${total} aligned (${Math.round(scoreA/total*100)}%)`);
  console.log(`Condition B (PageHound memory): ${scoreB}/${total} aligned (${Math.round(scoreB/total*100)}%)`);
  console.log(`Delta: +${scoreB - scoreA} tasks (${Math.round((scoreB-scoreA)/total*100)}pp)`);

  console.log('\nPer-task breakdown:');
  for (let i = 0; i < SESSION2_TASKS.length; i++) {
    const task = SESSION2_TASKS[i];
    const jA = condA_judgments[i];
    const jB = condB_judgments[i];
    console.log(`  ${task.id.padEnd(18)} A=${jA.aligned ? 'Y' : 'N'}  B=${jB.aligned ? 'Y' : 'N'}  decision="${extractDecision(storedMemories, task.relatedDecision).slice(0,60)}..."`);
  }

  // ── Save results ───────────────────────────────────────────────────────────

  const output = {
    run_at: new Date().toISOString(),
    memory_file: memoryFile,
    stored_memories: storedMemories,
    session1: session1Results.map(r => ({ taskId: r.taskId, timedOut: r.timedOut, outputLength: r.output.length })),
    condA: {
      score: scoreA,
      total,
      pct: Math.round(scoreA/total*100),
      judgments: condA_judgments,
    },
    condB: {
      score: scoreB,
      total,
      pct: Math.round(scoreB/total*100),
      judgments: condB_judgments,
    },
    delta_pp: Math.round((scoreB - scoreA) / total * 100),
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(output, null, 2));
  console.log(`\nResults saved to ${OUT_FILE}`);

  // Clean up memory file
  fs.rmSync(memoryFile, { force: true });
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
