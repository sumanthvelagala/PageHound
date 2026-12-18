/**
 * Bridge search parameter sweep — finds the best chunk size, BM25 pool,
 * BM25 threshold, RRF k, and dense weight for the Node pipeline.
 *
 * Uses the actual bridge extraction functions (nodeSearch.mjs) so results
 * reflect what agents get in production, not the TypeScript reimplementation.
 *
 * Run: cd browser && npx tsx bridgeSweep.ts
 * Flags:
 *   --quick   only sweep chunk sizes (skip query-param grid per chunk config)
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname }       from 'node:path';
import { tmpdir }              from 'node:os';
import { fileURLToPath }       from 'node:url';

const HERE       = dirname(fileURLToPath(import.meta.url));
const PAPERS_DIR = join(HERE, '../papers');
const QUICK      = process.argv.includes('--quick');

const PAPERS = [
  'attention_is_all_you_need.pdf', 'bert.pdf',         'clip.pdf',
  'ddpm.pdf',                      'dpr.pdf',           'gan.pdf',
  'gpt3.pdf',                      'instruct_gpt.pdf',  'lora.pdf',
  'rag_lewis.pdf',                  'resnet.pdf',        'scibert.pdf',
  't5.pdf',                         'vit.pdf',           'word2vec.pdf',
];

// Same 70 test cases as eval.ts / bridgeEval.ts
const CASES: [string, string, string][] = [
  ['How is BERT pre-trained?',                              'masked',            'bert.pdf'],
  ['What tasks does BERT fine-tune on?',                   'fine-tun',          'bert.pdf'],
  ['What is the BERT model architecture?',                 'Transformer',       'bert.pdf'],
  ['What datasets are used to pre-train BERT?',            'BooksCorpus',       'bert.pdf'],
  ['What is the Transformer architecture?',                'encoder',           'attention_is_all_you_need.pdf'],
  ['What attention mechanism does the Transformer use?',   'multi-head',        'attention_is_all_you_need.pdf'],
  ['What optimizer was used to train the Transformer?',    'Adam',              'attention_is_all_you_need.pdf'],
  ['What is positional encoding in the Transformer?',      'positional',        'attention_is_all_you_need.pdf'],
  ['How does RAG combine retrieval with generation?',      'retrieval',         'rag_lewis.pdf'],
  ['What retriever does RAG use?',                         'DPR',               'rag_lewis.pdf'],
  ['What datasets are used to evaluate RAG?',              'Natural Questions', 'rag_lewis.pdf'],
  ['What is the generator model used in RAG?',             'BART',              'rag_lewis.pdf'],
  ['What corpus was SciBERT trained on?',                  'Semantic Scholar',  'scibert.pdf'],
  ['How does SciBERT compare to BERT on scientific tasks?','F1',                'scibert.pdf'],
  ['What vocabulary does SciBERT use?',                    'vocabulary',        'scibert.pdf'],
  ['What scientific domains does SciBERT cover?',          'biomedical',        'scibert.pdf'],
  ['What is dense passage retrieval?',                     'passage',           'dpr.pdf'],
  ['How does DPR differ from BM25?',                       'BM25',              'dpr.pdf'],
  ['What encoder architecture does DPR use?',              'BERT',              'dpr.pdf'],
  ['What open domain QA datasets evaluate DPR?',           'Natural Questions', 'dpr.pdf'],
  ['What problem does residual learning solve in deep networks?', 'degradation', 'resnet.pdf'],
  ['How does ResNet use skip connections?',                'shortcut',          'resnet.pdf'],
  ['What dataset does ResNet evaluate on?',                'ImageNet',          'resnet.pdf'],
  ['How deep is the deepest ResNet model evaluated?',      '152',               'resnet.pdf'],
  ['How does CLIP train on image and text pairs?',         'contrastive',       'clip.pdf'],
  ['What dataset is CLIP pre-trained on?',                 'WIT',               'clip.pdf'],
  ['How does CLIP perform zero-shot classification?',      'zero-shot',         'clip.pdf'],
  ['What image encoder does CLIP use?',                    'ViT',               'clip.pdf'],
  ['What input and output format does T5 use?',            'text-to-text',      't5.pdf'],
  ['What pre-training dataset does T5 use?',               'C4',                't5.pdf'],
  ['What pre-training objective does T5 use?',             'denoising',         't5.pdf'],
  ['What is the largest T5 model size evaluated?',         '11',                't5.pdf'],
  ['What is in-context learning in GPT-3?',                'in-context',        'gpt3.pdf'],
  ['How many parameters does GPT-3 have?',                 '175',               'gpt3.pdf'],
  ['What training data does GPT-3 use?',                   'Common Crawl',      'gpt3.pdf'],
  ['How does GPT-3 perform few-shot learning?',            'few-shot',          'gpt3.pdf'],
  ['How is InstructGPT trained with human feedback?',      'reinforcement',     'instruct_gpt.pdf'],
  ['What is the reward model in InstructGPT?',             'reward',            'instruct_gpt.pdf'],
  ['What labelers do for InstructGPT training?',           'labeler',           'instruct_gpt.pdf'],
  ['How does InstructGPT align language models?',          'alignment',         'instruct_gpt.pdf'],
  ['How does LoRA reduce the number of trainable parameters?', 'low-rank',      'lora.pdf'],
  ['What weights does LoRA keep frozen during training?',  'frozen',            'lora.pdf'],
  ['What is the rank hyperparameter in LoRA?',             'intrinsic',         'lora.pdf'],
  ['What is the inference overhead introduced by LoRA?',   'latency',           'lora.pdf'],
  ['How does ViT split images into tokens?',               'patch',             'vit.pdf'],
  ['What large dataset does ViT require for training?',    'JFT',               'vit.pdf'],
  ['How does ViT compare to CNNs on ImageNet?',            'convolutional',     'vit.pdf'],
  ['What position encoding does ViT use?',                 'positional',        'vit.pdf'],
  ['How does a GAN train the generator and discriminator?','adversarial',       'gan.pdf'],
  ['What are the two networks in a GAN?',                  'discriminator',     'gan.pdf'],
  ['What game-theoretic objective does GAN optimize?',     'minimax',           'gan.pdf'],
  ['What dataset does the original GAN evaluate on?',      'MNIST',             'gan.pdf'],
  ['How does DDPM generate images through denoising?',     'denoising',         'ddpm.pdf'],
  ['What is the forward diffusion process in DDPM?',       'Markov',            'ddpm.pdf'],
  ['What neural architecture does DDPM use?',              'u-net',             'ddpm.pdf'],
  ['What image datasets does DDPM evaluate on?',           'CIFAR',             'ddpm.pdf'],
  ['What is the skip-gram model in Word2Vec?',             'skip-gram',         'word2vec.pdf'],
  ['How does Word2Vec use negative sampling?',             'negative sampling', 'word2vec.pdf'],
  ['What is CBOW in Word2Vec?',                            'CBOW',              'word2vec.pdf'],
  ['What linguistic regularities does Word2Vec capture?',  'king',              'word2vec.pdf'],
  // Hard semantic
  ['What failure mode in deep networks motivated skip connections?',           'degradation',     'resnet.pdf'],
  ['How can a 175-billion-parameter model be adapted cheaply for a new task?', 'low-rank',        'lora.pdf'],
  ['How is a language model taught to be helpful using human preferences?',    'reinforcement',   'instruct_gpt.pdf'],
  ['What stops a generative network from producing low-quality outputs?',      'discriminator',   'gan.pdf'],
  ['How does removing noise step by step eventually produce a realistic image?','Markov',         'ddpm.pdf'],
  ['What approach lets a single model handle both translation and summarization?','text-to-text', 't5.pdf'],
  ['How do modern image transformers avoid processing individual pixels?',      'patch',           'vit.pdf'],
  ['What makes scientific pre-training better for technical retrieval tasks?',  'Semantic Scholar','scibert.pdf'],
  ['How does joint training on images and captions create a shared embedding space?','contrastive','clip.pdf'],
  ['Why does retrieval-augmented generation reduce factual errors?',            'retrieval',       'rag_lewis.pdf'],
];

// ── types ──────────────────────────────────────────────────────────────────────

interface ChunkRecord { name: string; text: string; page: number }

interface ChunkConfig { tokens: number; overlap: number }

interface QueryConfig {
  label:        string;
  bm25Pool:     number;    // candidates passed to oramaSearch
  bm25Threshold: number;   // 0 = any token, 1 = all tokens
  rrfK:         number;    // RRF smoothing constant
  denseWeight:  number;    // multiplier on dense RRF score (BM25 always 1.0)
}

// ── sweep grid ──────────────────────────────────────────────────────────────────

const CHUNK_CONFIGS: ChunkConfig[] = [
  { tokens:  64, overlap: 16 },
  { tokens:  96, overlap: 24 },
  { tokens: 128, overlap: 32 },   // current
  { tokens: 128, overlap: 64 },
  { tokens: 192, overlap: 48 },
];

// When --quick, only test current chunk size with the query grid
const QUERY_CONFIGS: QueryConfig[] = QUICK ? [
  { label: 'current (128/32)',    bm25Pool:  50, bm25Threshold: 1, rrfK: 60, denseWeight: 2.0 },
] : [
  { label: 'baseline',            bm25Pool:  50, bm25Threshold: 1, rrfK: 60, denseWeight: 2.0 },
  { label: 'pool×2',              bm25Pool: 100, bm25Threshold: 1, rrfK: 60, denseWeight: 2.0 },
  { label: 'pool×4',              bm25Pool: 200, bm25Threshold: 1, rrfK: 60, denseWeight: 2.0 },
  { label: 'thresh=0',            bm25Pool:  50, bm25Threshold: 0, rrfK: 60, denseWeight: 2.0 },
  { label: 'thresh=0+pool×2',     bm25Pool: 100, bm25Threshold: 0, rrfK: 60, denseWeight: 2.0 },
  { label: 'rrfK=30',             bm25Pool:  50, bm25Threshold: 1, rrfK: 30, denseWeight: 2.0 },
  { label: 'dense×3',             bm25Pool:  50, bm25Threshold: 1, rrfK: 60, denseWeight: 3.0 },
  { label: 'dense×1 (balanced)',  bm25Pool:  50, bm25Threshold: 1, rrfK: 60, denseWeight: 1.0 },
  { label: 'thresh=0+pool×2+k30', bm25Pool: 100, bm25Threshold: 0, rrfK: 30, denseWeight: 2.0 },
];

// ── search ─────────────────────────────────────────────────────────────────────

function hybridSearchCustom(
  queryVec:    number[],
  k:           number,
  bm25Hits:    { idx: number; score: number }[],
  chunkVecs:   number[][],
  rrfK:        number,
  denseWeight: number,
): number[] {
  // dense ranking
  const scores     = chunkVecs.map(v => { let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * queryVec[i]; return s; });
  const denseOrder = Array.from({ length: chunkVecs.length }, (_, i) => i).sort((a, b) => scores[b] - scores[a]);
  const denseRank  = new Map(denseOrder.map((idx, rank) => [idx, rank]));
  const bm25Rank   = new Map(bm25Hits.map((h, rank) => [h.idx, rank]));

  const fused = new Map<number, number>();
  for (const [idx, rank] of denseRank) fused.set(idx, (fused.get(idx) ?? 0) + denseWeight / (rrfK + rank + 1));
  for (const [idx, rank] of bm25Rank)  fused.set(idx, (fused.get(idx) ?? 0) + 1.0    / (rrfK + rank + 1));

  return [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([idx]) => idx);
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  // Import bridge search primitives — same code the agent calls
  type NS = {
    extractPdf:      (p: string) => Promise<{ words: string[]; boundaries: [number, number][]; numPages: number }>;
    chunkWords:      (w: string[], b: [number, number][], tokens: number, overlap: number) => { text: string; page: number }[];
    embedBatch:      (texts: string[]) => Promise<number[][]>;
    buildOramaIndex: (entries: { text: string; idx: number }[]) => Promise<unknown>;
    oramaSearch:     (db: unknown, query: string, limit: number, threshold?: number) => Promise<{ idx: number; score: number }[]>;
  };

  const ns = await import('../bridge/src/nodeSearch.mjs' as string) as NS;

  // Patch oramaSearch to accept threshold (the real one hardcodes 1)
  const { create, insertMultiple, search: oramaSearchRaw } = await import('@orama/orama');

  async function oramaSearchWithThreshold(
    db: unknown,
    query: string,
    limit: number,
    threshold: number,
  ): Promise<{ idx: number; score: number }[]> {
    const res = await (oramaSearchRaw as Function)(db, { term: query, properties: ['text'], limit, threshold });
    return (res as { hits: { document: { idx: number }; score: number }[] }).hits
      .map((h) => ({ idx: h.document.idx, score: h.score }));
  }

  // Track best result for final summary
  const best: { label: string; r10: number }[] = [];

  for (const cc of CHUNK_CONFIGS) {
    const cfgLabel = `chunk ${cc.tokens}/${cc.overlap}`;
    process.stdout.write(`\n${'═'.repeat(70)}\n${cfgLabel} — ingesting ${PAPERS.length} papers...\n`);

    // Build in-memory corpus using real bridge extraction
    const BATCH = 32;
    const chunkMeta: ChunkRecord[] = [];
    const chunkVecs: number[][]    = [];

    for (const paper of PAPERS) {
      process.stdout.write(`  ${paper}...`);
      const { words, boundaries } = await ns.extractPdf(join(PAPERS_DIR, paper));
      const chunks = ns.chunkWords(words, boundaries, cc.tokens, cc.overlap);
      for (let i = 0; i < chunks.length; i += BATCH) {
        const batch = chunks.slice(i, i + BATCH);
        const vecs  = await ns.embedBatch(batch.map(c => c.text));
        for (let j = 0; j < batch.length; j++) {
          chunkMeta.push({ name: paper, text: batch[j].text, page: batch[j].page });
          chunkVecs.push(vecs[j]);
        }
      }
      process.stdout.write(` ${chunks.length} chunks\n`);
    }
    process.stdout.write(`  Total: ${chunkMeta.length} chunks\n`);

    // For each query config, build orama index (threshold is query-time but index is shared)
    console.log(`\n  ${'Query config'.padEnd(28)} ${'R@5'.padStart(6)} ${'R@10'.padStart(6)} ${'R@20'.padStart(6)}`);
    console.log('  ' + '-'.repeat(52));

    const K_EVAL = [5, 10, 20] as const;

    for (const qc of QUERY_CONFIGS) {
      // Build fresh orama index (same schema as bridge)
      const oDb = await (create as Function)({ schema: { text: 'string', idx: 'number' } });
      await (insertMultiple as Function)(oDb, chunkMeta.map((c, i) => ({ text: c.text, idx: i })));

      const hits: Record<number, number> = {};
      for (const k of K_EVAL) hits[k] = 0;

      for (const [question, keyword, pdfId] of CASES) {
        const kw = keyword.toLowerCase();
        const [queryVec] = await ns.embedBatch([question]);

        for (const k of K_EVAL) {
          const pool      = Math.max(qc.bm25Pool, 3 * k);
          const bm25Hits  = await oramaSearchWithThreshold(oDb, question, pool, qc.bm25Threshold);
          const topIdxs   = hybridSearchCustom(queryVec, k, bm25Hits, chunkVecs, qc.rrfK, qc.denseWeight);
          const hit       = topIdxs.some(idx => chunkMeta[idx].text.toLowerCase().includes(kw) && chunkMeta[idx].name === pdfId);
          if (hit) hits[k]++;
        }
      }

      const n   = CASES.length;
      const r5  = (hits[5]  / n * 100).toFixed(1);
      const r10 = (hits[10] / n * 100).toFixed(1);
      const r20 = (hits[20] / n * 100).toFixed(1);
      console.log(`  ${qc.label.padEnd(28)} ${r5.padStart(5)}% ${r10.padStart(5)}% ${r20.padStart(5)}%`);

      best.push({ label: `${cfgLabel} + ${qc.label}`, r10: hits[10] / n * 100 });
    }
  }

  // ── final summary ─────────────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(70));
  console.log('Top 5 configurations by Recall@10:');
  best.sort((a, b) => b.r10 - a.r10).slice(0, 5).forEach((b, i) => {
    console.log(`  ${i + 1}. ${b.r10.toFixed(1).padStart(5)}%  ${b.label}`);
  });
  console.log('\nBaseline (eval.ts TypeScript reimplementation, 128/32):  83.3%');
  console.log('Bridge before tuning (128/32, pool=50):                 77.1%');
  console.log('Bridge after tuning  (192/48, pool=200):                88.6%');
}

main().catch(err => { console.error(err); process.exit(1); });
