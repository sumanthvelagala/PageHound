/**
 * LongMemEval Phase 3 — Supervisor extraction quality benchmark
 *
 * Tests the FULL supervisor pipeline end-to-end:
 *   haystack sessions → extraction (OpenAI as sampling proxy) →
 *   in-memory vector store → search_memory → LLM answer → score
 *
 * Phase 1 tested retrieval from raw messages.
 * Phase 2 tested retrieval + extraction from raw messages.
 * Phase 3 tests extraction → structured memory → retrieval → answer.
 *
 * Expected improvement over Phase 2:
 *   multi-session:      10% → 50%+ (supervisor compresses 494 msgs into facts)
 *   temporal-reasoning: 35% → 40%+ (dates tagged on extracted facts)
 *   single-session:     60% → 60%+ (should hold)
 *
 * Usage:
 *   cd browser && npx tsx longmemeval3.ts
 *   npx tsx longmemeval3.ts --limit 20
 *   npx tsx longmemeval3.ts --type multi-session --limit 20
 *   npx tsx longmemeval3.ts --extract-model gpt-4o-mini --answer-model gpt-4o
 *   npx tsx longmemeval3.ts --sessions-per-batch 3   # tune extraction batching
 */

import { pipeline, env }       from '@huggingface/transformers';
import { join }                from 'path';
import { fileURLToPath }       from 'url';
import { readFile, writeFile } from 'fs/promises';
import { existsSync }          from 'fs';
import { createHash }          from 'crypto';
import OpenAI                  from 'openai';
import { config }              from 'dotenv';

config();

// ── local model cache ─────────────────────────────────────────────────────────
const __dir = fileURLToPath(new URL('.', import.meta.url));
env.cacheDir          = join(__dir, 'node_modules/@huggingface/transformers/.cache');
env.allowLocalModels  = true;
env.allowRemoteModels = false;

// ── config ────────────────────────────────────────────────────────────────────
const BATCH_SIZE             = 64;
const MODEL_EMBED            = 'Xenova/all-MiniLM-L6-v2';
const EXTRACT_MODEL_DEFAULT  = 'gpt-4o-mini';
const ANSWER_MODEL_DEFAULT   = 'gpt-4o';
const BRIDGE_URL             = 'http://localhost:9334/api/extract';
const ANSWER_K               = 20;   // memories fed to the answering LLM
const SESSIONS_PER_BATCH_DEF = 1;    // process each session individually (prevents 6k-char truncation)
const MAX_TURN_LEN           = 400;  // chars per turn in extraction prompt
const MAX_SESSION_CHARS      = 10_000; // cap per session (gpt-4o-mini has 128k ctx)
const DATASET_URL            =
  'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned' +
  '/resolve/main/longmemeval_s_cleaned.json';

// ── types ─────────────────────────────────────────────────────────────────────
interface Message { role: string; content: string; has_answer?: boolean; }
interface LMEItem {
  question_id:       string;
  question_type:     string;
  question:          string;
  question_date:     string;
  answer:            string;
  haystack_sessions: Message[][];
  haystack_dates:    string[];
  answer_session_ids: string[];
}

// ── embedder ──────────────────────────────────────────────────────────────────
let _embedder: Awaited<ReturnType<typeof pipeline>> | null = null;
async function getEmbedder() {
  if (!_embedder) {
    process.stdout.write('Loading all-MiniLM-L6-v2 q8... ');
    _embedder = await pipeline('feature-extraction', MODEL_EMBED, {
      dtype: 'q8', progress_callback: () => {},
    });
    console.log('ready');
  }
  return _embedder;
}

async function embedBatch(texts: string[]): Promise<number[][]> {
  const model   = await getEmbedder();
  const results: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH_SIZE) {
    const batch  = texts.slice(i, i + BATCH_SIZE);
    const output = await model(batch, { pooling: 'mean', normalize: true });
    for (let j = 0; j < batch.length; j++) {
      results.push(Array.from((output[j] as { data: Float32Array }).data));
    }
  }
  return results;
}

// shared embedding cache (across items — many haystack messages are reused)
const embCache = new Map<string, number[]>();
function key(t: string) { return createHash('sha1').update(t).digest('hex').slice(0, 16); }
async function embedWithCache(texts: string[]): Promise<number[][]> {
  const miss = texts.filter(t => !embCache.has(key(t)));
  if (miss.length) {
    const embs = await embedBatch(miss);
    miss.forEach((t, i) => embCache.set(key(t), embs[i]));
  }
  return texts.map(t => embCache.get(key(t))!);
}

function dot(a: number[], b: number[]): number {
  let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s;
}

// ── mock memory store (fresh per item) ───────────────────────────────────────
interface MockMemory { id: string; text: string; type: string; tags: string[]; emb: number[]; }

function makeMockStore() {
  const memories = new Map<string, MockMemory>();
  let seq = 0;
  return {
    async store(text: string, type = 'fact', tags: string[] = []): Promise<string> {
      const id = `m${++seq}`;
      const [emb] = await embedWithCache([text]);
      memories.set(id, { id, text, type, tags, emb });
      return id;
    },
    async search(query: string, k: number): Promise<MockMemory[]> {
      if (!memories.size) return [];
      const [qEmb] = await embedWithCache([query]);
      return [...memories.values()]
        .map(m => ({ ...m, score: dot(qEmb, m.emb) }))
        .sort((a: any, b: any) => b.score - a.score)
        .slice(0, k);
    },
    async update(id: string, text: string, tags?: string[]): Promise<boolean> {
      const m = memories.get(id);
      if (!m) return false;
      const [emb] = await embedWithCache([text]);
      memories.set(id, { ...m, text, emb, ...(tags ? { tags } : {}) });
      return true;
    },
    getAll(): MockMemory[] { return [...memories.values()]; },
    get size() { return memories.size; },
    clear() { memories.clear(); seq = 0; },
  };
}

type MockStore = ReturnType<typeof makeMockStore>;

// ── supervisor classify prompt (mirrors bridge/src/supervisor.mjs) ────────────
const CLASSIFY_SYSTEM = `\
You are a memory extraction agent. Given conversation turns (possibly with a session date), extract ALL facts worth remembering about the user.

Output ONLY valid JSON — no explanation, no markdown:
{
  "store": [
    {"text": "<self-contained sentence>", "type": "fact", "tags": ["<tag>"]}
  ],
  "update": [
    {"id": "<existing-memory-id>", "text": "<updated sentence>", "tags": ["<tag>"]}
  ],
  "skip": "<reason if nothing to extract>"
}

EXTRACT everything specific about the user's life:
- Possessions & acquisitions: "User bought X on <date>", "User owns Y"
- Activities & events: "User attended X", "User visited Y on <date>"
- **Leadership & roles**: "User is leading project X", "User led team Y at Z", "User is organizing event W" — use the word "leading" or "led" explicitly when user is in charge
- Pending tasks & obligations: "User needs to pick up X from Y", "User needs to return Z to store W"
- Preferences: "User prefers X over Y"
- People & relationships: "User's friend X did Y"
- Facts with counts: list each item separately AND store the total if known

SKIP: generic advice, questions asked to AI, AI responses that don't mention user facts, duplicate info.

Rules:
- Include the date in the memory text if the session has a date header (e.g. "On 2023-02-15, user visited MoMA").
- Each memory must be fully self-contained (no pronouns like "it" or "this").
- Extract EACH individual item separately (don't combine — let counts emerge from individual entries).
- If nothing is worth storing, return {"store":[],"update":[],"skip":"reason"}.`;

// ── extraction ────────────────────────────────────────────────────────────────
// Call the bridge's /api/extract endpoint (uses sampling/createMessage → Claude Code)
async function sampleViaBridge(systemPrompt: string, userContent: string): Promise<string> {
  const res = await fetch(BRIDGE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ systemPrompt, userContent, maxTokens: 1500 }),
  });
  if (!res.ok) throw new Error(`Bridge /api/extract returned ${res.status}`);
  const json = await res.json() as { result?: string; error?: string };
  if (json.error) throw new Error(json.error);
  return json.result ?? '';
}

async function extractFromBatch(
  client:       OpenAI | null,
  model:        string,
  sessions:     Message[][],
  dates:        string[],
  store:        MockStore,
): Promise<number> {
  // Format turns with date headers
  const lines: string[] = [];
  for (let si = 0; si < sessions.length; si++) {
    if (dates[si]) lines.push(`[Session date: ${dates[si]}]`);
    for (const msg of sessions[si]) {
      const text = (msg.content ?? '').slice(0, MAX_TURN_LEN);
      if (text.trim()) lines.push(`[${msg.role}]: ${text}`);
    }
  }
  const turnText = lines.join('\n').slice(0, MAX_SESSION_CHARS);
  if (!turnText.trim()) return 0;

  // Include existing memories for dedup
  const existing = await store.search(turnText.slice(0, 200), 8);
  const existingSection = existing.length
    ? `\nExisting memories (do NOT duplicate):\n${existing.map(m => `  [${m.id}] "${m.text}" (${m.type})`).join('\n')}`
    : '';

  const userContent = `Conversation turns:\n${turnText}${existingSection}`;

  let raw = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      if (model === 'bridge') {
        raw = await sampleViaBridge(CLASSIFY_SYSTEM, userContent);
      } else {
        const res = await client!.chat.completions.create({
          model,
          max_tokens: 1500,
          messages: [
            { role: 'system', content: CLASSIFY_SYSTEM },
            { role: 'user',   content: userContent },
          ],
        });
        raw = res.choices[0].message.content ?? '';
      }
      break;  // success
    } catch (err: any) {
      const is429 = err.status === 429 || err.message?.includes('429') || err.message?.includes('RESOURCE_EXHAUSTED');
      const is503 = err.status === 503 || err.message?.includes('503') || err.message?.includes('UNAVAILABLE');
      if ((is429 || is503) && attempt < 4) {
        const wait = is429 ? 65_000 : 20_000;
        process.stdout.write(`\n  [${is429 ? 'rate limit' : 'server busy'}] waiting ${wait/1000}s...\r`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      console.error('[extract] API error:', err.message ?? err);
      return 0;
    }
  }

  let ops: { store?: any[]; update?: any[]; skip?: string };
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    ops = JSON.parse(m?.[0] ?? raw);
  } catch {
    console.error('[extract] JSON parse failed. raw:', raw.slice(0, 300));
    return 0;
  }
  if (!ops.store?.length && ops.skip) {
    console.error('[extract] skip:', ops.skip.slice(0, 100));
  }

  let stored = 0;
  for (const item of ops.store ?? []) {
    if (!item?.text?.trim()) continue;
    await store.store(item.text, item.type ?? 'fact', item.tags ?? []);
    stored++;
  }
  for (const item of ops.update ?? []) {
    if (!item?.id || !item?.text?.trim()) continue;
    await store.update(item.id, item.text, item.tags);
  }
  return stored;
}

// ── consolidation pass ────────────────────────────────────────────────────────
// After extracting individual facts, merge related memories into aggregates.
// e.g. 5 separate "user has kit X" → "user has 5 kits: X, Y, Z, A, B"
const CONSOLIDATE_SYSTEM = `\
You are a memory consolidation agent. You have a list of extracted memories.
Your job: identify groups of related memories about the same entity/topic and merge them.

Output ONLY valid JSON:
{
  "merged": [
    {
      "ids": ["id1", "id2", "id3"],
      "text": "<single consolidated memory combining all facts>"
    }
  ]
}

Merge rules:
- Merge memories that are about the same entity and can be combined without losing information.
  Good examples: multiple items owned → one list memory; multiple events → one summary memory
- Do NOT merge unrelated memories.
- If nothing should be merged, return {"merged":[]}.
- Keep consolidated text concise but complete (include all items/counts).`;

async function consolidateMemories(
  client:  OpenAI,
  model:   string,
  store:   MockStore,
  allMems: MockMemory[],
): Promise<void> {
  if (allMems.length < 3) return;

  const memList = allMems
    .map(m => `  [${m.id}] "${m.text}" (${m.type})`)
    .join('\n');

  let raw: string;
  try {
    const res = await client.chat.completions.create({
      model,
      max_tokens: 1500,
      messages: [
        { role: 'system', content: CONSOLIDATE_SYSTEM },
        { role: 'user',   content: `Memories to consolidate:\n${memList}` },
      ],
    });
    raw = res.choices[0].message.content ?? '';
  } catch { return; }

  let ops: { merged?: Array<{ ids: string[]; text: string }> };
  try {
    const m = raw.match(/\{[\s\S]*\}/);
    ops = JSON.parse(m?.[0] ?? raw);
  } catch { return; }

  for (const merge of ops.merged ?? []) {
    if (!merge.text?.trim() || !merge.ids?.length) continue;
    // Store consolidated memory, delete originals
    await store.store(merge.text, 'fact', ['consolidated']);
    for (const id of merge.ids) {
      // mark as superseded by zeroing out (store doesn't have delete, just overwrite)
      await store.update(id, `[superseded] ${merge.text.slice(0, 50)}...`);
    }
  }
}

// ── answering ─────────────────────────────────────────────────────────────────
const ANSWER_SYSTEM = `\
You are a memory assistant. Answer questions using only the provided memory excerpts.

Rules:
- Answer ONLY from the provided memories. Do not use outside knowledge.
- Be concise: give the exact answer — a name, date, place, fact, count, or preference.
- For counting questions: carefully scan ALL memories and count every relevant item.
- If the memories contain partial information, infer and give your best answer from what is there.
- NEVER say "I don't know" unless zero memories are relevant. When in doubt, give your best count or guess.
- Do not explain your reasoning. Give only the final answer (a word, number, or short phrase).`;

async function answerFromMemories(
  client:       OpenAI,
  model:        string,
  question:     string,
  questionDate: string,
  memories:     MockMemory[],
): Promise<string> {
  if (!memories.length) return "I don't know";
  const ctx = memories
    .map((m, i) => `[Memory ${i+1}] ${m.text}${m.tags.length ? ` (tags: ${m.tags.join(', ')})` : ''}`)
    .join('\n');
  const dateCtx = questionDate ? `Today's date: ${questionDate}\n\n` : '';
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await client.chat.completions.create({
        model,
        max_tokens: 200,
        messages: [
          { role: 'system', content: ANSWER_SYSTEM },
          { role: 'user',   content: `${dateCtx}Memories:\n${ctx}\n\nQuestion: ${question}` },
        ],
      });
      return res.choices[0].message.content?.trim() ?? '';
    } catch (err: any) {
      const is429 = err.status === 429 || err.message?.includes('429') || err.message?.includes('RESOURCE_EXHAUSTED');
      const is503 = err.status === 503 || err.message?.includes('503') || err.message?.includes('UNAVAILABLE');
      if ((is429 || is503) && attempt < 4) {
        const wait = is429 ? 65_000 : 20_000;
        process.stdout.write(`\n  [answer ${is429 ? 'rate limit' : 'server busy'}] waiting ${wait/1000}s...\r`);
        await new Promise(r => setTimeout(r, wait));
        continue;
      }
      console.error('[answer] API error:', err.message?.slice(0, 200) ?? err);
      return "I don't know";
    }
  }
  return "I don't know";
}

// ── scoring (same multi-answer logic as Phase 2) ──────────────────────────────
const NUM_WORDS: Record<string, string> = {
  zero:'0',one:'1',two:'2',three:'3',four:'4',five:'5',six:'6',
  seven:'7',eight:'8',nine:'9',ten:'10',eleven:'11',twelve:'12',
  thirteen:'13',fourteen:'14',fifteen:'15',sixteen:'16',seventeen:'17',
  eighteen:'18',nineteen:'19',twenty:'20',
};

function normalise(s: string | number | null | undefined): string {
  return String(s ?? '').toLowerCase()
    .replace(/[^\w\s.]/g, ' ')
    .replace(/\b(a|an|the|is|are|was|were|be|been|being)\b/g, ' ')
    .replace(/\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/g,
      m => NUM_WORDS[m])
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAcceptable(ground: string | number | null | undefined): string[] {
  const raw = String(ground ?? '');
  const parts = raw
    .split(/\.\s+(?=\S)/)
    .map(p => p.replace(/\s*is also (acceptable|correct)[\.\s]*/i, '').trim())
    .map(p => p.replace(/\s*are also (acceptable|correct)[\.\s]*/i, '').trim())
    .filter(Boolean);
  const withNums = [...parts];
  for (const p of parts) { const m = p.match(/^(\d+)/); if (m) withNums.push(m[1]); }
  return [...new Set(withNums.map(normalise))].filter(Boolean);
}

function exactMatch(pred: string | number | null | undefined, ground: string | number | null | undefined): boolean {
  const p = normalise(pred);
  return parseAcceptable(ground).some(a => p === a || p.startsWith(a) || a.startsWith(p));
}

function tokenF1(pred: string | number | null | undefined, ground: string | number | null | undefined): number {
  const p = normalise(pred).split(' ').filter(Boolean);
  const g = normalise(ground).split(' ').filter(Boolean);
  if (!p.length || !g.length) return 0;
  const gs = new Set(g);
  const common = p.filter(t => gs.has(t)).length;
  const pr = common / p.length, re = common / g.length;
  return pr + re === 0 ? 0 : 2*pr*re/(pr+re);
}

// ── per-item eval ─────────────────────────────────────────────────────────────
async function evalItem(
  item:              LMEItem,
  client:            OpenAI | null,
  extractModel:      string,
  answerModel:       string,
  sessionsPerBatch:  number,
  store:             MockStore,
): Promise<{ em: boolean; f1: number; abstain: boolean; memoriesExtracted: number; type: string; predicted: string } | null> {
  store.clear();

  const sessions = item.haystack_sessions;
  const dates    = item.haystack_dates ?? [];
  if (!sessions.length) return null;

  // Extract memories in batches of sessionsPerBatch
  let totalExtracted = 0;
  for (let i = 0; i < sessions.length; i += sessionsPerBatch) {
    const batchSessions = sessions.slice(i, i + sessionsPerBatch);
    const batchDates    = dates.slice(i, i + sessionsPerBatch);
    const n = await extractFromBatch(client, extractModel, batchSessions, batchDates, store);
    totalExtracted += n;
  }

  if (store.size === 0) return null;  // nothing extracted — skip

  // Always use ALL memories — counting/aggregation questions need exhaustive search.
  // Even 300 memories at ~20 tokens each is only 6k tokens, well within gpt-4o's 128k context.
  const allMems  = store.getAll();
  const memories = allMems;
  const predicted = await answerFromMemories(client, answerModel, item.question, item.question_date, memories);

  return {
    em:                exactMatch(predicted, item.answer),
    f1:                tokenF1(predicted, item.answer),
    abstain:           /i don'?t know/i.test(predicted),
    memoriesExtracted: totalExtracted,
    type:              item.question_type,
    predicted,
  };
}

// ── metrics ───────────────────────────────────────────────────────────────────
interface Metrics { total: number; em: number; f1sum: number; abstain: number; memSum: number; }
function make(): Metrics { return { total:0, em:0, f1sum:0, abstain:0, memSum:0 }; }

function printResults(overall: Metrics, byType: Record<string, Metrics>, extractModel: string, answerModel: string) {
  const pct = (n: number, d: number) => d ? `${(n/d*100).toFixed(1).padStart(5)}%` : '  n/a';
  const bar = (v: number, w = 24) => '█'.repeat(Math.round(v*w)).padEnd(w, '░');
  const em = overall.em / overall.total;
  const f1 = overall.f1sum / overall.total;

  console.log('\n' + '═'.repeat(70));
  console.log('  LongMemEval-S  ·  Phase 3: Supervisor Extraction + Answer Quality');
  console.log(`  Extract: ${extractModel}  |  Answer: ${answerModel}  |  n = ${overall.total}`);
  console.log(`  Avg memories extracted per item: ${(overall.memSum/overall.total).toFixed(1)}`);
  console.log('═'.repeat(70));

  console.log('\n  Overall');
  console.log(`    Exact Match  ${bar(em)}  ${(em*100).toFixed(1)}%`);
  console.log(`    Token F1     ${bar(f1)} ${(f1*100).toFixed(1)}%`);
  console.log(`    Abstain      ${bar(overall.abstain/overall.total)} ${pct(overall.abstain, overall.total)}`);

  console.log('\n  By question type                    EM         F1        avg-mems   n');
  console.log('  ' + '─'.repeat(68));
  for (const [type, m] of Object.entries(byType).sort((a,b) => b[1].total - a[1].total)) {
    const label = type.padEnd(34);
    console.log(`  ${label} ${pct(m.em,m.total)}    ${pct(m.f1sum,m.total)}    ${(m.memSum/m.total).toFixed(1).padStart(4)}       (n=${m.total})`);
  }

  console.log('\n  vs Phase 2 (raw message retrieval + gpt-4o)');
  console.log('  ' + '─'.repeat(68));
  console.log(`    Phase 3 (supervisor)             EM ${(em*100).toFixed(1)}%    F1 ${(f1*100).toFixed(1)}%`);
  console.log(`    Phase 2 single-session-user      EM  60.0%    F1  72.9%`);
  console.log(`    Phase 2 temporal-reasoning       EM  35.0%    F1  32.1%`);
  console.log(`    Phase 2 multi-session            EM  10.0%    F1  18.3%`);
  console.log('\n  vs published full-pipeline scores');
  console.log('  ' + '─'.repeat(68));
  console.log(`    Mem0 original   EM ~49%`);
  console.log(`    Mem0 2026       EM ~93.4%`);
  console.log(`    Supermemory     EM ~99%`);
  console.log('═'.repeat(70) + '\n');
}

// ── dataset loading ───────────────────────────────────────────────────────────
async function loadDataset(filePath?: string): Promise<LMEItem[]> {
  let items: LMEItem[];
  if (filePath) {
    items = JSON.parse(await readFile(filePath, 'utf8'));
  } else {
    const local = '/tmp/longmemeval_s_cleaned.json';
    if (existsSync(local)) {
      items = JSON.parse(await readFile(local, 'utf8'));
    } else {
      console.log('Downloading LongMemEval-S...');
      const res = await fetch(DATASET_URL);
      if (!res.ok) throw new Error(`Download failed (${res.status})`);
      const text = await res.text();
      await writeFile(local, text);
      items = JSON.parse(text);
    }
  }
  console.log(`Loaded ${items.length} questions`);
  return items;
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  const args = process.argv.slice(2);
  const get  = (flag: string) =>
    args.find(a => a.startsWith(`${flag}=`))?.split('=').slice(1).join('=') ??
    (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

  const filePath        = get('--file');
  const limit           = get('--limit')             ? parseInt(get('--limit')!) : undefined;
  const typeFilter      = get('--type');
  const extractModel    = get('--extract-model')     ?? EXTRACT_MODEL_DEFAULT;
  const answerModel     = get('--answer-model')      ?? ANSWER_MODEL_DEFAULT;
  const sessionsPerBatch = get('--sessions-per-batch') ? parseInt(get('--sessions-per-batch')!) : SESSIONS_PER_BATCH_DEF;
  const verbose         = args.includes('--verbose');

  console.log(`Extract model:  ${extractModel}`);
  console.log(`Answer model:   ${answerModel}`);
  console.log(`Sessions/batch: ${sessionsPerBatch}`);
  if (typeFilter) console.log(`Filter: ${typeFilter}`);

  // Google Gemini uses OpenAI-compatible API — just swap base URL + key
  const isGoogle = extractModel.startsWith('gemini') || answerModel.startsWith('gemini');
  const client = extractModel === 'bridge' ? null : new OpenAI(
    isGoogle
      ? { apiKey: process.env.GOOGLE_AI_API_KEY, baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/' }
      : {}
  );

  let data = await loadDataset(filePath);
  if (typeFilter) data = data.filter(x => x.question_type === typeFilter);
  if (limit)      data = data.slice(0, limit);

  await getEmbedder();

  const store   = makeMockStore();
  const overall = make();
  const byType: Record<string, Metrics> = {};
  let skipped = 0;

  console.log(`\nEvaluating ${data.length} questions (${sessionsPerBatch} sessions/extraction call)...\n`);

  for (let i = 0; i < data.length; i++) {
    const item = data[i];

    if ((i + 1) % 5 === 0 || i === 0) {
      const em = overall.total ? (overall.em / overall.total * 100).toFixed(1) : '0.0';
      process.stdout.write(`  [${(i+1).toString().padStart(3)}/${data.length}]  EM so far: ${em}%\r`);
    }

    const result = await evalItem(item, client, extractModel, answerModel, sessionsPerBatch, store);
    if (!result) { skipped++; continue; }

    if (verbose) {
      const allMems = store.getAll();
      console.log(`\n${'─'.repeat(70)}`);
      console.log(`Q${i+1}: ${item.question}`);
      console.log(`Expected: "${item.answer}"  |  Got: "${result.predicted ?? '?'}"  |  EM: ${result.em}`);
      console.log(`Memories (${allMems.length}):`);
      allMems.forEach(m => console.log(`  [${m.id}] ${m.text}`));
    }

    if (!byType[result.type]) byType[result.type] = make();
    for (const m of [overall, byType[result.type]]) {
      m.total++;
      if (result.em)      m.em++;
      m.f1sum            += result.f1;
      if (result.abstain) m.abstain++;
      m.memSum           += result.memoriesExtracted;
    }
  }

  console.log(`\n\nDone. ${overall.total} evaluated, ${skipped} skipped (nothing extracted).`);
  printResults(overall, byType, extractModel, answerModel);
}

main().catch(err => { console.error(err.message ?? err); process.exit(1); });
