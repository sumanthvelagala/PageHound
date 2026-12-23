#!/usr/bin/env npx tsx
/**
 * freshstackEval.ts — FreshStack retrieval benchmark using PageHound's search pipeline.
 *
 * Tests PageHound's hybrid BM25 + MiniLM vector search directly (no MCP/LLM overhead)
 * against the FreshStack technical documentation retrieval benchmark.
 *
 * Usage:
 *   npx tsx freshstackEval.ts                     # topic=yolo (smallest, 57 queries)
 *   npx tsx freshstackEval.ts --topic=langchain    # 203 queries
 *   npx tsx freshstackEval.ts --max-docs=500       # limit corpus for speed
 *
 * Topics: yolo | langchain | laravel | angular | godot
 *
 * Requires: pip install freshstack datasets
 */

import path             from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync }    from 'node:child_process';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir }       from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_SRC = path.resolve(__dirname, '../bridge/src/nodeSearch.mjs');
const RESULTS_DIR = path.join(__dirname, 'freshstack-results');

// ── Args ──────────────────────────────────────────────────────────────────────
const argv    = process.argv.slice(2);
const topic   = argv.find(a => a.startsWith('--topic='))?.split('=')[1] ?? 'yolo';
const maxDocs = parseInt(argv.find(a => a.startsWith('--max-docs='))?.split('=')[1] ?? '0');
const topK    = 20;

console.log(`\n=== FreshStack × PageHound Search Benchmark ===`);
console.log(`Topic: ${topic}${maxDocs ? `  (corpus capped at ${maxDocs} docs)` : ''}`);

// ── Step 1: Load FreshStack dataset via Python ────────────────────────────────
console.log(`\n[1/4] Loading FreshStack dataset...`);

const dataPath = path.join(tmpdir(), `freshstack-${topic}${maxDocs ? `-cap${maxDocs}` : ''}.json`);

if (!existsSync(dataPath)) {
  const pyScript = `
import json, sys
try:
    from freshstack.datasets.data_loader import DataLoader
except ImportError:
    print("MISSING_DEP", file=sys.stderr)
    sys.exit(1)

dl = DataLoader(
    queries_repo="freshstack/queries-oct-2024",
    corpus_repo="freshstack/corpus-oct-2024",
    topic="${topic}",
)
corpus, queries, nuggets = dl.load(split="test")
qrels_nuggets, qrels_query, query_to_nuggets = dl.load_qrels(split="test")

max_docs = ${maxDocs}
corpus_items = list(corpus.items())
if max_docs > 0:
    corpus_items = corpus_items[:max_docs]

print(json.dumps({
    "corpus":           {k: v for k, v in corpus_items},
    "queries":          dict(queries),
    "qrels_nuggets":    dict(qrels_nuggets),
    "qrels_query":      dict(qrels_query),
    "query_to_nuggets": dict(query_to_nuggets),
}))
`;

  const result = spawnSync('python3', ['-c', pyScript], { maxBuffer: 500 * 1024 * 1024 });
  if (result.status !== 0) {
    const stderr = result.stderr?.toString() ?? '';
    if (stderr.includes('MISSING_DEP')) {
      console.error('freshstack Python package not installed. Run: pip install freshstack datasets');
    } else {
      console.error('Python error:', stderr.slice(0, 500));
    }
    process.exit(1);
  }
  writeFileSync(dataPath, result.stdout);
  console.log(`  Saved to ${dataPath}`);
} else {
  console.log(`  Using cached data at ${dataPath}`);
}

const data = JSON.parse(readFileSync(dataPath, 'utf8')) as {
  corpus:            Record<string, { text: string; title?: string }>;
  queries:           Record<string, string>;
  qrels_nuggets:     Record<string, Record<string, number>>;
  qrels_query:       Record<string, Record<string, number>>;
  query_to_nuggets:  Record<string, string[]>;
};

const corpusDocs  = Object.entries(data.corpus);
const queryPairs  = Object.entries(data.queries);
console.log(`  Corpus: ${corpusDocs.length.toLocaleString()} docs  Queries: ${queryPairs.length}`);

// ── Step 2: Build index ───────────────────────────────────────────────────────
console.log(`\n[2/4] Building search index (chunking + embedding)...`);
console.log(`  Pipeline: 192-token chunks, MiniLM-L6-v2, BM25+RRF`);

const {
  chunkWords, buildOramaIndex, oramaSearch, hybridSearch, embedBatch,
} = await import(BRIDGE_SRC) as {
  chunkWords:     (words: string[], boundaries: [number, number][], limit?: number, overlap?: number) => { text: string; page: number }[];
  buildOramaIndex:(entries: { text: string; idx: number }[]) => Promise<unknown>;
  oramaSearch:    (db: unknown, query: string, limit: number) => Promise<{ id: number; score: number }[]>;
  hybridSearch:   (queryVec: number[], k: number, bm25Hits: { id: number; score: number }[], chunkVecs: number[][]) => number[];
  embedBatch:     (texts: string[], log?: (s: string) => void) => Promise<number[][]>;
};

const EMBED_BATCH = 64;
const allChunkTexts: string[] = [];
const allDocIds:     string[] = [];

for (const [docId, doc] of corpusDocs) {
  const text  = [doc.title, doc.text].filter(Boolean).join('\n').trim();
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (!words.length) continue;
  const chunks = chunkWords(words, [[0, 1]]);
  for (const chunk of chunks) {
    allChunkTexts.push(chunk.text);
    allDocIds.push(docId);
  }
}

console.log(`  Total chunks: ${allChunkTexts.length.toLocaleString()}`);
process.stdout.write('  Embedding');

const allChunkVecs: number[][] = [];
for (let i = 0; i < allChunkTexts.length; i += EMBED_BATCH) {
  const batch = allChunkTexts.slice(i, i + EMBED_BATCH);
  const vecs  = await embedBatch(batch);
  allChunkVecs.push(...vecs);
  if (i % (EMBED_BATCH * 20) === 0) process.stdout.write('.');
}
console.log(` done`);

process.stdout.write('  Building BM25 index...');
const oramaDb = await buildOramaIndex(allChunkTexts.map((text, idx) => ({ text, idx })));
console.log(' done');

// ── Step 3: Search each query ─────────────────────────────────────────────────
console.log(`\n[3/4] Running ${queryPairs.length} queries...`);

const runResults: Record<string, Record<string, number>> = {};
const latEmbed: number[] = [];
const latSearch: number[] = [];

for (let qi = 0; qi < queryPairs.length; qi++) {
  const [qid, qtext] = queryPairs[qi];
  if (qi % 10 === 0) process.stdout.write(`\r  Query ${qi + 1}/${queryPairs.length}  `);

  const t0 = performance.now();
  const [queryVec] = await embedBatch([qtext]);
  const t1 = performance.now();
  const bm25Hits    = await oramaSearch(oramaDb, qtext, Math.max(200, 3 * topK));
  const topChunkIdx = hybridSearch(queryVec, topK * 5, bm25Hits, allChunkVecs);
  const t2 = performance.now();

  latEmbed.push(t1 - t0);
  latSearch.push(t2 - t1);

  const docScores: Record<string, number> = {};
  for (let rank = 0; rank < topChunkIdx.length; rank++) {
    const chunkIdx = topChunkIdx[rank];
    const docId    = allDocIds[chunkIdx];
    const score    = 1 / (rank + 1);
    if (docScores[docId] === undefined || docScores[docId] < score) {
      docScores[docId] = score;
    }
  }
  runResults[qid] = docScores;
}
console.log(`\r  Done: ${queryPairs.length} queries processed`);

function pct(arr: number[], p: number) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length * p)];
}
const mean = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / arr.length;

console.log(`\n── Latency per query ──`);
console.log(`  embed   mean=${mean(latEmbed).toFixed(0)}ms  p90=${pct(latEmbed, 0.9).toFixed(0)}ms`);
console.log(`  search  mean=${mean(latSearch).toFixed(0)}ms  p90=${pct(latSearch, 0.9).toFixed(0)}ms`);

// ── Step 4: Write runfile + evaluate ─────────────────────────────────────────
console.log(`\n[4/4] Evaluating...`);

mkdirSync(RESULTS_DIR, { recursive: true });
const runfilePath = path.join(RESULTS_DIR, `pagehound-hybrid-${topic}.txt`);
const lines: string[] = [];
for (const [qid, docScores] of Object.entries(runResults)) {
  const ranked = Object.entries(docScores).sort((a, b) => b[1] - a[1]).slice(0, 1000);
  ranked.forEach(([docId, score], rank) => {
    lines.push(`${qid} Q0 ${docId} ${rank} ${score.toFixed(6)} pagehound-hybrid`);
  });
}
writeFileSync(runfilePath, lines.join('\n') + '\n');
console.log(`  Runfile: ${runfilePath} (${lines.length} lines)`);

const evalScript = `
import json, sys
from freshstack.util import load_runfile as util_load_runfile
from freshstack.retrieval.evaluation import EvaluateRetrieval

data     = json.load(open("${dataPath}"))
results  = util_load_runfile("${runfilePath}")
ev       = EvaluateRetrieval(k_values=[10, 20, 50])
alpha_ndcg, coverage, recall = ev.evaluate(
    qrels_nuggets    = data["qrels_nuggets"],
    query_to_nuggets = data["query_to_nuggets"],
    qrels_query      = data["qrels_query"],
    results          = results,
)
print(json.dumps({
    "alpha_ndcg": alpha_ndcg,
    "coverage":   coverage,
    "recall":     recall,
}))
`;

const evalResult = spawnSync('python3', ['-c', evalScript], { maxBuffer: 10 * 1024 * 1024 });
if (evalResult.status !== 0) {
  console.error('Evaluation error:', evalResult.stderr?.toString().slice(0, 500));
  process.exit(1);
}

const scores = JSON.parse(evalResult.stdout.toString()) as {
  alpha_ndcg: Record<string, number>;
  coverage:   Record<string, number>;
  recall:     Record<string, number>;
};

const fmtKey = (obj: Record<string, number>, key: string) =>
  (obj[key] ?? obj[Object.keys(obj)[0]])?.toFixed(4);

console.log(`\n${'─'.repeat(60)}`);
console.log(`FreshStack Results — topic: ${topic}  (PageHound hybrid BM25+MiniLM)`);
console.log(`${'─'.repeat(60)}`);
console.log(`α-nDCG@10 : ${fmtKey(scores.alpha_ndcg, 'NDCG@10')}`);
console.log(`Coverage@20: ${fmtKey(scores.coverage,   'Coverage@20')}`);
console.log(`Recall@50 : ${fmtKey(scores.recall,      'Recall@50')}`);
console.log(`\nBaseline (best published, fusion+reranker): ~0.40 α-nDCG@10, ~0.72 Coverage@20`);
console.log(`${'─'.repeat(60)}`);

const outPath = path.join(RESULTS_DIR, `scores-${topic}.json`);
writeFileSync(outPath, JSON.stringify({ topic, maxDocs, scores, runfile: runfilePath }, null, 2));
console.log(`Full scores saved to ${outPath}`);
