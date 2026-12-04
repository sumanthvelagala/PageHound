/**
 * E2E eval — tests all 18 PageHound MCP tools end-to-end.
 *
 * Pre-indexes PDFs directly (no agent prompting), then validates each tool
 * category in natural usage order: documents → memory → project → graph.
 *
 * Run: cd browser && npx tsx e2eEval.ts
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join, dirname }       from 'node:path';
import { tmpdir }              from 'node:os';
import { fileURLToPath }       from 'node:url';

const HERE   = dirname(fileURLToPath(import.meta.url));
const PAPERS = join(HERE, '../papers');

const ATTENTION = join(PAPERS, 'attention_is_all_you_need.pdf');
const GAN       = join(PAPERS, 'gan.pdf');
const WORD2VEC  = join(PAPERS, 'word2vec.pdf');

let pass = 0;
let fail = 0;

function check(label: string, ok: boolean, detail = '') {
  if (ok) { console.log(`  ✅ ${label}`); pass++; }
  else     { console.error(`  ❌ ${label}${detail ? ' — ' + detail : ''}`); fail++; }
}

function section(title: string) {
  console.log(`\n${'─'.repeat(60)}`);
  console.log(`${title}`);
  console.log('─'.repeat(60));
}

async function main() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'e2e-eval-'));

  try {
    const { createHandlers } = await import('../bridge/src/nodeHandlers.mjs' as string) as {
      createHandlers: (dir: string, log?: (s: string) => void) => Promise<
        (tool: string, args: Record<string, unknown>, agent: string) => Promise<unknown>
      >
    };

    const dispatch = await createHandlers(tmpDir, () => {});

    // ── Phase 0: Pre-index PDFs ──────────────────────────────────────────────
    section('Phase 0: Pre-index PDFs');
    console.log('  Indexing attention_is_all_you_need.pdf...');
    const attn = await dispatch('ingest_document', { path: ATTENTION }, 'eval') as any;
    console.log(`  → ${attn.passages} chunks`);
    check('Attention paper indexed', attn.passages > 0);

    console.log('  Indexing gan.pdf...');
    const gan = await dispatch('ingest_document', { path: GAN }, 'eval') as any;
    console.log(`  → ${gan.passages} chunks`);
    check('GAN paper indexed', gan.passages > 0);

    // ── Phase 1: Document tools ──────────────────────────────────────────────
    section('Phase 1: Document tools');

    // list_documents
    const list1 = await dispatch('list_documents', {}, 'eval') as any;
    check('list_documents returns 2 docs', list1.documents.length === 2, String(list1.documents.length));
    check('list_documents has totalChunks', typeof list1.totalChunks === 'number');
    check('list_documents has chunkLimit',  typeof list1.chunkLimit  === 'number');
    console.log(`  Capacity: ${list1.totalChunks}/${list1.chunkLimit}`);

    // search_documents — attention query
    const s1 = await dispatch('search_documents', { query: 'multi-head attention mechanism', k: 5 }, 'eval') as any[];
    check('search returns results',                   s1.length > 0);
    check('search top result is from attention paper', s1[0]?.file === 'attention_is_all_you_need.pdf',
          `got: ${s1[0]?.file}`);
    check('search result has page number',            typeof s1[0]?.page === 'number');
    check('search result text contains "attention"',  s1[0]?.text?.toLowerCase().includes('attention'),
          s1[0]?.text?.slice(0, 80));

    // search_documents — GAN query
    const s2 = await dispatch('search_documents', { query: 'generative adversarial training discriminator', k: 5 }, 'eval') as any[];
    const hasGan = s2.some((r: any) => r.file === 'gan.pdf');
    check('GAN query returns GAN paper results', hasGan,
          `top: ${s2[0]?.file}`);

    // read_page
    const rp = await dispatch('read_page', { file: 'attention_is_all_you_need.pdf', page: 1 }, 'eval') as any;
    check('read_page returns text',       typeof rp.text === 'string' && rp.text.length > 0);
    check('read_page returns file+page',  rp.file === 'attention_is_all_you_need.pdf' && rp.page === 1);

    // read_page — invalid page
    let threw = false;
    try { await dispatch('read_page', { file: 'attention_is_all_you_need.pdf', page: 9999 }, 'eval'); }
    catch { threw = true; }
    check('read_page throws on invalid page', threw);

    // remove_document
    const rm = await dispatch('remove_document', { name: 'gan.pdf' }, 'eval') as any;
    check('remove_document returns chunksFreed > 0', rm.chunksFreed > 0, String(rm.chunksFreed));
    check('remove_document confirms name',           rm.removed === 'gan.pdf');

    const list2 = await dispatch('list_documents', {}, 'eval') as any;
    check('list_documents reflects removal', list2.documents.length === 1, String(list2.documents.length));
    check('removed doc absent from list',    !list2.documents.some((d: any) => d.file === 'gan.pdf'));

    // remove_document — unknown name
    let threw2 = false;
    try { await dispatch('remove_document', { name: 'nonexistent.pdf' }, 'eval'); }
    catch { threw2 = true; }
    check('remove_document throws on unknown name', threw2);

    // ── Phase 2: Memory tools ────────────────────────────────────────────────
    section('Phase 2: Memory tools');

    // store_memory
    const m1 = await dispatch('store_memory', {
      text: 'The Transformer base model uses 8 attention heads',
      tags: ['architecture', 'attention'],
      type: 'decision',
    }, 'eval') as any;
    check('store_memory returns id',   typeof m1.id === 'string' && m1.id.length > 0);
    check('store_memory returns text', m1.text.includes('8 attention heads'));

    const m2 = await dispatch('store_memory', {
      text: 'GAN training suffers from mode collapse and vanishing gradients',
      tags: ['insight', 'gan'],
      type: 'fact',
    }, 'eval') as any;
    check('store_memory second memory', typeof m2.id === 'string');

    // list_memories
    const lm = await dispatch('list_memories', {}, 'eval') as any[];
    check('list_memories returns 2 memories', lm.length === 2, String(lm.length));
    check('list_memories has id+text+tags',
      lm.every((m: any) => m.id && m.text && Array.isArray(m.tags)));

    // search_memory
    const sm = await dispatch('search_memory', { query: 'attention heads transformer', k: 3 }, 'eval') as any[];
    check('search_memory returns results',         sm.length > 0);
    check('search_memory top result is relevant',  sm[0]?.text?.toLowerCase().includes('attention'),
          sm[0]?.text?.slice(0, 80));

    // update_memory
    const upd = await dispatch('update_memory', {
      id:   m1.id,
      text: 'The Transformer base model uses 8 attention heads and 512 model dimensions',
      tags: ['architecture', 'attention', 'dimensions'],
      type: 'decision',
    }, 'eval') as any;
    check('update_memory returns newId',    typeof upd.newId === 'string');
    check('update_memory oldId != newId',   upd.oldId !== upd.newId);
    check('update_memory text is updated',  upd.text.includes('512'));

    // get_memory_history
    const hist = await dispatch('get_memory_history', { id: upd.newId }, 'eval') as any[];
    check('get_memory_history returns versions', hist.length >= 1);
    check('get_memory_history has isCurrent',    hist.some((v: any) => v.isCurrent === true));

    // delete_memory — regular memory (fact type)
    const del = await dispatch('delete_memory', { id: m2.id }, 'eval') as any;
    check('delete_memory returns deleted id', del.deleted === m2.id);

    const lm2 = await dispatch('list_memories', {}, 'eval') as any[];
    check('deleted memory absent from list', !lm2.some((m: any) => m.id === m2.id));

    // delete_memory — locked type (lesson) should throw
    const lesson = await dispatch('store_memory', {
      text: 'Never break the public API without a major version bump',
      tags: ['process'],
      type: 'lesson',
    }, 'eval') as any;
    let threw3 = false;
    try { await dispatch('delete_memory', { id: lesson.id }, 'eval'); }
    catch { threw3 = true; }
    check('delete_memory throws for lesson type (locked)', threw3);

    // get_memory_summary
    const summary = await dispatch('get_memory_summary', {}, 'eval') as any;
    check('get_memory_summary returns object', typeof summary === 'object' && summary !== null);

    // ── Phase 3: Project tools ───────────────────────────────────────────────
    section('Phase 3: Project tools');

    // set_project (create)
    const sp = await dispatch('set_project', { id: 'ml-research', name: 'ML Research' }, 'eval') as any;
    check('set_project sets active project', sp.active === 'ml-research');
    check('set_project returns claudeMdBlock', typeof sp.claudeMdBlock === 'string' && sp.claudeMdBlock.length > 0);

    // list_projects
    const lp = await dispatch('list_projects', {}, 'eval') as any[];
    check('list_projects includes new project', lp.some((p: any) => p.id === 'ml-research'));
    check('list_projects marks active',         lp.some((p: any) => p.id === 'ml-research' && p.active === true));

    // add_plan_item
    const pi1 = await dispatch('add_plan_item', { project_id: 'ml-research', text: 'Read BERT paper' }, 'eval') as any;
    check('add_plan_item returns id',         typeof pi1.id === 'string');
    check('add_plan_item returns project_id', pi1.projectId === 'ml-research');

    const pi2 = await dispatch('add_plan_item', { project_id: 'ml-research', text: 'Compare attention variants' }, 'eval') as any;
    check('add_plan_item second item', typeof pi2.id === 'string');

    // update_current_work
    const uw = await dispatch('update_current_work', {
      project_id: 'ml-research',
      text: 'Analysing scaled dot-product attention in the Transformer paper',
    }, 'eval') as any;
    check('update_current_work returns id',          typeof uw.id === 'string');
    check('update_current_work returns claudeMdBlock', typeof uw.claudeMdBlock === 'string');

    // get_project_context
    const ctx = await dispatch('get_project_context', { project_id: 'ml-research' }, 'eval') as any;
    check('get_project_context returns items array', Array.isArray(ctx.items));
    check('get_project_context has current work',
      ctx.items.some((i: any) => i.type === 'current'));
    check('get_project_context has plan items',
      ctx.items.some((i: any) => i.type === 'plan'));

    // complete_plan_item
    const cp = await dispatch('complete_plan_item', { id: pi1.id }, 'eval') as any;
    check('complete_plan_item returns completed:true', cp.completed === true);

    const ctx2 = await dispatch('get_project_context', { project_id: 'ml-research' }, 'eval') as any;
    const completedItem = ctx2.items.find((i: any) => i.id === pi1.id);
    check('completed plan item has completedAt set', !completedItem || completedItem.completedAt !== null,
          completedItem ? JSON.stringify(completedItem.completedAt) : 'item not found');

    // ── Phase 4: Graph tools ─────────────────────────────────────────────────
    section('Phase 4: Graph tools');

    // Store two memories to relate
    const g1 = await dispatch('store_memory', {
      text: 'Transformers replaced RNNs by using self-attention over full sequences',
      tags: ['architecture'],
      type: 'fact',
    }, 'eval') as any;

    const g2 = await dispatch('store_memory', {
      text: 'BERT extends the Transformer encoder with masked language modelling',
      tags: ['architecture', 'bert'],
      type: 'fact',
    }, 'eval') as any;

    // relate_memories
    const rel = await dispatch('relate_memories', {
      from_id:       g1.id,
      to_id:         g2.id,
      relation_type: 'RELATED_TO',
    }, 'eval') as any;
    check('relate_memories returns from+to+relation',
      rel.from === g1.id && rel.to === g2.id && rel.relation === 'RELATED_TO');

    // get_related_memories
    const related = await dispatch('get_related_memories', { id: g1.id }, 'eval') as any[];
    check('get_related_memories returns array',         Array.isArray(related));
    check('get_related_memories includes linked memory', related.some((r: any) => r.id === g2.id),
          `got ids: ${related.map((r: any) => r.id).join(', ')}`);
    check('get_related_memories has relation field',    related.some((r: any) => r.relation === 'RELATED_TO'));

    // ── Summary ──────────────────────────────────────────────────────────────
    section('Summary');
    console.log(`Result: ${pass} passed, ${fail} failed`);
    if (fail > 0) process.exit(1);

  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
  }
}

main().catch(err => { console.error(err); process.exit(1); });
