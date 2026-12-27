/**
 * Node.js PDF extraction, chunking, embedding, and hybrid RRF search.
 * Uses the same stack as browser/eval.ts (proven in eval).
 *
 * PDF:       pdfjs-dist legacy (Node build)
 * Embedding: @huggingface/transformers (all-MiniLM-L6-v2 q8)
 * BM25:      @orama/orama
 * Fusion:    RRF 2:1 dense:BM25
 */
import { create, insertMultiple, search } from '@orama/orama';

const CHUNK_TOKENS  = 192;
const CHUNK_OVERLAP = 48;
const RRF_K         = 60;

// ── PDF extraction ─────────────────────────────────────────────────────────────
export async function extractPdf(pdfPath) {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');

  // Use url so pdfjs reads from disk — avoids loading the binary into the Node.js heap.
  const doc = await getDocument({ url: `file://${pdfPath}`, verbosity: 0 }).promise;

  const words      = [];
  const boundaries = [];        // [startWordIdx, pageNum]
  const pageTexts  = new Map(); // pageNum → raw text

  for (let p = 1; p <= doc.numPages; p++) {
    const page    = await doc.getPage(p);
    const content = await page.getTextContent();
    const text    = content.items.map(i => i.str).join(' ').replace(/\x00/g, '');
    pageTexts.set(p, text);
    const ws = text.trim().split(/\s+/).filter(Boolean);
    if (ws.length > 0) {
      boundaries.push([words.length, p]);
      words.push(...ws);
    }
  }

  return { words, boundaries, numPages: doc.numPages, pageTexts };
}

// ── chunker (port of browser/src/chunker.ts) ───────────────────────────────────
export function chunkWords(words, boundaries, tokenLimit = CHUNK_TOKENS, overlap = CHUNK_OVERLAP) {
  if (!words.length) return [];
  const step   = tokenLimit - overlap;
  const starts = boundaries.map(([s]) => s);
  const pages  = boundaries.map(([, p]) => p);
  const chunks = [];

  for (let start = 0; start < words.length; start += step) {
    const slice = words.slice(start, start + tokenLimit);
    if (!slice.length) break;

    let lo = 0, hi = starts.length - 1, pageIdx = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] <= start) { pageIdx = mid; lo = mid + 1; } else hi = mid - 1;
    }
    chunks.push({ text: slice.join(' '), page: pages[pageIdx] ?? 1 });
  }
  return chunks;
}

// ── Orama BM25 ────────────────────────────────────────────────────────────────
export async function buildOramaIndex(entries) {
  const db = await create({ schema: { text: 'string', idx: 'number' } });
  if (entries.length) await insertMultiple(db, entries);
  return db;
}

export async function oramaSearch(db, query, limit) {
  const res = await search(db, { term: query, properties: ['text'], limit, threshold: 1 });
  return res.hits.map(h => ({ idx: h.document.idx, score: h.score }));
}

// ── vector math ───────────────────────────────────────────────────────────────
export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// ── hybrid RRF search ─────────────────────────────────────────────────────────
/** Returns top-k chunk indices fused from dense + BM25 rankings. */
export function hybridSearch(queryVec, k, bm25Hits, chunkVecs) {
  // Dense ranking across all chunks
  const scores     = chunkVecs.map(v => dot(queryVec, v));
  const denseOrder = Array.from({ length: chunkVecs.length }, (_, i) => i)
    .sort((a, b) => scores[b] - scores[a]);
  const denseRank  = new Map(denseOrder.map((idx, rank) => [idx, rank]));

  // BM25 ranking from Orama (only the returned hits)
  const bm25Rank = new Map(bm25Hits.map((h, rank) => [h.idx, rank]));

  // RRF fusion: 2× weight on dense
  const fused = new Map();
  for (const [idx, rank] of denseRank) {
    fused.set(idx, (fused.get(idx) ?? 0) + 2.0 / (RRF_K + rank + 1));
  }
  for (const [idx, rank] of bm25Rank) {
    fused.set(idx, (fused.get(idx) ?? 0) + 1.0 / (RRF_K + rank + 1));
  }

  return [...fused.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, k)
    .map(([idx]) => idx);
}

// ── embedder (lazy, cached) ───────────────────────────────────────────────────
let _embedder = null;
let _embedUnavailable = false; // set true when native ONNX runtime isn't available

export async function getEmbedder(log = () => {}) {
  if (_embedder) return _embedder;
  if (_embedUnavailable) return null;

  log('Loading embedding model (first run — may take a moment)...');
  try {
    const { pipeline, env } = await import('@huggingface/transformers');
    if (env?.backends?.onnx?.wasm) env.backends.onnx.wasm.proxy = false;
    // Cache model in ~/.pagehound/models/ so it persists across daemon restarts
    // and matches what the privacy policy documents.
    if (process.env.PAGEHOUND_DATA_DIR) {
      const { join } = await import('node:path');
      env.cacheDir = join(process.env.PAGEHOUND_DATA_DIR, 'models');
    }
    _embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', {
      dtype: 'q8',
      progress_callback: info => {
        if (info.status === 'downloading') log(`  model: ${info.file} ${info.progress?.toFixed(0) ?? ''}%`);
      },
    });
    log('Embedding model ready.');
    return _embedder;
  } catch (e) {
    // Native modules (onnxruntime-node) unavailable — compiled binary falls back to keyword search
    log(`Embedding unavailable (${e.message.split('\n')[0]}); using keyword search only.`);
    _embedUnavailable = true;
    return null;
  }
}

/** Returns float vectors, or empty arrays if the ONNX runtime is unavailable. */
export async function embedBatch(texts, log) {
  const p = await getEmbedder(log);
  if (!p) return texts.map(() => []);
  const out = await p(texts, { pooling: 'mean', normalize: true });
  const [batchSize, dim] = out.dims;
  const result = [];
  for (let i = 0; i < batchSize; i++) {
    result.push(Array.from(out.data.slice(i * dim, (i + 1) * dim)));
  }
  return result;
}
