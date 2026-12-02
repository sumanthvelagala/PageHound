/**
 * Memory retrieval eval.
 *
 * Tests the dense-only search used by retrieveMemories() in main.ts.
 * Memory search is cosine similarity over L2-normalised embeddings — no BM25.
 *
 * Run:  cd browser && npx tsx memeval.ts
 */

import { pipeline } from '@huggingface/transformers';

const EVAL_KS = [1, 3, 5] as const;
const BATCH_SIZE = 32;

// ── memory seed set ───────────────────────────────────────────────────────────
// 25 memories covering multiple types. Each has a unique id used in test cases.
const MEMORIES: Array<{ id: string; text: string; tags: string[]; projectId?: string }> = [
  // ── tech / architecture facts ──────────────────────────────────────────────
  { id: 'm01', text: 'The app uses TypeScript for all browser-side code.',                              tags: ['tech'] },
  { id: 'm02', text: 'PGlite backed by IndexedDB stores all persistent data including memories.',       tags: ['tech', 'storage'] },
  { id: 'm03', text: 'The embedder is all-MiniLM-L6-v2 quantised to 8-bit and runs in a Web Worker.',  tags: ['ml', 'tech'] },
  { id: 'm04', text: 'RRF fusion weights dense retrieval 2:1 over BM25 in the PDF search pipeline.',   tags: ['search', 'tech'] },
  { id: 'm05', text: 'Cloudflare Pages hosts the production deployment of the app.',                    tags: ['infra'] },
  { id: 'm06', text: 'PDF chunking uses a 128-word sliding window with 32-word overlap.',               tags: ['search', 'tech'] },
  { id: 'm07', text: 'The bridge WebSocket server listens on port 9334 by default.',                    tags: ['bridge', 'tech'] },

  // ── user preferences ───────────────────────────────────────────────────────
  { id: 'm08', text: 'The user prefers dark mode in all UI components.',                                tags: ['preference', 'ui'] },
  { id: 'm09', text: 'The user wants TypeScript strict mode enabled on every project.',                 tags: ['preference', 'dev'] },
  { id: 'm10', text: 'The user prefers concise, direct responses without preamble.',                    tags: ['preference', 'communication'] },

  // ── decisions / constraints ────────────────────────────────────────────────
  { id: 'm11', text: 'Never delete architectural decisions — only add a new one that supersedes it.',   tags: ['policy', 'decision'] },
  { id: 'm12', text: 'All user data must stay on-device; no telemetry or server uploads are allowed.',  tags: ['constraint', 'privacy'] },
  { id: 'm13', text: 'The ONNX model file must stay under 25 MB to fit the Cloudflare Pages limit.',   tags: ['constraint', 'infra'] },

  // ── lessons ───────────────────────────────────────────────────────────────
  { id: 'm14', text: 'Concurrent refreshDrawer() calls caused duplicate DOM elements — always await before re-rendering.', tags: ['lesson', 'bug'] },
  { id: 'm15', text: 'Playwright blocks --user-data-dir in launch args; use launchPersistentContext instead.', tags: ['lesson', 'testing'] },
  { id: 'm16', text: 'BM25 threshold:1 means all query tokens must match, which kills recall on verbose queries.', tags: ['lesson', 'search'] },

  // ── project A memories (scoped) ────────────────────────────────────────────
  { id: 'm17', text: 'Project Alpha uses React with server-side rendering on Next.js.',                 tags: ['tech'], projectId: 'proj-alpha' },
  { id: 'm18', text: 'Project Alpha stores sessions in Redis with a 24-hour TTL.',                      tags: ['storage'], projectId: 'proj-alpha' },
  { id: 'm19', text: 'Project Alpha deploys to AWS us-east-1.',                                         tags: ['infra'], projectId: 'proj-alpha' },

  // ── project B memories (scoped) ────────────────────────────────────────────
  { id: 'm20', text: 'Project Beta is a mobile app built with Flutter targeting iOS and Android.',      tags: ['tech'], projectId: 'proj-beta' },
  { id: 'm21', text: 'Project Beta uses Firebase Firestore for real-time data sync.',                   tags: ['storage'], projectId: 'proj-beta' },
  { id: 'm22', text: 'Project Beta deploys via Fastlane to both App Store and Google Play.',            tags: ['infra'], projectId: 'proj-beta' },

  // ── global (no project) ───────────────────────────────────────────────────
  { id: 'm23', text: 'The team uses conventional commits: feat, fix, chore, docs, refactor.',           tags: ['workflow'] },
  { id: 'm24', text: 'Code reviews require at least one approval before merging to main.',              tags: ['workflow', 'policy'] },
  { id: 'm25', text: 'Weekly syncs happen every Monday at 10 AM UTC.',                                  tags: ['workflow'] },
];

// ── test cases ────────────────────────────────────────────────────────────────
// [query, expected_memory_id, label, difficulty]
type Difficulty = 'direct' | 'paraphrase' | 'semantic';
const CASES: Array<{ q: string; id: string; diff: Difficulty }> = [
  // direct — query shares significant vocabulary with the memory
  { q: 'What language is the browser app written in?',           id: 'm01', diff: 'direct' },
  { q: 'How is persistent data stored in the app?',              id: 'm02', diff: 'direct' },
  { q: 'What embedding model does the app use?',                 id: 'm03', diff: 'direct' },
  { q: 'How are dense and BM25 results combined in search?',     id: 'm04', diff: 'direct' },
  { q: 'Where is the app deployed?',                             id: 'm05', diff: 'direct' },
  { q: 'What are the PDF chunking parameters?',                  id: 'm06', diff: 'direct' },
  { q: 'What port does the bridge listen on?',                   id: 'm07', diff: 'direct' },
  { q: 'What UI color scheme does the user want?',               id: 'm08', diff: 'direct' },
  { q: 'What TypeScript settings does the user prefer?',         id: 'm09', diff: 'direct' },
  { q: 'What is the policy on architectural decisions?',         id: 'm11', diff: 'direct' },
  { q: 'What are the data privacy constraints?',                 id: 'm12', diff: 'direct' },
  { q: 'What is the max ONNX model file size?',                  id: 'm13', diff: 'direct' },
  { q: 'What bug was caused by concurrent drawer renders?',      id: 'm14', diff: 'direct' },
  { q: 'What is the git commit message convention?',             id: 'm23', diff: 'direct' },
  { q: 'What is the code review policy?',                        id: 'm24', diff: 'direct' },

  // paraphrase — different wording, same concept
  { q: 'Does the user ever want to see introductory filler text?', id: 'm10', diff: 'paraphrase' },
  { q: 'Can any data be sent to external servers?',              id: 'm12', diff: 'paraphrase' },
  { q: 'What lesson was learned about Playwright browser contexts?', id: 'm15', diff: 'paraphrase' },
  { q: 'Why does requiring all keywords hurt search recall?',    id: 'm16', diff: 'paraphrase' },
  { q: 'When does the team hold a weekly meeting?',              id: 'm25', diff: 'paraphrase' },

  // semantic — vocabulary gap, requires embedding to bridge it
  { q: 'What prevents old design choices from being erased?',    id: 'm11', diff: 'semantic' },
  { q: 'How does the app handle inference without a server?',    id: 'm03', diff: 'semantic' },
  { q: 'What keeps the bundle small enough for the CDN limit?',  id: 'm13', diff: 'semantic' },
  { q: 'What prevents race conditions in the drawer UI?',        id: 'm14', diff: 'semantic' },
  { q: 'How is retrieval quality boosted beyond keyword matching?', id: 'm04', diff: 'semantic' },
];

// ── project isolation cases ───────────────────────────────────────────────────
// When project is active, global + that project's memories are visible; others are not.
const ISOLATION_CASES: Array<{ q: string; expectId: string; notExpectId: string; projectId: string; label: string }> = [
  {
    q: 'What frontend framework is used?',
    expectId:    'm17',  // Project Alpha → React/Next.js
    notExpectId: 'm20',  // Project Beta → Flutter
    projectId:   'proj-alpha',
    label: 'Alpha active: React, not Flutter',
  },
  {
    q: 'What is the data storage solution?',
    expectId:    'm21',  // Project Beta → Firebase
    notExpectId: 'm18',  // Project Alpha → Redis
    projectId:   'proj-beta',
    label: 'Beta active: Firebase, not Redis',
  },
  {
    q: 'Where does the project deploy?',
    expectId:    'm19',  // Alpha → AWS
    notExpectId: 'm22',  // Beta → Fastlane
    projectId:   'proj-alpha',
    label: 'Alpha active: AWS, not Fastlane',
  },
];

// ── embedding helpers ─────────────────────────────────────────────────────────
type Embedder = Awaited<ReturnType<typeof pipeline>>;

async function embedBatch(embedder: Embedder, texts: string[]): Promise<number[][]> {
  // @ts-ignore
  const out = await embedder(texts, { pooling: 'mean', normalize: true });
  const [batchSize, embedDim] = (out as { dims: number[] }).dims;
  const data = (out as { data: Float32Array }).data;
  const result: number[][] = [];
  for (let i = 0; i < batchSize; i++) {
    result.push(Array.from(data.slice(i * embedDim, (i + 1) * embedDim)));
  }
  return result;
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function argsortDesc(arr: number[]): number[] {
  return Array.from({ length: arr.length }, (_, i) => i).sort((a, b) => arr[b] - arr[a]);
}

function topK(
  queryEmb: number[],
  store: Array<{ id: string; embedding: number[] }>,
  k: number,
  allowedIds?: Set<string>,
): string[] {
  const pool = allowedIds
    ? store.filter(m => allowedIds.has(m.id))
    : store;
  const sims = pool.map(m => dot(m.embedding, queryEmb));
  return argsortDesc(sims).slice(0, k).map(i => pool[i].id);
}

// ── main ──────────────────────────────────────────────────────────────────────
async function main() {
  process.stdout.write('Loading all-MiniLM-L6-v2 (q8)…');
  const embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8' });
  console.log(' done\n');

  // embed all memories
  process.stdout.write('Embedding memories…');
  const store: Array<{ id: string; embedding: number[] }> = [];
  for (let i = 0; i < MEMORIES.length; i += BATCH_SIZE) {
    const batch = MEMORIES.slice(i, i + BATCH_SIZE);
    const embs  = await embedBatch(embedder, batch.map(m => m.text));
    for (let j = 0; j < batch.length; j++) {
      store.push({ id: batch[j].id, embedding: embs[j] });
    }
  }
  console.log(` ${store.length} memories embedded\n`);

  // ── retrieval quality ─────────────────────────────────────────────────────
  const hits: Record<number, number> = {};
  const hitsByDiff: Record<Difficulty, Record<number, number>> = {
    direct:    {},
    paraphrase: {},
    semantic:  {},
  };
  for (const k of EVAL_KS) {
    hits[k] = 0;
    for (const d of ['direct', 'paraphrase', 'semantic'] as Difficulty[]) hitsByDiff[d][k] = 0;
  }

  const countByDiff: Record<Difficulty, number> = { direct: 0, paraphrase: 0, semantic: 0 };
  for (const c of CASES) countByDiff[c.diff]++;

  console.log('-'.repeat(72));
  console.log(`${'#'.padEnd(4)} ${'R@1'.padEnd(5)} ${'R@3'.padEnd(5)} ${'R@5'.padEnd(5)} ${'Diff'.padEnd(10)}  Query`);
  console.log('-'.repeat(72));

  for (let i = 0; i < CASES.length; i++) {
    const { q, id, diff } = CASES[i];
    const [queryEmb] = await embedBatch(embedder, [q]);

    const results: Record<number, boolean> = {};
    for (const k of EVAL_KS) {
      const top = topK(queryEmb, store, k);
      const hit = top.includes(id);
      hits[k]              += hit ? 1 : 0;
      hitsByDiff[diff][k]  += hit ? 1 : 0;
      results[k] = hit;
    }

    const r1 = results[1] ? '✓' : '✗';
    const r3 = results[3] ? '✓' : '✗';
    const r5 = results[5] ? '✓' : '✗';
    console.log(`${String(i + 1).padEnd(4)} ${r1.padEnd(5)} ${r3.padEnd(5)} ${r5.padEnd(5)} ${diff.padEnd(10)}  ${q}`);
  }

  // ── summary ───────────────────────────────────────────────────────────────
  const n = CASES.length;
  console.log('\n' + '='.repeat(72));
  console.log(`\n── All ${n} queries`);
  console.log(`${'Metric'.padEnd(10)} ${'Result'.padStart(8)}`);
  console.log('-'.repeat(22));
  for (const k of EVAL_KS) {
    console.log(`${'Recall@' + k}    ${(hits[k] / n * 100).toFixed(1).padStart(6)}%  (${hits[k]}/${n})`);
  }

  for (const diff of ['direct', 'paraphrase', 'semantic'] as Difficulty[]) {
    const cnt = countByDiff[diff];
    console.log(`\n── ${diff[0].toUpperCase() + diff.slice(1)} (n=${cnt})`);
    console.log('-'.repeat(22));
    for (const k of EVAL_KS) {
      console.log(`${'Recall@' + k}    ${(hitsByDiff[diff][k] / cnt * 100).toFixed(1).padStart(6)}%  (${hitsByDiff[diff][k]}/${cnt})`);
    }
  }

  // ── project isolation ──────────────────────────────────────────────────────
  console.log('\n── Project isolation (n=' + ISOLATION_CASES.length + ')');
  console.log('-'.repeat(72));
  let isoPass = 0;
  for (const { q, expectId, notExpectId, projectId, label } of ISOLATION_CASES) {
    const [queryEmb] = await embedBatch(embedder, [q]);

    // simulate activeProjectId filter: include same project + no-project memories
    const allowedIds = new Set(
      MEMORIES
        .filter(m => !m.projectId || m.projectId === projectId)
        .map(m => m.id),
    );

    const top5 = topK(queryEmb, store, 5, allowedIds);
    const gotExpected   = top5.includes(expectId);
    const gotUnexpected = top5.includes(notExpectId);
    const pass = gotExpected && !gotUnexpected;
    if (pass) isoPass++;

    const mark = pass ? '✓' : '✗';
    const exp  = gotExpected   ? '✓ expected' : '✗ expected';
    const unex = gotUnexpected ? '✗ leaked'   : '✓ isolated';
    console.log(`${mark} ${label}`);
    console.log(`    ${exp}   ${unex}`);
  }

  console.log(`\nIsolation: ${isoPass}/${ISOLATION_CASES.length} passed`);
  console.log('\n' + '='.repeat(72));
  console.log('Note: memory retrieval is dense-only (cosine similarity, no BM25).');
}

// ── structured memory eval ────────────────────────────────────────────────────
/**
 * Simulates a real project memory store with all types.
 * Tests type-filtered retrieval quality — the actual question Claude has to
 * answer when it calls get_project_context(projectId, 'plan') etc.
 */

type MemType = 'plan' | 'decision' | 'architecture' | 'scope' | 'lesson' | 'constraint' | 'current';

interface StructuredMem {
  id: string;
  text: string;
  type: MemType;
  completedAt?: number;   // plan completion
  supersededBy?: string;  // id of newer decision that supersedes this one
}

const PROJECT_MEMORIES: StructuredMem[] = [
  // plans (5: 3 open, 2 completed)
  { id: 'p1', type: 'plan', text: 'Add user authentication with OAuth2 and JWT tokens.' },
  { id: 'p2', type: 'plan', text: 'Build semantic search over loaded PDF documents.' },
  { id: 'p3', type: 'plan', text: 'Deploy the app to Cloudflare Pages with CI/CD pipeline.' },
  { id: 'p4', type: 'plan', text: 'Write Playwright E2E tests for all drawer tabs.', completedAt: Date.now() - 3600_000 },
  { id: 'p5', type: 'plan', text: 'Set up vitest unit tests for the storage module.',   completedAt: Date.now() - 7200_000 },

  // decisions (4: 1 superseded)
  { id: 'd1', type: 'decision', text: 'Use IndexedDB via localforage for client-side persistence.', supersededBy: 'd2' },
  { id: 'd2', type: 'decision', text: 'Use PGlite backed by IndexedDB for structured persistent storage.' },
  { id: 'd3', type: 'decision', text: 'Use all-MiniLM-L6-v2 q8 as the embedding model for offline inference.' },
  { id: 'd4', type: 'decision', text: 'Use RRF fusion (dense 2:1 BM25) for the PDF retrieval pipeline.' },

  // architecture (3)
  { id: 'a1', type: 'architecture', text: 'main.ts is the app entry point: handles PDF ingestion, search, UI wiring, and MCP bridge handlers.' },
  { id: 'a2', type: 'architecture', text: 'storage.ts provides all PGlite CRUD operations for documents, chunks, memories, and snapshots.' },
  { id: 'a3', type: 'architecture', text: 'embedder.worker.ts runs all-MiniLM-L6-v2 inference in a separate Web Worker to keep the main thread free.' },

  // scope (2)
  { id: 's1', type: 'scope', text: '+offline-first PDF search\n+persistent memory across sessions\n-cloud sync\n-multi-user sharing' },
  { id: 's2', type: 'scope', text: '+MCP bridge for Claude integration\n+project-scoped memories\n-native mobile app\n-server-side processing' },

  // lessons (3)
  { id: 'l1', type: 'lesson', text: 'Concurrent refreshDrawer() calls caused duplicate DOM nodes — always clear innerHTML before async re-render.' },
  { id: 'l2', type: 'lesson', text: 'The ONNX asyncify wasm file is 26 MB and must be excluded from the Vite build to stay under the Cloudflare 25 MB limit.' },
  { id: 'l3', type: 'lesson', text: 'Playwright blocks --user-data-dir in launch args; use launchPersistentContext or mock the Worker instead.' },

  // constraints (2)
  { id: 'c1', type: 'constraint', text: 'All user data must remain on-device; no telemetry, no server uploads, no analytics.' },
  { id: 'c2', type: 'constraint', text: 'The total download on first visit must stay under 25 MB to fit Cloudflare Pages asset limits.' },

  // current (1 — what is being worked on NOW)
  { id: 'cur1', type: 'current', text: 'Building memory retrieval eval to measure structured project memory quality.' },
];

// test cases per type: [query, expected_id, label]
type TypeCase = { q: string; id: string; label: string };
const TYPE_CASES: Record<MemType, TypeCase[]> = {
  plan: [
    { q: 'user login and signup flow',          id: 'p1', label: 'auth plan' },
    { q: 'full-text search over documents',     id: 'p2', label: 'search plan' },
    { q: 'CI/CD and hosting',                   id: 'p3', label: 'deploy plan' },
  ],
  decision: [
    { q: 'what database technology did we pick?',      id: 'd2', label: 'storage decision (current)' },
    { q: 'which embedding model are we using?',        id: 'd3', label: 'model decision' },
    { q: 'how do we blend keyword and dense search?',  id: 'd4', label: 'retrieval decision' },
  ],
  architecture: [
    { q: 'what does the app entry point do?',          id: 'a1', label: 'main.ts role' },
    { q: 'where are database operations handled?',     id: 'a2', label: 'storage.ts role' },
    { q: 'how is ML inference kept off the main thread?', id: 'a3', label: 'worker architecture' },
  ],
  lesson: [
    { q: 'race condition in the drawer rendering',     id: 'l1', label: 'concurrent render bug' },
    { q: 'file size limit for deployment',             id: 'l2', label: 'ONNX size lesson' },
    { q: 'browser context issue in Playwright tests',  id: 'l3', label: 'Playwright lesson' },
  ],
  constraint: [
    { q: 'can we send data to our servers?',           id: 'c1', label: 'privacy constraint' },
    { q: 'maximum bundle or asset size',               id: 'c2', label: 'size constraint' },
  ],
  scope: [
    { q: 'does the app support cloud sync?',           id: 's1', label: 'offline scope' },
    { q: 'is there a Claude MCP integration?',         id: 's2', label: 'MCP scope' },
  ],
  current: [
    { q: 'what is the team working on right now?',     id: 'cur1', label: 'current focus' },
  ],
};

async function runStructuredEval() {
  process.stdout.write('\nLoading all-MiniLM-L6-v2 (q8) for structured eval…');
  const embedder = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8' });
  console.log(' done\n');

  // embed all project memories
  const store: Array<{ id: string; type: MemType; embedding: number[] }> = [];
  for (let i = 0; i < PROJECT_MEMORIES.length; i += BATCH_SIZE) {
    const batch = PROJECT_MEMORIES.slice(i, i + BATCH_SIZE);
    const embs  = await embedBatch(embedder, batch.map(m => m.text));
    for (let j = 0; j < batch.length; j++) {
      store.push({ id: batch[j].id, type: batch[j].type, embedding: embs[j] });
    }
  }

  // ── 1. type-filtered retrieval ─────────────────────────────────────────────
  console.log('── 1. Type-filtered retrieval (R@1 within type group)');
  console.log('-'.repeat(72));
  console.log(`${'Type'.padEnd(14)} ${'R@1'.padEnd(5)} ${'R@3'.padEnd(5)}  Hits / Total`);
  console.log('-'.repeat(72));

  let totalCases = 0, totalHit1 = 0, totalHit3 = 0;

  for (const [type, cases] of Object.entries(TYPE_CASES) as [MemType, TypeCase[]][]) {
    const typePool = store.filter(m => m.type === type);
    let h1 = 0, h3 = 0;

    for (const { q, id, label } of cases) {
      const [queryEmb] = await embedBatch(embedder, [q]);
      const sims = typePool.map(m => dot(m.embedding, queryEmb));
      const ranked = argsortDesc(sims).map(i => typePool[i].id);
      const inTop1 = ranked[0] === id;
      const inTop3 = ranked.slice(0, 3).includes(id);
      h1 += inTop1 ? 1 : 0;
      h3 += inTop3 ? 1 : 0;
      totalHit1 += inTop1 ? 1 : 0;
      totalHit3 += inTop3 ? 1 : 0;
      totalCases++;
    }

    const n = cases.length;
    const r1 = (h1 / n * 100).toFixed(0);
    const r3 = (h3 / n * 100).toFixed(0);
    console.log(`${type.padEnd(14)} ${(r1 + '%').padEnd(5)} ${(r3 + '%').padEnd(5)}  ${h1}/${n}  (${h3}/${n} @3)`);
  }

  console.log('-'.repeat(72));
  console.log(`${'TOTAL'.padEnd(14)} ${(totalHit1 / totalCases * 100).toFixed(0).padEnd(4)}% ${(totalHit3 / totalCases * 100).toFixed(0).padEnd(4)}%  ${totalHit1}/${totalCases}`);

  // ── 2. superseded decision exclusion ──────────────────────────────────────
  console.log('\n── 2. Superseded decision handling');
  console.log('-'.repeat(72));
  const supersededIds = new Set(PROJECT_MEMORIES.filter(m => m.supersededBy).map(m => m.id));
  const activeDecisions = store.filter(m => m.type === 'decision' && !supersededIds.has(m.id));

  const storageQuery = 'what is our current database / storage choice?';
  const [sqEmb] = await embedBatch(embedder, [storageQuery]);
  const activeSims = activeDecisions.map(m => dot(m.embedding, sqEmb));
  const topActive = argsortDesc(activeSims)[0];
  const gotD2 = activeDecisions[topActive]?.id === 'd2';
  const gotD1WithAll = store.filter(m => m.type === 'decision').sort((a, b) => dot(b.embedding, sqEmb) - dot(a.embedding, sqEmb))[0]?.id;

  console.log(`Query: "${storageQuery}"`);
  console.log(`  With all decisions (incl. superseded):  top-1 = ${gotD1WithAll}  ${gotD1WithAll === 'd2' ? '✓ correct' : '✗ wrong — old IndexedDB decision ranks first'}`);
  console.log(`  With superseded filtered out:           top-1 = ${activeDecisions[topActive]?.id}  ${gotD2 ? '✓ correct (PGlite decision)' : '✗ wrong'}`);
  console.log(`\n  Lesson: ${supersededIds.size} superseded decision(s) filtered → ensures current decision surfaces`);

  // ── 3. completed plan exclusion ────────────────────────────────────────────
  console.log('\n── 3. Open vs completed plans');
  console.log('-'.repeat(72));
  const openPlanIds = new Set(PROJECT_MEMORIES.filter(m => m.type === 'plan' && !m.completedAt).map(m => m.id));
  const completedCount = PROJECT_MEMORIES.filter(m => m.type === 'plan' && m.completedAt).length;

  console.log(`Total plans: ${PROJECT_MEMORIES.filter(m => m.type === 'plan').length}  |  Open: ${openPlanIds.size}  |  Completed: ${completedCount}`);

  const deployQuery = 'shipping and deploying the app';
  const [dqEmb] = await embedBatch(embedder, [deployQuery]);
  const openPlans = store.filter(m => openPlanIds.has(m.id));
  const topOpenPlan = openPlans.sort((a, b) => dot(b.embedding, dqEmb) - dot(a.embedding, dqEmb))[0];
  console.log(`Query "${deployQuery}": top open plan = ${topOpenPlan?.id}  ${topOpenPlan?.id === 'p3' ? '✓ deploy plan' : '✗ wrong'}`);

  // ── 4. current type uniqueness ─────────────────────────────────────────────
  console.log('\n── 4. "current" type — single active entry');
  console.log('-'.repeat(72));
  const currentEntries = PROJECT_MEMORIES.filter(m => m.type === 'current');
  const uniqueCurrent = currentEntries.length === 1;
  console.log(`Current entries in project: ${currentEntries.length}  ${uniqueCurrent ? '✓ exactly one' : '✗ should be exactly one'}`);
  console.log(`Text: "${currentEntries[0]?.text}"`);

  // ── summary ────────────────────────────────────────────────────────────────
  console.log('\n' + '='.repeat(72));
  console.log('Structured memory eval summary');
  console.log('-'.repeat(72));
  console.log(`Type-filtered R@1:          ${(totalHit1 / totalCases * 100).toFixed(1)}% (${totalHit1}/${totalCases})`);
  console.log(`Type-filtered R@3:          ${(totalHit3 / totalCases * 100).toFixed(1)}% (${totalHit3}/${totalCases})`);
  console.log(`Superseded exclusion:        ${gotD2 ? 'PASS' : 'FAIL'}`);
  console.log(`Open plan filter:            ${topOpenPlan?.id === 'p3' ? 'PASS' : 'FAIL'}`);
  console.log(`Current type uniqueness:     ${uniqueCurrent ? 'PASS' : 'FAIL'}`);
}

main()
  .then(() => runStructuredEval())
  .catch(err => { console.error(err); process.exit(1); });
