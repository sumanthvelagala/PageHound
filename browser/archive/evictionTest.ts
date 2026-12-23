/**
 * Eviction test — verifies auto-eviction when the chunk cap is exceeded.
 *
 * Uses PAGEHOUND_MAX_CHUNKS=500 so we can hit the limit with real PDFs
 * without needing 50,000 actual chunks.
 *
 * Run: cd browser && npx tsx evictionTest.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname }       from 'node:path';
import { tmpdir }              from 'node:os';
import { fileURLToPath }       from 'node:url';

// Cap of 150: gan(37)+word2vec(44)+jwt(62)=143 fits; attention(46) pushes to 189 → eviction
// WHO dengue (278 chunks) alone exceeds 150 → Phase 6 single-PDF error
process.env.PAGEHOUND_MAX_CHUNKS = '150';

const HERE      = dirname(fileURLToPath(import.meta.url));
const PAPERS    = join(HERE, '../papers');
const DOMAINS   = join(HERE, '../papers/domains');

// Small PDFs first (will be eviction candidates), then a larger one to trigger eviction
const INGEST_ORDER = [
  { path: join(PAPERS,  'gan.pdf'),            label: 'GAN (small, oldest)' },
  { path: join(PAPERS,  'word2vec.pdf'),       label: 'Word2Vec (small, 2nd)' },
  { path: join(DOMAINS, 'rfc7519_jwt.pdf'),    label: 'JWT RFC (medium, 3rd)' },
  { path: join(PAPERS,  'attention_is_all_you_need.pdf'), label: 'Attention (larger, should trigger eviction)' },
];

type IngestResult = {
  name: string; numPages: number; passages: number; totalChunks: number;
  evicted?: { name: string; chunksFreed: number }[];
  warning?: string;
};
type ListResult = {
  totalChunks: number; chunkLimit: number;
  documents: { file: string; pages: number; passages: number }[];
};
type SearchResult = { rank: number; file: string; page: number; text: string }[];

let pass = 0;
let fail = 0;

function check(label: string, ok: boolean, detail = '') {
  if (ok) { console.log(`  ✅ ${label}`); pass++; }
  else     { console.error(`  ❌ ${label}${detail ? ' — ' + detail : ''}`); fail++; }
}

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'eviction-test-'));

  try {
    const { createHandlers } = await import('../bridge/src/nodeHandlers.mjs' as string) as
      { createHandlers: (dir: string, log?: (s: string) => void) => Promise<(tool: string, args: Record<string, unknown>, agent: string) => Promise<unknown>> };

    const dispatch = await createHandlers(tmpDir, () => {});
    console.log(`\nMAX_CHUNKS = ${process.env.PAGEHOUND_MAX_CHUNKS}\n`);

    // ── Phase 1: ingest small PDFs, no eviction expected ────────────────────
    console.log('── Phase 1: ingest small PDFs (should all fit under 500 chunk cap)\n');

    let totalAfterPhase1 = 0;
    for (const { path, label } of INGEST_ORDER.slice(0, 3)) {
      const r = await dispatch('ingest_document', { path }, 'test') as IngestResult;
      console.log(`  ${label}: ${r.passages} chunks (total: ${r.totalChunks})`);
      check(`No eviction on ingest of ${r.name}`, !r.evicted, JSON.stringify(r.evicted));
      totalAfterPhase1 = r.totalChunks;
    }

    console.log();

    // ── Phase 2: list_documents shows totalChunks + chunkLimit ──────────────
    console.log('── Phase 2: list_documents shows capacity info\n');
    const list1 = await dispatch('list_documents', {}, 'test') as ListResult;
    check('totalChunks present in list_documents', typeof list1.totalChunks === 'number', String(list1.totalChunks));
    check('chunkLimit present in list_documents',  list1.chunkLimit === 150, String(list1.chunkLimit));
    check('3 documents listed', list1.documents.length === 3, String(list1.documents.length));
    console.log(`  Capacity: ${list1.totalChunks}/${list1.chunkLimit} chunks\n`);

    // ── Phase 3: ingest a larger PDF that pushes over 500 → eviction ────────
    console.log('── Phase 3: ingest larger PDF — expect eviction of oldest doc(s)\n');
    const big = INGEST_ORDER[3];
    const r2 = await dispatch('ingest_document', { path: big.path }, 'test') as IngestResult;
    console.log(`  ${big.label}: ${r2.passages} chunks (total: ${r2.totalChunks})`);

    if (r2.evicted) {
      console.log(`  Evicted: ${r2.evicted.map(e => e.name).join(', ')}`);
      console.log(`  Warning: ${r2.warning?.slice(0, 120)}...`);
    }

    check('Eviction triggered',          !!r2.evicted && r2.evicted.length > 0);
    check('Warning message present',     typeof r2.warning === 'string' && r2.warning.length > 0);
    check('Total stays under cap',       r2.totalChunks <= 500, String(r2.totalChunks));
    // gan(37)+word2vec(44)=81 freed to make room for attention(46), need=39
    check('Oldest doc evicted first',    r2.evicted?.[0]?.name === 'gan.pdf',
          `evicted[0]: ${r2.evicted?.[0]?.name}`);
    check('Second oldest also evicted (37 < need of 39)', r2.evicted?.[1]?.name === 'word2vec.pdf',
          `evicted[1]: ${r2.evicted?.[1]?.name}`);
    console.log();

    // ── Phase 4: list_documents reflects eviction ────────────────────────────
    console.log('── Phase 4: list_documents reflects eviction\n');
    const list2 = await dispatch('list_documents', {}, 'test') as ListResult;
    const names  = list2.documents.map(d => d.file);
    check('Evicted doc removed from list',     !names.includes('gan.pdf'), names.join(', '));
    check('New doc present in list',           names.includes('attention_is_all_you_need.pdf'), names.join(', '));
    check('Total chunks consistent with list', list2.totalChunks === r2.totalChunks, String(list2.totalChunks));
    console.log(`  Docs now indexed: ${names.join(', ')}\n`);

    // ── Phase 5: search still works post-eviction ───────────────────────────
    console.log('── Phase 5: search works after eviction\n');
    const hits = await dispatch('search_documents',
      { query: 'What attention mechanism does the Transformer use?', k: 5 }, 'test') as SearchResult;
    const hasAttention = hits.some(h => h.file === 'attention_is_all_you_need.pdf' &&
                                        h.text.toLowerCase().includes('multi-head'));
    check('Search returns results from newly ingested doc', hasAttention,
          `top result: ${hits[0]?.file} — ${hits[0]?.text.slice(0, 60)}`);

    const hasGan      = hits.some(h => h.file === 'gan.pdf');
    const hasWord2vec = hits.some(h => h.file === 'word2vec.pdf');
    check('Evicted docs no longer appear in results', !hasGan && !hasWord2vec,
          `gan: ${hasGan}, word2vec: ${hasWord2vec}`);
    console.log();

    // ── Phase 6: single PDF too large to fit alone ──────────────────────────
    console.log('── Phase 6: single PDF that exceeds cap alone → clean error\n');
    // who_dengue_guidelines.pdf → 278 chunks > 150 cap
    let threw = false;
    let errMsg = '';
    try {
      await dispatch('ingest_document', { path: join(DOMAINS, 'who_dengue_guidelines.pdf') }, 'test');
    } catch (err: any) {
      threw = true;
      errMsg = err.message;
    }
    check('Throws when single PDF exceeds cap', threw);
    check('Error message mentions chunk count',  errMsg.includes('chunks'), errMsg);
    console.log(`  Error: ${errMsg}\n`);

    // ── Summary ─────────────────────────────────────────────────────────────
    console.log('='.repeat(60));
    console.log(`Result: ${pass} passed, ${fail} failed`);
    console.log('='.repeat(60));
    if (fail > 0) process.exit(1);

  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
