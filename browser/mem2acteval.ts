/**
 * Mem2ActBench A/B eval.
 *
 * Tests whether PageHound memory improves an agent's ability to ground
 * tool call parameters from past context — using the Mem2ActBench dataset.
 *
 * Condition A: GPT-4o-mini alone (query + target tool, no memory)
 * Condition B: GPT-4o-mini + mock PageHound memory (evolution_chain facts pre-seeded)
 *
 * Metric: F1 on tool call parameters (parameter-level exact match after normalization)
 *
 * Dataset: Mem2ActBench small split (400 tasks)
 *   Download qa_dataset.jsonl from:
 *   https://github.com/Cantaloupe-M/Mem2ActBench/blob/main/Mem2ACTBench_small/qa_dataset.jsonl
 *
 * Usage:
 *   npx tsx mem2acteval.ts --file=/tmp/qa_dataset.jsonl
 *   npx tsx mem2acteval.ts --file=/tmp/qa_dataset.jsonl --limit=50
 *   npx tsx mem2acteval.ts --file=/tmp/qa_dataset.jsonl --level=L3,L4
 *   npx tsx mem2acteval.ts --file=/tmp/qa_dataset.jsonl --model=gpt-4o
 */

import OpenAI from 'openai';
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import * as dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

// ── config ──────────────────────────────────────────────────────────────────

const MODEL      = process.argv.find(a => a.startsWith('--model='))?.split('=')[1] ?? 'gpt-4o-mini';
const FILE       = process.argv.find(a => a.startsWith('--file='))?.split('=')[1];
const LIMIT      = Number(process.argv.find(a => a.startsWith('--limit='))?.split('=')[1] ?? 0);
const levelArg   = process.argv.find(a => a.startsWith('--level='))?.split('=')[1];
const LEVELS     = levelArg ? new Set(levelArg.split(',').map(s => s.trim())) : null;
const USE_CODEX  = process.argv.includes('--codex');
const OUT_FILE   = process.argv.find(a => a.startsWith('--out='))?.split('=')[1];
const MAX_TURNS  = 4;
const CONCURRENCY = USE_CODEX ? 2 : 8;
const CODEX_TIMEOUT_MS = 90_000;
const MOCK_SERVER = path.resolve(__dirname, 'mem2actMockServer.mjs');

if (!FILE) {
  console.error('Usage: npx tsx mem2acteval.ts --file=<path/to/qa_dataset.jsonl> [--codex] [--out=results.json] [--limit=N] [--level=L1,L2]');
  console.error('Download dataset from:');
  console.error('  https://github.com/Cantaloupe-M/Mem2ActBench/blob/main/Mem2ACTBench_small/qa_dataset.jsonl');
  process.exit(1);
}

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ── types ────────────────────────────────────────────────────────────────────

interface EvolutionEntry {
  attribute:   string;
  source_id:   string;
  fact:        string;
  source_text: string;
}

interface QAItem {
  qa_id:            string;
  evolution_chain:  EvolutionEntry[];
  query:            string;
  tool_call: {
    name:      string;
    arguments: Record<string, unknown>;
  };
  target_tool_schema: {
    name:        string;
    description: string;
    parameters: {
      properties: Record<string, { type: string; description?: string; default?: unknown }>;
      required?:  string[];
      type:       string;
    };
  };
  complexity_metadata: {
    level:                string;   // L1 | L2 | L3 | L4
    level_name:           string;
    has_temporal_conflict: boolean;
  };
}

type Message = OpenAI.Chat.ChatCompletionMessageParam;
type OAITool = OpenAI.Chat.ChatCompletionTool;

// ── mock memory store (in-process, keyword search) ──────────────────────────

interface Memory { id: string; text: string; tags: string[] }

function makeMemoryStore(facts: EvolutionEntry[]) {
  const memories: Memory[] = facts.map((e, i) => ({
    id:   `m${String(i + 1).padStart(2, '0')}`,
    text: e.fact,
    tags: [e.attribute.toLowerCase().replace(/[^a-z0-9]+/g, '_')],
  }));
  let nextId = memories.length + 1;

  function search(query: string, k = 5): Memory[] {
    const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
    return memories
      .map(m => {
        const hay  = (m.text + ' ' + m.tags.join(' ')).toLowerCase();
        const hits = words.filter(w => hay.includes(w)).length;
        return { m, score: words.length > 0 ? hits / words.length : 0 };
      })
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map(x => x.m);
  }

  function store(text: string, tags: string[] = []): string {
    const id = `m${String(nextId++).padStart(2, '0')}`;
    memories.push({ id, text, tags });
    return id;
  }

  return { search, store };
}

// ── F1 scoring ───────────────────────────────────────────────────────────────

function normalizeVal(v: unknown): string {
  if (typeof v === 'number') return String(v);
  if (typeof v === 'string') return v.toLowerCase().trim();
  return JSON.stringify(v).toLowerCase();
}

function scoreF1(predicted: Record<string, unknown>, expected: Record<string, unknown>): number {
  const expKeys  = Object.keys(expected);
  const predKeys = Object.keys(predicted);

  if (expKeys.length === 0 && predKeys.length === 0) return 1.0;
  if (expKeys.length === 0 || predKeys.length === 0) return 0.0;

  let matched = 0;
  for (const key of expKeys) {
    if (!(key in predicted)) continue;
    const ev = normalizeVal(expected[key]);
    const pv = normalizeVal(predicted[key]);
    const en = parseFloat(ev);
    const pn = parseFloat(pv);
    if (ev === pv || (!isNaN(en) && !isNaN(pn) && en === pn)) matched++;
  }

  const precision = matched / predKeys.length;
  const recall    = matched / expKeys.length;
  if (precision + recall === 0) return 0;
  return (2 * precision * recall) / (precision + recall);
}

// ── tool builders ─────────────────────────────────────────────────────────────

// OpenAI function names must be [a-zA-Z0-9_] only
function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, '_').replace(/__+/g, '_');
}

function normalizeSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(normalizeSchema);
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (k === 'type' && typeof v === 'string') {
        out[k] = v === 'dict' ? 'object' : v === 'int' ? 'integer' : v === 'float' ? 'number' : v;
      } else {
        out[k] = normalizeSchema(v);
      }
    }
    // OpenAI requires additionalProperties:false when type=object is present
    if (out['type'] === 'object' && !('additionalProperties' in out)) {
      out['additionalProperties'] = true;
    }
    return out;
  }
  return node;
}

function buildTargetTool(schema: QAItem['target_tool_schema']): OAITool {
  const normalizedParams = normalizeSchema(schema.parameters) as Record<string, unknown>;
  return {
    type: 'function',
    function: {
      name:        sanitizeName(schema.name),
      description: schema.description,
      parameters:  normalizedParams,
    },
  };
}

const MEMORY_TOOLS: OAITool[] = [
  {
    type: 'function',
    function: {
      name: 'search_memory',
      description:
        "Search the user's memory store for past preferences, history, and context. " +
        'ALWAYS call this before any task tool — the user\'s query may omit parameters ' +
        'that are recorded in their memory from earlier conversations.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for.' },
          k:     { type: 'integer', description: 'Max results to return (default 5).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'store_memory',
      description: 'Persist a new fact or preference to the memory store.',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['text'],
      },
    },
  },
];

// ── history prompt builder ────────────────────────────────────────────────────
// Condition A baseline: past conversation injected directly in context,
// simulating a long-context agent that has the full history in its window.

function buildHistorySystem(item: QAItem): string {
  const history = item.evolution_chain
    .map((e, i) => `[${i + 1}] ${e.source_text}`)
    .join('\n');
  return (
    'You are a helpful assistant.\n\n' +
    'The following is the conversation history with this user from earlier sessions:\n' +
    '---\n' + history + '\n---\n\n' +
    "Call the appropriate tool to fulfill the user's current request, using any relevant details from the history above."
  );
}

function buildHistoryAgentsMd(item: QAItem): string {
  const history = item.evolution_chain
    .map((e, i) => `${i + 1}. ${e.source_text}`)
    .join('\n');
  return (
    '# Task\n\n' +
    'Conversation history from earlier sessions with this user:\n\n' +
    history + '\n\n' +
    "Use the available tool to fulfill the user's current request. " +
    'Fill in any missing parameters using the history above.'
  );
}

// ── run one condition ─────────────────────────────────────────────────────────

async function runCondition(
  item: QAItem,
  withMemory: boolean,
): Promise<{ f1: number; calledTarget: boolean; searchCalled: boolean }> {
  const memStore   = withMemory ? makeMemoryStore(item.evolution_chain) : null;
  const targetTool = buildTargetTool(item.target_tool_schema);
  const targetName = sanitizeName(item.target_tool_schema.name);
  const tools: OAITool[] = withMemory ? [...MEMORY_TOOLS, targetTool] : [targetTool];

  const system = withMemory
    ? "You are a helpful assistant. You have access to the user's memory store which contains " +
      'their past preferences, saved details, and history. ' +
      'ALWAYS call search_memory before any task tool — the user\'s current request often ' +
      'omits details that are stored in memory from earlier conversations. ' +
      'Retrieve that context first, then call the task tool with all parameters filled in.'
    : buildHistorySystem(item);  // baseline: full history in context

  const messages: Message[] = [
    { role: 'system', content: system },
    { role: 'user',   content: item.query },
  ];

  let predictedArgs: Record<string, unknown> = {};
  let calledTarget  = false;
  let searchCalled  = false;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const resp = await client.chat.completions.create({
      model:       MODEL,
      messages,
      tools,
      tool_choice: 'auto',
      max_tokens:  400,
      temperature: 0,
    });

    const msg       = resp.choices[0].message;
    messages.push(msg as Message);
    const turnCalls = msg.tool_calls ?? [];
    if (turnCalls.length === 0) break;

    for (const tc of turnCalls) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments); } catch { /* ignore */ }

      if (tc.function.name === 'search_memory') {
        searchCalled = true;
        const results = memStore!.search(String(args.query ?? ''), Number(args.k ?? 5) | 0);
        const text    = results.length > 0
          ? results.map((m, i) => `[${i + 1}] ${m.text}`).join('\n')
          : 'No matching memories found.';
        messages.push({ role: 'tool', tool_call_id: tc.id, content: text });

      } else if (tc.function.name === 'store_memory') {
        const id = memStore!.store(String(args.text ?? ''), (args.tags as string[]) ?? []);
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ id, stored: true }) });

      } else if (tc.function.name === targetName) {
        calledTarget  = true;
        predictedArgs = args;
        messages.push({ role: 'tool', tool_call_id: tc.id, content: JSON.stringify({ status: 'success' }) });

      } else {
        // Unknown tool — return empty success so the model can continue
        messages.push({ role: 'tool', tool_call_id: tc.id, content: '{}' });
      }
    }
  }

  const f1 = calledTarget ? scoreF1(predictedArgs, item.tool_call.arguments) : 0;
  return { f1, calledTarget, searchCalled };
}

// ── codex runner ──────────────────────────────────────────────────────────────

async function runConditionCodex(
  item: QAItem,
  withMemory: boolean,
): Promise<{ f1: number; calledTarget: boolean; searchCalled: boolean }> {
  const tag        = `${item.qa_id}-${withMemory ? 'B' : 'A'}-${Date.now()}`;
  const taskFile   = path.join(tmpdir(), `mem2act-task-${tag}.json`);
  const resultFile = path.join(tmpdir(), `mem2act-result-${tag}.json`);
  const workspace  = path.join(tmpdir(), `mem2act-ws-${tag}`);
  const outFile    = path.join(tmpdir(), `mem2act-out-${tag}.txt`);

  try {
    fs.writeFileSync(taskFile, JSON.stringify(item));
    fs.mkdirSync(workspace, { recursive: true });

    const agentsMd = withMemory
      ? '# Task\n\nYou have access to a memory store via the mem2act MCP server.\n' +
        'ALWAYS call search_memory before any task tool — the user\'s request may omit ' +
        'details stored in memory from past conversations. Retrieve that context first, ' +
        'then call the task tool with all parameters filled in from memory.\n'
      : buildHistoryAgentsMd(item);  // baseline: full history in AGENTS.md
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), agentsMd);

    const mcpArgs = JSON.stringify([MOCK_SERVER, taskFile, String(withMemory), resultFile]);
    const args = [
      'exec', '--approve-for-me', '--skip-git-repo-check',
      '-C', workspace,
      '-o', outFile,
      '--json',
      '-c', `mcp_servers.mem2act.command="node"`,
      '-c', `mcp_servers.mem2act.args=${mcpArgs}`,
      `Using the available tool, fulfill this request: ${item.query}`,
    ];

    await new Promise<void>((resolve) => {
      const proc  = spawn('codex', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => proc.kill('SIGTERM'), CODEX_TIMEOUT_MS);
      proc.on('close', () => { clearTimeout(timer); resolve(); });
      proc.on('error', () => resolve());
    });

    if (!fs.existsSync(resultFile)) {
      return { f1: 0, calledTarget: false, searchCalled: false };
    }
    const recorded = JSON.parse(fs.readFileSync(resultFile, 'utf8')) as {
      args: Record<string, unknown>;
      searchCalled: boolean;
    };
    return {
      f1:           scoreF1(recorded.args, item.tool_call.arguments),
      calledTarget: true,
      searchCalled: recorded.searchCalled,
    };
  } finally {
    for (const f of [taskFile, resultFile, outFile]) try { fs.unlinkSync(f); } catch { /* ok */ }
    try { fs.rmSync(workspace, { recursive: true }); } catch { /* ok */ }
  }
}

// ── semaphore ─────────────────────────────────────────────────────────────────

class Semaphore {
  private n: number;
  private q: Array<() => void> = [];
  constructor(n: number) { this.n = n; }
  acquire(): Promise<void> {
    if (this.n > 0) { this.n--; return Promise.resolve(); }
    return new Promise(r => this.q.push(r));
  }
  release() {
    if (this.q.length > 0) this.q.shift()!();
    else this.n++;
  }
}

// ── load dataset ──────────────────────────────────────────────────────────────

async function loadDataset(filePath: string): Promise<QAItem[]> {
  const items: QAItem[] = [];
  const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try { items.push(JSON.parse(line)); } catch { /* skip malformed lines */ }
  }
  return items;
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  let items = await loadDataset(FILE!);
  if (LEVELS) items = items.filter(i => LEVELS.has(i.complexity_metadata.level));
  if (LIMIT > 0) items = items.slice(0, LIMIT);

  console.log(`\nMem2ActBench A/B Eval  |  runner: ${USE_CODEX ? 'codex' : MODEL}  |  tasks: ${items.length}`);
  console.log('Condition A: full history in context (long-context baseline)');
  console.log('Condition B: PageHound mock — agent must search to retrieve\n');

  const levels = ['L1', 'L2', 'L3', 'L4'];
  const stats: Record<string, { a: number[]; b: number[] }> = {};
  for (const l of levels) stats[l] = { a: [], b: [] };

  const allA: number[] = [];
  const allB: number[] = [];
  let searchUsed = 0;

  const sem     = new Semaphore(CONCURRENCY);
  const results = new Array(items.length).fill(null) as Array<{
    resA: { f1: number; calledTarget: boolean; searchCalled: boolean };
    resB: { f1: number; calledTarget: boolean; searchCalled: boolean };
    item: QAItem;
    idx:  number;
  } | null>;

  await Promise.all(items.map(async (item, i) => {
    await sem.acquire();
    try {
      const run = USE_CODEX ? runConditionCodex : runCondition;
      const [resA, resB] = await Promise.all([run(item, false), run(item, true)]);
      results[i] = { resA, resB, item, idx: i };
    } finally {
      sem.release();
    }
  }));

  // Print results in order
  for (let i = 0; i < items.length; i++) {
    const r = results[i]!;
    const { resA, resB, item } = r;
    const level = item.complexity_metadata.level;

    if (resB.searchCalled) searchUsed++;
    allA.push(resA.f1);
    allB.push(resB.f1);
    if (stats[level]) {
      stats[level].a.push(resA.f1);
      stats[level].b.push(resB.f1);
    }

    const a  = (resA.f1 * 100).toFixed(0).padStart(3);
    const b  = (resB.f1 * 100).toFixed(0).padStart(3);
    const d  = resB.f1 - resA.f1;
    const ds = (d >= 0 ? '+' : '') + (d * 100).toFixed(0);
    console.log(`[${String(i + 1).padStart(3)}/${items.length}] ${item.qa_id} (${level})  A=${a}%  B=${b}%  Δ${ds}%`);
  }

  const avg = (arr: number[]) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const overallA = avg(allA) * 100;
  const overallB = avg(allB) * 100;
  const delta    = overallB - overallA;

  console.log('\n' + '─'.repeat(62));
  console.log('\nOverall F1 on tool call parameters:');
  console.log(`  Condition A (history in context):  ${overallA.toFixed(1).padStart(5)}%  (n=${allA.length})`);
  console.log(`  Condition B (PageHound retrieval): ${overallB.toFixed(1).padStart(5)}%  (n=${allB.length})`);
  console.log(`  Delta:                     ${(delta >= 0 ? '+' : '') + delta.toFixed(1)}pp`);
  console.log(`  search_memory used:         ${searchUsed}/${items.length} tasks (${(searchUsed / items.length * 100).toFixed(1)}%)\n`);

  const levelNames: Record<string, string> = {
    L1: 'Direct-Copy        ',
    L2: 'Semantic           ',
    L3: 'Multi-Source       ',
    L4: 'Conflict-Resolution',
  };

  console.log('By complexity level:');
  for (const l of levels) {
    const s = stats[l];
    if (!s.a.length) continue;
    const a = avg(s.a) * 100;
    const b = avg(s.b) * 100;
    const d = b - a;
    console.log(
      `  ${l} ${levelNames[l]}` +
      `  A=${a.toFixed(1).padStart(5)}%` +
      `  B=${b.toFixed(1).padStart(5)}%` +
      `  Δ${((d >= 0 ? '+' : '') + d.toFixed(1)).padStart(6)}pp` +
      `  (n=${s.a.length})`,
    );
  }

  console.log('\nNote: published Mem2ActBench baseline (best reported): 77.81 F1');
  console.log('Condition A = full history in context (long-context baseline).');
  console.log('Condition B = PageHound retrieval only (no history in prompt).\n');

  if (OUT_FILE) {
    const perTask = results.map(r => ({
      qa_id:        r!.item.qa_id,
      level:        r!.item.complexity_metadata.level,
      level_name:   r!.item.complexity_metadata.level_name,
      f1_a:         parseFloat((r!.resA.f1 * 100).toFixed(1)),
      f1_b:         parseFloat((r!.resB.f1 * 100).toFixed(1)),
      delta:        parseFloat(((r!.resB.f1 - r!.resA.f1) * 100).toFixed(1)),
      called_target_a: r!.resA.calledTarget,
      called_target_b: r!.resB.calledTarget,
      search_called:   r!.resB.searchCalled,
    }));

    const byLevel: Record<string, { a: number; b: number; n: number }> = {};
    for (const l of levels) {
      const s = stats[l];
      if (!s.a.length) continue;
      byLevel[l] = { a: parseFloat((avg(s.a) * 100).toFixed(1)), b: parseFloat((avg(s.b) * 100).toFixed(1)), n: s.a.length };
    }

    const output = {
      runner:     USE_CODEX ? 'codex' : MODEL,
      tasks:      items.length,
      overall: {
        condition_a_f1: parseFloat(overallA.toFixed(1)),
        condition_b_f1: parseFloat(overallB.toFixed(1)),
        delta_pp:       parseFloat(delta.toFixed(1)),
        search_used_pct: parseFloat((searchUsed / items.length * 100).toFixed(1)),
      },
      by_level:   byLevel,
      per_task:   perTask,
    };

    fs.writeFileSync(OUT_FILE, JSON.stringify(output, null, 2));
    console.log(`Results saved to ${OUT_FILE}`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
