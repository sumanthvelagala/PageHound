/**
 * Bridge pipeline eval — same 70 questions as eval.ts, but runs through the actual
 * bridge handlers (createHandlers → ingest_document → search_documents).
 *
 * This tests the production Node.js code path:
 *   pdfjs-dist legacy (Node build)  ·  Transformers.js  ·  Orama BM25  ·  RRF 2:1
 *
 * eval.ts tests the same algorithm reimplemented in TypeScript.
 * This file tests the real code an agent calls. Any divergence is a bug.
 *
 * Run: cd browser && npx tsx bridgeEval.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname }       from 'node:path';
import { tmpdir }              from 'node:os';
import { fileURLToPath }       from 'node:url';

const HERE       = dirname(fileURLToPath(import.meta.url));
const PAPERS_DIR = join(HERE, '../papers');
const EVAL_KS    = [5, 10, 20] as const;

const PAPERS = [
  'attention_is_all_you_need.pdf', 'bert.pdf',         'clip.pdf',
  'ddpm.pdf',                      'dpr.pdf',           'gan.pdf',
  'gpt3.pdf',                      'instruct_gpt.pdf',  'lora.pdf',
  'rag_lewis.pdf',                  'resnet.pdf',        'scibert.pdf',
  't5.pdf',                         'vit.pdf',           'word2vec.pdf',
];

// Same 70 test cases as eval.ts  [question, keyword, pdfId]
const CASES: [string, string, string][] = [
  // BERT
  ['How is BERT pre-trained?',                              'masked',            'bert.pdf'],
  ['What tasks does BERT fine-tune on?',                   'fine-tun',          'bert.pdf'],
  ['What is the BERT model architecture?',                 'Transformer',       'bert.pdf'],
  ['What datasets are used to pre-train BERT?',            'BooksCorpus',       'bert.pdf'],
  // Attention Is All You Need
  ['What is the Transformer architecture?',                'encoder',           'attention_is_all_you_need.pdf'],
  ['What attention mechanism does the Transformer use?',   'multi-head',        'attention_is_all_you_need.pdf'],
  ['What optimizer was used to train the Transformer?',    'Adam',              'attention_is_all_you_need.pdf'],
  ['What is positional encoding in the Transformer?',      'positional',        'attention_is_all_you_need.pdf'],
  // RAG Lewis
  ['How does RAG combine retrieval with generation?',      'retrieval',         'rag_lewis.pdf'],
  ['What retriever does RAG use?',                         'DPR',               'rag_lewis.pdf'],
  ['What datasets are used to evaluate RAG?',              'Natural Questions', 'rag_lewis.pdf'],
  ['What is the generator model used in RAG?',             'BART',              'rag_lewis.pdf'],
  // SciBERT
  ['What corpus was SciBERT trained on?',                  'Semantic Scholar',  'scibert.pdf'],
  ['How does SciBERT compare to BERT on scientific tasks?','F1',                'scibert.pdf'],
  ['What vocabulary does SciBERT use?',                    'vocabulary',        'scibert.pdf'],
  ['What scientific domains does SciBERT cover?',          'biomedical',        'scibert.pdf'],
  // DPR
  ['What is dense passage retrieval?',                     'passage',           'dpr.pdf'],
  ['How does DPR differ from BM25?',                       'BM25',             'dpr.pdf'],
  ['What encoder architecture does DPR use?',              'BERT',              'dpr.pdf'],
  ['What open domain QA datasets evaluate DPR?',           'Natural Questions', 'dpr.pdf'],
  // ResNet
  ['What problem does residual learning solve in deep networks?', 'degradation','resnet.pdf'],
  ['How does ResNet use skip connections?',                'shortcut',          'resnet.pdf'],
  ['What dataset does ResNet evaluate on?',                'ImageNet',          'resnet.pdf'],
  ['How deep is the deepest ResNet model evaluated?',      '152',               'resnet.pdf'],
  // CLIP
  ['How does CLIP train on image and text pairs?',         'contrastive',       'clip.pdf'],
  ['What dataset is CLIP pre-trained on?',                 'WIT',               'clip.pdf'],
  ['How does CLIP perform zero-shot classification?',      'zero-shot',         'clip.pdf'],
  ['What image encoder does CLIP use?',                    'ViT',               'clip.pdf'],
  // T5
  ['What input and output format does T5 use?',            'text-to-text',      't5.pdf'],
  ['What pre-training dataset does T5 use?',               'C4',                't5.pdf'],
  ['What pre-training objective does T5 use?',             'denoising',         't5.pdf'],
  ['What is the largest T5 model size evaluated?',         '11',                't5.pdf'],
  // GPT-3
  ['What is in-context learning in GPT-3?',                'in-context',        'gpt3.pdf'],
  ['How many parameters does GPT-3 have?',                 '175',               'gpt3.pdf'],
  ['What training data does GPT-3 use?',                   'Common Crawl',      'gpt3.pdf'],
  ['How does GPT-3 perform few-shot learning?',            'few-shot',          'gpt3.pdf'],
  // InstructGPT
  ['How is InstructGPT trained with human feedback?',      'reinforcement',     'instruct_gpt.pdf'],
  ['What is the reward model in InstructGPT?',             'reward',            'instruct_gpt.pdf'],
  ['What labelers do for InstructGPT training?',           'labeler',           'instruct_gpt.pdf'],
  ['How does InstructGPT align language models?',          'alignment',         'instruct_gpt.pdf'],
  // LoRA
  ['How does LoRA reduce the number of trainable parameters?', 'low-rank',      'lora.pdf'],
  ['What weights does LoRA keep frozen during training?',  'frozen',            'lora.pdf'],
  ['What is the rank hyperparameter in LoRA?',             'intrinsic',         'lora.pdf'],
  ['What is the inference overhead introduced by LoRA?',   'latency',           'lora.pdf'],
  // ViT
  ['How does ViT split images into tokens?',               'patch',             'vit.pdf'],
  ['What large dataset does ViT require for training?',    'JFT',               'vit.pdf'],
  ['How does ViT compare to CNNs on ImageNet?',            'convolutional',     'vit.pdf'],
  ['What position encoding does ViT use?',                 'positional',        'vit.pdf'],
  // GAN
  ['How does a GAN train the generator and discriminator?','adversarial',       'gan.pdf'],
  ['What are the two networks in a GAN?',                  'discriminator',     'gan.pdf'],
  ['What game-theoretic objective does GAN optimize?',     'minimax',           'gan.pdf'],
  ['What dataset does the original GAN evaluate on?',      'MNIST',             'gan.pdf'],
  // DDPM
  ['How does DDPM generate images through denoising?',     'denoising',         'ddpm.pdf'],
  ['What is the forward diffusion process in DDPM?',       'Markov',            'ddpm.pdf'],
  ['What neural architecture does DDPM use?',              'u-net',             'ddpm.pdf'],
  ['What image datasets does DDPM evaluate on?',           'CIFAR',             'ddpm.pdf'],
  // Word2Vec
  ['What is the skip-gram model in Word2Vec?',             'skip-gram',         'word2vec.pdf'],
  ['How does Word2Vec use negative sampling?',             'negative sampling', 'word2vec.pdf'],
  ['What is CBOW in Word2Vec?',                            'CBOW',              'word2vec.pdf'],
  ['What linguistic regularities does Word2Vec capture?',  'king',              'word2vec.pdf'],
  // Hard semantic queries (vocabulary gap — keyword rarely appears in question)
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

const N_ORIG = 60;

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'bridge-eval-'));

  try {
    // Import bridge handlers — this is the actual production code path
    const { createHandlers } = await import('../bridge/src/nodeHandlers.mjs' as string) as
      { createHandlers: (dir: string, log?: (s: string) => void) => Promise<(tool: string, args: Record<string, unknown>, agent: string) => Promise<unknown>> };

    process.stdout.write('Initialising bridge handlers...');
    const dispatch = await createHandlers(tmpDir);
    console.log(' done');

    // Ingest all papers via the bridge's real ingest_document tool
    console.log('\nIngesting papers:');
    for (const paper of PAPERS) {
      process.stdout.write(`  ${paper}...`);
      const r = await dispatch('ingest_document', { path: join(PAPERS_DIR, paper) }, 'eval') as
        { name: string; numPages: number; passages: number };
      console.log(` ${r.numPages} pages, ${r.passages} passages`);
    }

    // ── eval ──────────────────────────────────────────────────────────────────
    type Hit = { rank: number; file: string; page: number; text: string };

    const hits:     Record<number, { n: number; total: number }> = {};
    const hitsOrig: Record<number, { n: number; total: number }> = {};
    const hitsHard: Record<number, { n: number; total: number }> = {};
    for (const k of EVAL_KS) {
      hits[k]     = { n: 0, total: 0 };
      hitsOrig[k] = { n: 0, total: 0 };
      hitsHard[k] = { n: 0, total: 0 };
    }

    console.log('\n' + '-'.repeat(80));
    console.log(`${'#'.padEnd(4)} ${'@10'.padEnd(6)}  Question`);
    console.log('-'.repeat(80));

    for (let i = 0; i < CASES.length; i++) {
      const [question, keyword, pdfId] = CASES[i];
      const kw = keyword.toLowerCase();
      const isOrig = i < N_ORIG;

      for (const k of EVAL_KS) {
        const results = await dispatch('search_documents', { query: question, k }, 'eval') as Hit[];
        const hit = results.some(r => r.text.toLowerCase().includes(kw) && r.file === pdfId);
        hits[k].n     += hit ? 1 : 0;  hits[k].total++;
        if (isOrig) { hitsOrig[k].n += hit ? 1 : 0; hitsOrig[k].total++; }
        else        { hitsHard[k].n += hit ? 1 : 0; hitsHard[k].total++; }

        if (k === 10) {
          const tag = isOrig ? '' : ' [hard]';
          console.log(`${String(i + 1).padEnd(4)} ${(hit ? 'PASS' : 'FAIL').padEnd(6)}  ${question}${tag}`);
        }
      }
    }

    // ── summary ───────────────────────────────────────────────────────────────
    const printGroup = (label: string, g: typeof hits, total: number) => {
      console.log(`\n── ${label} (n=${total})`);
      for (const k of EVAL_KS) {
        const { n } = g[k];
        const pct = (n / total * 100).toFixed(1);
        console.log(`  Recall@${k}  ${pct.padStart(5)}%  (${n}/${total})`);
      }
    };

    console.log('\n' + '='.repeat(80));
    printGroup('Original 60 questions', hitsOrig, N_ORIG);
    printGroup('Hard 10 questions (semantic vocabulary gap)', hitsHard, CASES.length - N_ORIG);
    printGroup('All 70 questions', hits, CASES.length);
    console.log('\n' + '='.repeat(80));
    console.log('Baseline (eval.ts, TypeScript reimplementation, 128/32): Recall@10 = 83.3% (58/70)');
    console.log('Bridge with 192/48 chunks + pool=200:                   Recall@10 = 88.6% (62/70)');
    console.log('Delta vs baseline shows any divergence between bridge code path and eval.ts.\n');

  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
