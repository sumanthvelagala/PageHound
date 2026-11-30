/**
 * LongMemEval Phase 1 — Retrieval quality benchmark
 *
 * Tests pure retrieval: embeds all messages from each question's haystack,
 * queries with the question, checks whether the answer message (has_answer=true)
 * surfaces in top-k. Isolates embedding quality from extraction quality.
 *
 * Dataset: LongMemEval-S (ICLR 2025) — 500 questions, ~493 messages per haystack
 *   https://github.com/xiaowu0162/LongMemEval
 *   https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned
 *
 * Published scores (full pipeline, extraction + retrieval):
 *   Supermemory        ~99%
 *   Mem0 (2026)        93.4%
 *   Mem0 (original)    ~49%
 *
 * Usage:
 *   cd browser && npx tsx longmemeval.ts           # auto-downloads dataset
 *   npx tsx longmemeval.ts --limit 100             # quick 100-question run
 *   npx tsx longmemeval.ts --file /tmp/lme.json    # use local file
 */

import { pipeline, env } from '@huggingface/transformers';
import { join } from 'path';
import { fileURLToPath } from 'url';

// Point directly at the local cache — avoids HuggingFace Hub network checks
const __dir = fileURLToPath(new URL('.', import.meta.url));
env.cacheDir          = join(__dir, 'node_modules/@huggingface/transformers/.cache');
env.allowLocalModels  = true;
env.allowRemoteModels = false;
import { writeFile, readFile } from 'fs/promises';
import { existsSync }         from 'fs';
import { createHash }         from 'crypto';

// ── config ────────────────────────────────────────────────────────────────────
const EVAL_KS     = [1, 3, 5] as const;
const BATCH_SIZE  = 64;
const MODEL       = 'Xenova/all-MiniLM-L6-v2';
const DATASET_URL = 'https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned' +
                    '/resolve/main/longmemeval_s_cleaned.json';
const CACHE_FILE  = '/tmp/longmemeval_emb_cache.json';

// ── types ─────────────────────────────────────────────────────────────────────
interface Message {
  role:       string;
  content:    string;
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
  haystack_dates:       string[];       // date per session, parallel to haystack_sessions
  answer_session_ids:   string[];
}

// ── embedder ──────────────────────────────────────────────────────────────────
let _embedder: Awaited<ReturnType<typeof pipeline>> | null = null;
async function getEmbedder() {
  if (!_embedder) {
    process.stdout.write('Loading all-MiniLM-L6-v2 q8... ');
    _embedder = await pipeline('feature-extraction', MODEL, {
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

// ── embedding cache (avoid re-embedding identical messages across questions) ──
const embCache = new Map<string, number[]>();

function msgKey(content: string): string {
  return createHash('sha1').update(content).digest('hex').slice(0, 16);
}

async function embedWithCache(texts: string[]): Promise<number[][]> {
  const toEmbed: string[] = [];
  const toEmbedKeys: string[] = [];

  for (const t of texts) {
    const k = msgKey(t);
    if (!embCache.has(k)) { toEmbed.push(t); toEmbedKeys.push(k); }
  }

  if (toEmbed.length) {
    const embs = await embedBatch(toEmbed);
    for (let i = 0; i < toEmbedKeys.length; i++) {
      embCache.set(toEmbedKeys[i], embs[i]);
    }
  }

  return texts.map(t => embCache.get(msgKey(t))!);
}

// ── vector search ─────────────────────────────────────────────────────────────
function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function rankMessages(
  queryEmb: number[],
  pool: Array<{ idx: number; emb: number[] }>,
  k: number,
): number[] {
  return pool
    .map(p => ({ idx: p.idx, score: dot(queryEmb, p.emb) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k)
    .map(x => x.idx);
}

// ── date-proximity re-ranker ───────────────────────────────────────────────────
// Dates stay out of embeddings entirely. We parse temporal expressions from the
// question text to infer a target window, then combine semantic + date scores.

interface TemporalWindow {
  center:     Date;
  radiusDays: number;
}

const MONTH_NAMES = [
  'january','february','march','april','may','june',
  'july','august','september','october','november','december',
];

function inferTemporalWindow(question: string, questionDate: string): TemporalWindow | null {
  if (!questionDate) return null;
  const qDate = new Date(questionDate);
  if (isNaN(qDate.getTime())) return null;
  const q = question.toLowerCase();

  // "X years/months/weeks/days ago"
  const agoM = q.match(/(\d+(?:\.\d+)?)\s+(year|month|week|day)s?\s+ago/);
  if (agoM) {
    const n    = parseFloat(agoM[1]);
    const unit = agoM[2] as 'year'|'month'|'week'|'day';
    const days: Record<string, number> = { year: 365, month: 30.5, week: 7, day: 1 };
    const rads: Record<string, number> = { year: 90,  month: 15,   week: 5,  day: 2 };
    const center = new Date(qDate.getTime() - n * days[unit] * 86400000);
    return { center, radiusDays: Math.max(7, n * rads[unit]) };
  }

  // "last year/month/week"
  const lastM = q.match(/\blast\s+(year|month|week)\b/);
  if (lastM) {
    const unit = lastM[1] as 'year'|'month'|'week';
    const days: Record<string, number> = { year: 365, month: 30.5, week: 7 };
    const rads: Record<string, number> = { year: 182, month: 15,   week: 5  };
    const center = new Date(qDate.getTime() - days[unit] * 86400000);
    return { center, radiusDays: rads[unit] };
  }

  // "in [month name]" e.g. "in January"
  for (let mi = 0; mi < MONTH_NAMES.length; mi++) {
    if (q.includes(MONTH_NAMES[mi])) {
      let year = qDate.getFullYear();
      if (mi > qDate.getMonth()) year--;   // that month is in the past year
      const center = new Date(year, mi, 15);
      return { center, radiusDays: 20 };
    }
  }

  // "in [year]"  e.g. "in 2022"
  const yearM = q.match(/\bin\s+(20\d{2}|19\d{2})\b/);
  if (yearM) {
    const center = new Date(parseInt(yearM[1]), 6, 1);   // mid-year
    return { center, radiusDays: 182 };
  }

  // "recently" / "current" / "now" → strong recency
  if (/\b(recently|latest|current|now|today|this year|this month)\b/.test(q)) {
    return { center: qDate, radiusDays: 60 };
  }

  // "before" / "previous" / "used to" → mild anti-recency (1 year back)
  if (/\b(before|previous|previously|used to|former|earlier|back then|old)\b/.test(q)) {
    const center = new Date(qDate.getTime() - 365 * 86400000);
    return { center, radiusDays: 365 };
  }

  return null;
}

function computeDateScore(
  sessionDate:  string,
  window:       TemporalWindow | null,
  questionDate: string,
): number {
  if (!sessionDate) return 0.5;
  const d = new Date(sessionDate);
  if (isNaN(d.getTime())) return 0.5;

  if (window) {
    const diffDays = Math.abs(d.getTime() - window.center.getTime()) / 86400000;
    return Math.exp(-0.5 * Math.pow(diffDays / window.radiusDays, 2));  // Gaussian
  }

  // No temporal hint — weak recency fallback (1-year half-life)
  if (!questionDate) return 0.5;
  const qDate = new Date(questionDate);
  if (isNaN(qDate.getTime())) return 0.5;
  const daysDiff = Math.abs(qDate.getTime() - d.getTime()) / 86400000;
  return Math.exp(-daysDiff / 365);
}

// ── per-item eval ─────────────────────────────────────────────────────────────
type EvalMode = 'baseline' | 'date-tags' | 'date-rerank';

const DATE_RERANK_PRE_K = 50;   // semantic candidates before date re-ranking
const DATE_RERANK_ALPHA = 0.2;  // weight of date score (1-alpha = semantic weight)

async function evalItem(
  item: LMEItem,
  mode: EvalMode,
): Promise<{ rank: number; type: string } | null> {
  // flatten all messages, tracking which have has_answer=true
  const allMessages: Message[] = [];
  const allDates:    string[]  = [];

  for (let si = 0; si < item.haystack_sessions.length; si++) {
    const date = item.haystack_dates?.[si] ?? '';
    for (const msg of item.haystack_sessions[si]) {
      allMessages.push(msg);
      allDates.push(date);
    }
  }

  const answerIndices = new Set<number>();
  allMessages.forEach((m, i) => { if (m.has_answer) answerIndices.add(i); });

  if (answerIndices.size === 0) return null;

  const topK = Math.max(...EVAL_KS as unknown as number[]);

  if (mode === 'date-tags') {
    // date-tags: prefix every message and query with date before embedding
    const contents = allMessages.map((m, i) =>
      allDates[i] ? `[${allDates[i]}] ${m.content}` : m.content,
    );
    const embs = await embedWithCache(contents);
    const pool = embs.map((emb, idx) => ({ idx, emb }));
    const queryText = item.question_date
      ? `[Today: ${item.question_date}] ${item.question}`
      : item.question;
    const [queryEmb] = await embedBatch([queryText]);
    const ranked = rankMessages(queryEmb, pool, topK);
    const rank = ranked.findIndex(i => answerIndices.has(i));
    return { rank: rank === -1 ? -1 : rank + 1, type: item.question_type };
  }

  // pure semantic embeddings (no date prefix) — used by both baseline and date-rerank
  const embs = await embedWithCache(allMessages.map(m => m.content));
  const pool = embs.map((emb, idx) => ({ idx, emb }));
  const [queryEmb] = await embedBatch([item.question]);

  if (mode === 'baseline') {
    const ranked = rankMessages(queryEmb, pool, topK);
    const rank = ranked.findIndex(i => answerIndices.has(i));
    return { rank: rank === -1 ? -1 : rank + 1, type: item.question_type };
  }

  // mode === 'date-rerank'
  // Pass 1: semantic retrieval → top-N candidates (embeddings stay date-free)
  const candidates = pool
    .map(p => ({ idx: p.idx, score: dot(queryEmb, p.emb) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, DATE_RERANK_PRE_K);

  // Pass 2: combine semantic score with date proximity (no re-embedding needed)
  const window   = inferTemporalWindow(item.question, item.question_date);
  const maxScore = candidates[0]?.score ?? 1;

  const reranked = candidates
    .map(({ idx, score }) => {
      const normSem  = maxScore > 0 ? score / maxScore : 0;
      const dateSc   = computeDateScore(allDates[idx], window, item.question_date);
      return { idx, combined: (1 - DATE_RERANK_ALPHA) * normSem + DATE_RERANK_ALPHA * dateSc };
    })
    .sort((a, b) => b.combined - a.combined)
    .slice(0, topK)
    .map(x => x.idx);

  const rank = reranked.findIndex(i => answerIndices.has(i));
  return { rank: rank === -1 ? -1 : rank + 1, type: item.question_type };
}

// ── metrics ───────────────────────────────────────────────────────────────────
interface Metrics {
  total:     number;
  recallAtK: Record<number, number>;
  mrr:       number;
}

function computeMetrics(results: Array<{ rank: number; type: string }>): {
  overall: Metrics;
  byType:  Record<string, Metrics>;
} {
  const make = (): Metrics => ({
    total:     0,
    recallAtK: Object.fromEntries(EVAL_KS.map(k => [k, 0])),
    mrr:       0,
  });

  const overall = make();
  const byType: Record<string, Metrics> = {};

  for (const r of results) {
    if (!byType[r.type]) byType[r.type] = make();
    for (const m of [overall, byType[r.type]]) {
      m.total++;
      for (const k of EVAL_KS) {
        if (r.rank !== -1 && r.rank <= k) m.recallAtK[k]++;
      }
      if (r.rank !== -1) m.mrr += 1 / r.rank;
    }
  }

  // normalise
  for (const m of [overall, ...Object.values(byType)]) {
    for (const k of EVAL_KS) m.recallAtK[k] /= m.total;
    m.mrr /= m.total;
  }

  return { overall, byType };
}

// ── reporting ─────────────────────────────────────────────────────────────────
function printResults(overall: Metrics, byType: Record<string, Metrics>, mode: EvalMode) {
  const pct = (n: number) => `${(n * 100).toFixed(1).padStart(5)}%`;
  const bar = (n: number, w = 24) => '█'.repeat(Math.round(n * w)).padEnd(w, '░');
  const modeLabel = mode === 'date-tags' ? 'date-tags' : mode === 'date-rerank' ? 'date-rerank' : 'baseline';

  console.log('\n' + '═'.repeat(62));
  console.log('  LongMemEval-S  ·  Phase 1: Retrieval Quality');
  console.log(`  Model: all-MiniLM-L6-v2 q8  |  mode: ${modeLabel}  |  n =`, overall.total);
  console.log('═'.repeat(62));

  console.log('\n  Overall');
  for (const k of EVAL_KS) {
    console.log(`    Recall@${k}  ${bar(overall.recallAtK[k])} ${pct(overall.recallAtK[k])}`);
  }
  console.log(`    MRR       ${bar(overall.mrr)} ${pct(overall.mrr)}`);

  console.log('\n  By question type                   Recall@1  Recall@3  Recall@5');
  console.log('  ' + '─'.repeat(60));
  for (const [type, m] of Object.entries(byType).sort((a, b) => b[1].total - a[1].total)) {
    const label = type.padEnd(34);
    const r1    = pct(m.recallAtK[1]);
    const r3    = pct(m.recallAtK[3]);
    const r5    = pct(m.recallAtK[5]);
    console.log(`  ${label} ${r1}    ${r3}    ${r5}   (n=${m.total})`);
  }

  console.log('\n  vs published full-pipeline scores (extraction + retrieval)');
  console.log('  ─'.repeat(31));
  const our = pct(overall.recallAtK[5]);
  console.log(`    PageHound (retrieval only)   Recall@5 ${our}`);
  console.log(`    Mem0 original                Recall@5  ~49%   ← our floor to beat`);
  console.log(`    Mem0 2026                    Recall@5  ~93%`);
  console.log(`    Supermemory                  Recall@5  ~99%   ← target`);
  console.log('\n  Phase 2 (supervisor + extraction) will close the gap to published scores.');
  console.log('═'.repeat(62) + '\n');
}

// ── dataset loading ───────────────────────────────────────────────────────────
async function loadDataset(filePath?: string): Promise<LMEItem[]> {
  let items: LMEItem[];

  if (filePath) {
    console.log(`Loading ${filePath}...`);
    items = JSON.parse(await readFile(filePath, 'utf8'));
  } else {
    const local = '/tmp/longmemeval_s_cleaned.json';
    if (existsSync(local)) {
      console.log(`Using cached dataset at ${local}`);
      items = JSON.parse(await readFile(local, 'utf8'));
    } else {
      console.log('Downloading LongMemEval-S from HuggingFace...');
      const res = await fetch(DATASET_URL);
      if (!res.ok) throw new Error(
        `Download failed (${res.status}). Try manually:\n` +
        `  curl -L "${DATASET_URL}" -o /tmp/longmemeval_s_cleaned.json`,
      );
      const text = await res.text();
      await writeFile(local, text);
      console.log(`Saved to ${local}`);
      items = JSON.parse(text);
    }
  }

  console.log(`Loaded ${items.length} questions`);
  return items;
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  const args     = process.argv.slice(2);
  const get      = (flag: string) =>
    args.find(a => a.startsWith(`${flag}=`))?.split('=').slice(1).join('=') ??
    (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

  const filePath   = get('--file');
  const limit      = get('--limit') ? parseInt(get('--limit')!) : undefined;
  const typeFilter = get('--type');   // e.g. --type temporal-reasoning

  const mode: EvalMode =
    args.includes('--date-rerank') ? 'date-rerank' :
    args.includes('--date-tags')   ? 'date-tags'   :
    'baseline';

  if (mode !== 'baseline') console.log(`Mode: ${mode}`);
  if (typeFilter) console.log(`Filter: question_type = "${typeFilter}"`);

  let items = await loadDataset(filePath);
  if (typeFilter) items = items.filter(x => x.question_type === typeFilter);
  if (limit) items = items.slice(0, limit);

  // warm up embedder
  await getEmbedder();

  const rawResults: Array<{ rank: number; type: string }> = [];
  let   skipped = 0;

  console.log(`\nEvaluating ${items.length} questions (~${
    Math.round(items.reduce((s, x) =>
      s + x.haystack_sessions.reduce((a, b) => a + b.length, 0), 0) / items.length)
  } messages/haystack)...\n`);

  for (let i = 0; i < items.length; i++) {
    if ((i + 1) % 25 === 0 || i === 0) {
      const done = rawResults.length;
      const r5   = done ? rawResults.filter(r => r.rank !== -1 && r.rank <= 5).length / done : 0;
      process.stdout.write(`  [${(i + 1).toString().padStart(3)}/${items.length}]  Recall@5 so far: ${(r5 * 100).toFixed(1)}%\r`);
    }

    const result = await evalItem(items[i], mode);
    if (result === null) { skipped++; continue; }
    rawResults.push(result);
  }

  console.log(`\n\nDone. ${rawResults.length} evaluated, ${skipped} skipped (abstention questions).`);

  const { overall, byType } = computeMetrics(rawResults);
  printResults(overall, byType, mode);
}

main().catch(err => { console.error(err.message ?? err); process.exit(1); });
