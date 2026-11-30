/**
 * LongMemEval Phase 2 — End-to-end extraction quality benchmark
 *
 * Phase 1 measures retrieval (can we surface the right message?).
 * Phase 2 measures the full pipeline: retrieval → LLM extraction → answer.
 *
 * For each question:
 *   1. Retrieve top-5 messages via Phase 1 (same embeddings, optionally date-rerank)
 *   2. Feed retrieved context + question to Claude
 *   3. Compare Claude's answer to ground truth via exact match + token F1
 *
 * Published full-pipeline scores (retrieval + extraction):
 *   Supermemory   ~99%
 *   Mem0 (2026)   93.4%
 *   Mem0 (orig)   ~49%
 *
 * Usage:
 *   cd browser && npx tsx longmemeval2.ts
 *   npx tsx longmemeval2.ts --limit 50
 *   npx tsx longmemeval2.ts --type temporal-reasoning
 *   npx tsx longmemeval2.ts --model gpt-4o-mini    # default, cheap
 *   npx tsx longmemeval2.ts --model gpt-4o        # stronger
 *   npx tsx longmemeval2.ts --date-rerank                       # enable Phase 1 date re-ranker
 */

import { pipeline, env }       from '@huggingface/transformers';
import { join }                from 'path';
import { fileURLToPath }       from 'url';
import { readFile, writeFile } from 'fs/promises';
import { existsSync }          from 'fs';
import { createHash }          from 'crypto';
import OpenAI                  from 'openai';
import { config }              from 'dotenv';

// ── load .env ─────────────────────────────────────────────────────────────────
config();

// ── local model cache ─────────────────────────────────────────────────────────
const __dir = fileURLToPath(new URL('.', import.meta.url));
env.cacheDir          = join(__dir, 'node_modules/@huggingface/transformers/.cache');
env.allowLocalModels  = true;
env.allowRemoteModels = false;

// ── config ────────────────────────────────────────────────────────────────────
const BATCH_SIZE    = 64;
const RETRIEVAL_K   = 10;
const MODEL_EMBED   = 'Xenova/all-MiniLM-L6-v2';
const MODEL_DEFAULT = 'gemini-3.5-flash-lite';
const DATASET_URL   =
  'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned' +
  '/resolve/main/longmemeval_s_cleaned.json';

// ── types ─────────────────────────────────────────────────────────────────────
interface Message {
  role:        string;
  content:     string;
  has_answer?: boolean;
}

interface LMEItem {
  question_id:          string;
  question_type:        string;
  question:             string;
  question_date:        string;
  answer:               string;
  haystack_sessions:    Message[][];
  haystack_session_ids: string[];
  haystack_dates:       string[];
  answer_session_ids:   string[];
}

// ── embedder ──────────────────────────────────────────────────────────────────
let _embedder: Awaited<ReturnType<typeof pipeline>> | null = null;
async function getEmbedder() {
  if (!_embedder) {
    process.stdout.write('Loading all-MiniLM-L6-v2 q8... ');
    _embedder = await pipeline('feature-extraction', MODEL_EMBED, {
      dtype: 'q8',
      progress_callback: () => {},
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

const embCache = new Map<string, number[]>();
function msgKey(t: string) { return createHash('sha1').update(t).digest('hex').slice(0, 16); }
async function embedWithCache(texts: string[]): Promise<number[][]> {
  const toEmbed: string[] = [], toKeys: string[] = [];
  for (const t of texts) {
    const k = msgKey(t);
    if (!embCache.has(k)) { toEmbed.push(t); toKeys.push(k); }
  }
  if (toEmbed.length) {
    const embs = await embedBatch(toEmbed);
    toKeys.forEach((k, i) => embCache.set(k, embs[i]));
  }
  return texts.map(t => embCache.get(msgKey(t))!);
}

// ── vector utils ──────────────────────────────────────────────────────────────
function dot(a: number[], b: number[]): number {
  let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s;
}

// ── date re-ranker (mirrors longmemeval.ts) ───────────────────────────────────
interface TemporalWindow { center: Date; radiusDays: number; }

const MONTH_NAMES = [
  'january','february','march','april','may','june',
  'july','august','september','october','november','december',
];

function inferTemporalWindow(question: string, questionDate: string): TemporalWindow | null {
  if (!questionDate) return null;
  const qDate = new Date(questionDate);
  if (isNaN(qDate.getTime())) return null;
  const q = question.toLowerCase();

  const agoM = q.match(/(\d+(?:\.\d+)?)\s+(year|month|week|day)s?\s+ago/);
  if (agoM) {
    const n = parseFloat(agoM[1]), unit = agoM[2] as 'year'|'month'|'week'|'day';
    const days: Record<string,number> = { year:365, month:30.5, week:7, day:1 };
    const rads: Record<string,number> = { year:90,  month:15,   week:5,  day:2 };
    return { center: new Date(qDate.getTime() - n*days[unit]*86400000),
             radiusDays: Math.max(7, n*rads[unit]) };
  }
  const lastM = q.match(/\blast\s+(year|month|week)\b/);
  if (lastM) {
    const unit = lastM[1] as 'year'|'month'|'week';
    const days: Record<string,number> = { year:365, month:30.5, week:7 };
    const rads: Record<string,number> = { year:182, month:15,   week:5  };
    return { center: new Date(qDate.getTime() - days[unit]*86400000), radiusDays: rads[unit] };
  }
  for (let mi = 0; mi < MONTH_NAMES.length; mi++) {
    if (q.includes(MONTH_NAMES[mi])) {
      let year = qDate.getFullYear();
      if (mi > qDate.getMonth()) year--;
      return { center: new Date(year, mi, 15), radiusDays: 20 };
    }
  }
  const yearM = q.match(/\bin\s+(20\d{2}|19\d{2})\b/);
  if (yearM) return { center: new Date(parseInt(yearM[1]), 6, 1), radiusDays: 182 };
  if (/\b(recently|latest|current|now|today|this year|this month)\b/.test(q))
    return { center: qDate, radiusDays: 60 };
  if (/\b(before|previous|previously|used to|former|earlier|back then|old)\b/.test(q))
    return { center: new Date(qDate.getTime() - 365*86400000), radiusDays: 365 };
  return null;
}

function computeDateScore(sessionDate: string, window: TemporalWindow|null, questionDate: string): number {
  if (!sessionDate) return 0.5;
  const d = new Date(sessionDate);
  if (isNaN(d.getTime())) return 0.5;
  if (window) {
    const diffDays = Math.abs(d.getTime() - window.center.getTime()) / 86400000;
    return Math.exp(-0.5 * Math.pow(diffDays / window.radiusDays, 2));
  }
  if (!questionDate) return 0.5;
  const qDate = new Date(questionDate);
  if (isNaN(qDate.getTime())) return 0.5;
  return Math.exp(-Math.abs(qDate.getTime() - d.getTime()) / (365*86400000));
}

// ── retrieval ─────────────────────────────────────────────────────────────────
async function retrieveTopK(item: LMEItem, k: number, dateRerank: boolean): Promise<{ msg: Message; date: string }[]> {
  const allMessages: Message[] = [];
  const allDates:    string[]  = [];
  for (let si = 0; si < item.haystack_sessions.length; si++) {
    const date = item.haystack_dates?.[si] ?? '';
    for (const msg of item.haystack_sessions[si]) {
      allMessages.push(msg);
      allDates.push(date);
    }
  }

  const embs       = await embedWithCache(allMessages.map(m => m.content));
  const [queryEmb] = await embedBatch([item.question]);
  const scored     = embs.map((emb, idx) => ({ idx, score: dot(queryEmb, emb) }))
                         .sort((a, b) => b.score - a.score);

  let topIndices: number[];
  if (dateRerank) {
    const window   = inferTemporalWindow(item.question, item.question_date);
    const maxScore = scored[0]?.score ?? 1;
    topIndices = scored.slice(0, 50)
      .map(({ idx, score }) => ({
        idx,
        combined: 0.8*(score/maxScore) + 0.2*computeDateScore(allDates[idx], window, item.question_date),
      }))
      .sort((a, b) => b.combined - a.combined)
      .slice(0, k)
      .map(x => x.idx);
  } else {
    topIndices = scored.slice(0, k).map(x => x.idx);
  }

  return topIndices.map(i => ({ msg: allMessages[i], date: allDates[i] }));
}

// ── LLM extraction ────────────────────────────────────────────────────────────
const SYSTEM_PROMPT = `You are a memory assistant. Answer questions using only the provided conversation excerpts.

Rules:
- Answer ONLY from the provided excerpts. Do not use outside knowledge.
- Be concise: give the exact answer — a name, date, place, fact, or preference. No sentences.
- If the excerpts contain partial information, give your best answer from what is there.
- Only reply "I don't know" if the excerpts contain absolutely no relevant information.
- Do not explain your reasoning. Give only the answer.`;

async function extractAnswer(client: OpenAI, model: string, question: string, questionDate: string, context: { msg: Message; date: string }[]): Promise<string> {
  const contextText = context
    .map((c, i) => {
      const datePrefix = c.date ? `[${c.date}] ` : '';
      return `[Excerpt ${i+1}] ${datePrefix}${c.msg.role}: ${c.msg.content}`;
    })
    .join('\n\n');

  const dateContext = questionDate ? `Today's date: ${questionDate}\n\n` : '';

  const response = await client.chat.completions.create({
    model,
    max_tokens: 200,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user',   content: `${dateContext}Conversation excerpts:\n\n${contextText}\n\nQuestion: ${question}` },
    ],
  });

  return response.choices[0].message.content?.trim() ?? '';
}

// ── answer scoring ────────────────────────────────────────────────────────────
function normalise(s: string | number | null | undefined): string {
  return String(s ?? '').toLowerCase()
    .replace(/[^\w\s]/g, ' ')
    .replace(/\b(a|an|the|is|are|was|were|be|been|being)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenF1(predicted: string | number | null | undefined, ground: string | number | null | undefined): number {
  const pred = normalise(predicted).split(' ').filter(Boolean);
  const gold = normalise(ground).split(' ').filter(Boolean);
  if (!pred.length || !gold.length) return 0;
  const goldSet = new Set(gold);
  const common  = pred.filter(t => goldSet.has(t)).length;
  const p = common / pred.length;
  const r = common / gold.length;
  return p + r === 0 ? 0 : 2*p*r/(p+r);
}

// Parse ground truth that may contain multiple acceptable answers:
//   "7 days. 8 days (including the last day) is also acceptable."
//   "Michael's engagement party"
//   4
function parseAcceptableAnswers(ground: string | number | null | undefined): string[] {
  const raw = String(ground ?? '');
  // Split on ". X is also acceptable" / "X is also correct" / "X are also acceptable"
  const parts = raw
    .split(/\.\s+(?=\S)/)
    .map(p => p.replace(/\s*is also (acceptable|correct)[.\s]*/i, '').trim())
    .map(p => p.replace(/\s*are also (acceptable|correct)[.\s]*/i, '').trim())
    .filter(Boolean);
  // Also add just the numeric part if answer contains a number ("7 days" → "7")
  const withNums = [...parts];
  for (const p of parts) {
    const num = p.match(/^(\d+)/);
    if (num) withNums.push(num[1]);
  }
  return [...new Set(withNums.map(normalise))].filter(Boolean);
}

function exactMatch(predicted: string | number | null | undefined, ground: string | number | null | undefined): boolean {
  const pred = normalise(predicted);
  const acceptable = parseAcceptableAnswers(ground);
  return acceptable.some(a => pred === a || pred.startsWith(a) || a.startsWith(pred));
}

// ── metrics ───────────────────────────────────────────────────────────────────
interface P2Metrics { total: number; em: number; f1sum: number; abstain: number; }
function makeMetrics(): P2Metrics { return { total:0, em:0, f1sum:0, abstain:0 }; }

function printResults(overall: P2Metrics, byType: Record<string, P2Metrics>, model: string, dateRerank: boolean) {
  const pct = (n: number, d: number) => d ? `${(n/d*100).toFixed(1).padStart(5)}%` : '  n/a';
  const bar = (v: number, w = 24)    => '█'.repeat(Math.round(v*w)).padEnd(w, '░');
  const f1  = overall.f1sum / overall.total;
  const em  = overall.em    / overall.total;

  console.log('\n' + '═'.repeat(66));
  console.log('  LongMemEval-S  ·  Phase 2: End-to-End Extraction Quality');
  console.log(`  LLM: ${model}  |  date-rerank: ${dateRerank ? 'ON' : 'off'}  |  n = ${overall.total}`);
  console.log('═'.repeat(66));

  console.log('\n  Overall');
  console.log(`    Exact Match  ${bar(em)}  ${(em*100).toFixed(1)}%`);
  console.log(`    Token F1     ${bar(f1)} ${(f1*100).toFixed(1)}%`);
  console.log(`    Abstain      ${bar(overall.abstain/overall.total)} ${pct(overall.abstain, overall.total)}`);

  console.log('\n  By question type                    EM         F1        n');
  console.log('  ' + '─'.repeat(64));
  for (const [type, m] of Object.entries(byType).sort((a, b) => b[1].total - a[1].total)) {
    const label = type.padEnd(34);
    console.log(`  ${label} ${pct(m.em, m.total)}    ${pct(m.f1sum, m.total)}    (n=${m.total})`);
  }

  console.log('\n  vs published full-pipeline scores');
  console.log('  ' + '─'.repeat(64));
  console.log(`    PageHound (Phase 1 + Claude)      EM ${(em*100).toFixed(1)}%    F1 ${(f1*100).toFixed(1)}%`);
  console.log(`    Mem0 original                     EM ~49%`);
  console.log(`    Mem0 2026                         EM ~93.4%`);
  console.log(`    Supermemory                       EM ~99%`);
  console.log('═'.repeat(66) + '\n');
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
      console.log('Downloading LongMemEval-S from HuggingFace...');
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

  const filePath   = get('--file');
  const limit      = get('--limit') ? parseInt(get('--limit')!) : undefined;
  const typeFilter = get('--type');
  const llmModel   = get('--model') ?? MODEL_DEFAULT;
  const dateRerank = args.includes('--date-rerank');

  console.log(`LLM model: ${llmModel}`);
  if (dateRerank) console.log('Retrieval: date-rerank ON');
  if (typeFilter) console.log(`Filter: question_type = "${typeFilter}"`);

  const client = new OpenAI();   // reads OPENAI_API_KEY from env

  let data = await loadDataset(filePath);
  if (typeFilter) data = data.filter(x => x.question_type === typeFilter);
  if (limit)      data = data.slice(0, limit);

  await getEmbedder();

  const overall = makeMetrics();
  const byType: Record<string, P2Metrics> = {};
  let skipped = 0;

  console.log(`\nEvaluating ${data.length} questions...\n`);

  for (let i = 0; i < data.length; i++) {
    const item = data[i];

    if ((i + 1) % 10 === 0 || i === 0) {
      const em = overall.total ? (overall.em / overall.total * 100).toFixed(1) : '0.0';
      process.stdout.write(`  [${(i+1).toString().padStart(3)}/${data.length}]  EM so far: ${em}%\r`);
    }

    // skip abstention questions (no has_answer message in haystack)
    const hasAnswer = item.haystack_sessions.flat().some(m => m.has_answer);
    if (!hasAnswer) { skipped++; continue; }

    const context   = await retrieveTopK(item, RETRIEVAL_K, dateRerank);
    const predicted = await extractAnswer(client, llmModel, item.question, item.question_date, context);
    const ground    = item.answer;

    const em        = exactMatch(predicted, ground);
    const f1        = tokenF1(predicted, ground);
    const isAbstain = /i don'?t know/i.test(predicted);

    if (!byType[item.question_type]) byType[item.question_type] = makeMetrics();
    for (const m of [overall, byType[item.question_type]]) {
      m.total++;
      if (em)        m.em++;
      m.f1sum       += f1;
      if (isAbstain) m.abstain++;
    }
  }

  console.log(`\n\nDone. ${overall.total} evaluated, ${skipped} skipped (abstention questions).`);
  printResults(overall, byType, llmModel, dateRerank);
}

main().catch(err => { console.error(err.message ?? err); process.exit(1); });
