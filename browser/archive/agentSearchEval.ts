/**
 * Agent search quality eval — Codex + real bridge on hard factual questions.
 *
 * Tests the full chain:
 *   tool descriptions → Codex decides what to search → query formulation
 *   → bridge search → Codex synthesises answer → answer is correct
 *
 * Unlike tooleval.ts (which checks WHICH tool was called), this checks whether
 * the agent ACTUALLY GOT THE RIGHT ANSWER. It requires Codex to:
 *   1. Recognise the question needs document search
 *   2. Formulate a good query (question phrasing ≠ keyword in document)
 *   3. Follow up with read_page when the snippet is incomplete
 *   4. Extract the precise fact from retrieved text
 *
 * Questions are chosen so that:
 *   - The expected answer keyword rarely appears in the question itself
 *   - LLM training data alone is unreliable (specific numbers, non-obvious choices)
 *   - Multiple search reformulations may be needed
 *
 * Run: cd browser && npx tsx agentSearchEval.ts
 * Flags:
 *   --only=bert_layers,gpt3_params   run a subset by name
 *   --verbose                         print Codex response for each question
 *   --timeout=120                     seconds per question (default 180)
 */
import { spawn }                                                from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readFileSync,
         writeFileSync, mkdirSync }                            from 'node:fs';
import { join, dirname }                                       from 'node:path';
import { tmpdir }                                              from 'node:os';
import { fileURLToPath }                                       from 'node:url';

const HERE       = dirname(fileURLToPath(import.meta.url));
const ROOT       = join(HERE, '..');
const PAPERS_DIR = join(ROOT, 'papers');
const BRIDGE_CLI = join(ROOT, 'bridge/src/cli.mjs');

const onlyFlag  = process.argv.find(a => a.startsWith('--only='))?.split('=')[1];
const ONLY      = onlyFlag ? new Set(onlyFlag.split(',').map(s => s.trim())) : null;
const VERBOSE   = process.argv.includes('--verbose');
const timeoutArg = process.argv.find(a => a.startsWith('--timeout='))?.split('=')[1];
const TIMEOUT_S = timeoutArg ? parseInt(timeoutArg) : 180;

// ── Questions ─────────────────────────────────────────────────────────────────
//
// Each question has:
//   name       — slug for --only filtering
//   pdf        — the paper to search (must be ingested first)
//   prompt     — what we ask Codex; phrased naturally, not matching keywords
//   checks     — keywords that must appear in Codex's answer (case-insensitive)
//               ALL checks must pass for the question to pass
//   hint       — what makes this hard (shown in output on fail)

interface Question {
  name:   string;
  pdf:    string;
  prompt: string;
  checks: string[];
  hint:   string;
}

const QUESTIONS: Question[] = [
  {
    name: 'transformer_layers',
    pdf:  'attention_is_all_you_need.pdf',
    prompt:
      'Using the loaded PDFs, find the exact number of encoder and decoder layers ' +
      'in the base Transformer model from "Attention Is All You Need".',
    checks: ['6'],
    hint: 'base model has N=6 layers — number must appear in answer',
  },
  {
    name: 'transformer_heads',
    pdf:  'attention_is_all_you_need.pdf',
    prompt:
      'Search the PDFs for how many parallel attention heads the base Transformer uses ' +
      'in its multi-head attention. What is the exact number?',
    checks: ['8'],
    hint: 'h=8 heads in base model',
  },
  {
    name: 'bert_pretrain_tasks',
    pdf:  'bert.pdf',
    prompt:
      'Find in the loaded papers what the two pre-training objectives used in BERT are. ' +
      'Name both tasks specifically.',
    checks: ['masked', 'next sentence'],
    hint: 'MLM + NSP — both must be mentioned',
  },
  {
    name: 'gpt3_params',
    pdf:  'gpt3.pdf',
    prompt:
      'Look up in the PDFs the exact parameter count of the largest GPT-3 model. ' +
      'Give the number.',
    checks: ['175'],
    hint: '175 billion parameters',
  },
  {
    name: 'resnet_depth',
    pdf:  'resnet.pdf',
    prompt:
      'Search the PDFs to find the deepest ResNet variant evaluated in the original paper. ' +
      'How many layers does it have?',
    checks: ['152'],
    hint: 'ResNet-152 is the deepest evaluated',
  },
  {
    name: 'lora_rank',
    pdf:  'lora.pdf',
    prompt:
      'Find in the loaded PDFs what values of rank r were used in the LoRA experiments ' +
      'on GPT-3. List the values.',
    checks: ['1', '2', '4'],
    hint: 'r ∈ {1, 2, 4, 8} tested; at minimum 1, 2, 4 should appear',
  },
  {
    name: 'ddpm_architecture',
    pdf:  'ddpm.pdf',
    prompt:
      'Search the PDFs for what neural network architecture DDPM uses as its denoising ' +
      'function. Name the architecture.',
    checks: ['u-net'],
    hint: 'U-Net backbone for the denoising network',
  },
  {
    name: 'clip_training_size',
    pdf:  'clip.pdf',
    prompt:
      'Look in the PDFs for how many image-text pairs CLIP was pre-trained on. ' +
      'Give the exact number or description.',
    checks: ['400'],
    hint: '400 million image-text pairs from WIT',
  },
  {
    name: 'gan_loss',
    pdf:  'gan.pdf',
    prompt:
      'Find in the loaded papers what the original GAN training objective is called ' +
      'and how the generator and discriminator objectives relate.',
    checks: ['minimax', 'log'],
    hint: 'minimax game; log D(x) + log(1-D(G(z)))',
  },
  {
    name: 'scibert_vocab',
    pdf:  'scibert.pdf',
    prompt:
      'Search the PDFs for what vocabulary SciBERT uses and how it differs from ' +
      'the original BERT vocabulary.',
    checks: ['wordpiece', 'scientific'],
    hint: 'custom scientific WordPiece vocab trained on Semantic Scholar corpus',
  },
  {
    name: 'instructgpt_labelers',
    pdf:  'instruct_gpt.pdf',
    prompt:
      'Find in the loaded papers how many labelers were used to create the training ' +
      'data for InstructGPT.',
    checks: ['40'],
    hint: '40 contractors for labeling',
  },
  {
    name: 'vit_patch_size',
    pdf:  'vit.pdf',
    prompt:
      'Search the PDFs for the patch sizes used in ViT experiments. ' +
      'What are the specific patch dimensions tested?',
    checks: ['16', '32'],
    hint: 'ViT-B/16 and ViT-B/32 — 16×16 and 32×32 patches',
  },
  {
    name: 't5_model_size',
    pdf:  't5.pdf',
    prompt:
      'Look in the PDFs for the parameter count of the largest T5 model. ' +
      'Give the number.',
    checks: ['11'],
    hint: 'T5-11B — 11 billion parameters',
  },
  {
    name: 'word2vec_training_corpus',
    pdf:  'word2vec.pdf',
    prompt:
      'Find in the loaded papers what text corpus was used to train the Word2Vec ' +
      'skip-gram model in the original paper.',
    checks: ['google news', 'news'],
    hint: 'Google News corpus (~100B words)',
  },
  {
    name: 'dpr_retrieval_accuracy',
    pdf:  'dpr.pdf',
    prompt:
      'Search the PDFs for how much DPR outperforms BM25 on the Natural Questions ' +
      'top-20 retrieval accuracy. Give the numbers.',
    checks: ['78', 'bm25'],
    hint: 'DPR top-20 78.4%/79.4% vs BM25 59.1% on NQ',
  },
];

// ── Codex runner ──────────────────────────────────────────────────────────────

function runCodex(
  prompt: string,
  dataDir: string,
): Promise<{ output: string; timedOut: boolean }> {
  const outFile = join(tmpdir(), `ase-out-${Date.now()}.txt`);
  const args = [
    'exec',
    '--approve-for-me',
    '--skip-git-repo-check',
    '-C', ROOT,
    '-o', outFile,
    '--json',
    '-c', `mcp_servers.pagehound.command="node"`,
    '-c', `mcp_servers.pagehound.args=["${BRIDGE_CLI}"]`,
    prompt,
  ];

  return new Promise(resolve => {
    let timedOut = false;

    const proc = spawn('codex', args, {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PDF_SEARCH_DATA_DIR: dataDir },
    });

    proc.stdout.on('data', () => {});
    proc.stderr.on('data', () => {});

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill('SIGTERM');
    }, TIMEOUT_S * 1000);

    proc.on('close', () => {
      clearTimeout(timer);
      const output = existsSync(outFile) ? readFileSync(outFile, 'utf8').trim() : '';
      try { rmSync(outFile); } catch { /* ok */ }
      resolve({ output, timedOut });
    });
    proc.on('error', () => resolve({ output: '', timedOut: false }));
  });
}

// ── scoring ───────────────────────────────────────────────────────────────────

function scoreAnswer(output: string, checks: string[]): { pass: boolean; found: string[]; missing: string[] } {
  const lower = output.toLowerCase();
  const found: string[] = [];
  const missing: string[] = [];
  for (const kw of checks) {
    if (lower.includes(kw.toLowerCase())) found.push(kw);
    else missing.push(kw);
  }
  return { pass: missing.length === 0, found, missing };
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const toRun = QUESTIONS.filter(q => !ONLY || ONLY.has(q.name));

  // Pre-ingest all needed PDFs into one shared data dir
  const neededPdfs = [...new Set(toRun.map(q => q.pdf))];
  const dataDir    = mkdtempSync(join(tmpdir(), 'ase-data-'));

  // Set up a minimal AGENTS.md so Codex knows to use search tools
  const workspace = join(tmpdir(), 'ase-workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'AGENTS.md'),
    '# Document search session\n\n' +
    'You have PageHound document tools available:\n' +
    '- search_documents(query, k?) — semantic + keyword search over indexed PDFs\n' +
    '- read_page(file, page) — full text of a specific page (use after search when snippet is incomplete)\n' +
    '- list_documents() — list indexed PDFs\n\n' +
    'Always use search_documents to find information. ' +
    'If a snippet says "see page N" or the answer seems incomplete, call read_page. ' +
    'Give specific numbers and facts from the documents.\n',
  );

  console.log(`\nAgent search quality eval  |  questions: ${toRun.length}  |  model: codex`);
  console.log(`Data dir : ${dataDir}`);
  console.log(`Ingesting ${neededPdfs.length} PDF(s) first via bridge handlers...\n`);

  // Use createHandlers to ingest (faster than spawning Codex for ingestion)
  const { createHandlers } = await import('../bridge/src/nodeHandlers.mjs' as string) as
    { createHandlers: (dir: string, log?: (s: string) => void) => Promise<(tool: string, args: Record<string, unknown>, agent: string) => Promise<unknown>> };

  const dispatch = await createHandlers(dataDir, s => process.stdout.write('  ' + s + '\n'));
  for (const pdf of neededPdfs) {
    process.stdout.write(`  ${pdf}...`);
    const r = await dispatch('ingest_document', { path: join(PAPERS_DIR, pdf) }, 'eval') as
      { numPages: number; passages: number };
    console.log(` ${r.numPages} pages, ${r.passages} passages`);
  }
  console.log();

  // Run Codex on each question
  let totalPass = 0;
  let totalFail = 0;
  let totalTimeout = 0;

  const failures: { name: string; hint: string; missing: string[]; output: string }[] = [];

  for (const q of toRun) {
    process.stdout.write(`${q.name.padEnd(28)} running codex...`);
    const { output, timedOut } = await runCodex(q.prompt, dataDir);

    if (timedOut) {
      console.log(' TIMEOUT');
      totalTimeout++;
      failures.push({ name: q.name, hint: q.hint, missing: q.checks, output: '(timed out)' });
      continue;
    }

    const { pass, found, missing } = scoreAnswer(output, q.checks);
    const marker = pass ? 'PASS' : 'FAIL';
    console.log(` ${marker}  found=[${found.join(',')}]  missing=[${missing.join(',')}]`);

    if (pass) {
      totalPass++;
    } else {
      totalFail++;
      failures.push({ name: q.name, hint: q.hint, missing, output });
    }

    if (VERBOSE || !pass) {
      const lines = output.slice(0, 500).split('\n').map(l => '    ' + l).join('\n');
      console.log(`  Codex output:\n${lines}`);
    }
  }

  // Cleanup
  try { rmSync(dataDir,    { recursive: true, force: true }); } catch { /* ok */ }
  try { rmSync(workspace,  { recursive: true, force: true }); } catch { /* ok */ }

  const total   = toRun.length;
  const pct     = total > 0 ? ((totalPass / total) * 100).toFixed(1) : '0.0';

  console.log('\n' + '─'.repeat(60));
  console.log(`Overall: ${totalPass}/${total} passed (${pct}%)` +
    (totalTimeout > 0 ? `  |  ${totalTimeout} timed out` : ''));

  if (failures.length > 0) {
    console.log('\nFailed questions:');
    for (const f of failures) {
      console.log(`  ${f.name}`);
      console.log(`    Missing: ${f.missing.join(', ')}`);
      console.log(`    Hint:    ${f.hint}`);
      if (f.output && f.output !== '(timed out)') {
        console.log(`    Answer:  ${f.output.slice(0, 200).replace(/\n/g, ' ')}`);
      }
    }
  }

  console.log('\nWhat this measures:');
  console.log('  - Are tool descriptions clear enough for Codex to know when to search?');
  console.log('  - Does Codex formulate queries that retrieve the right passages?');
  console.log('  - Does it follow up with read_page when snippets are incomplete?');
  console.log('  - Does it extract precise facts (numbers, names) from retrieved text?');

  if (totalFail + totalTimeout > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
