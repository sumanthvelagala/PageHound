import './style.css';
import { loadPDF, renderPage, highlightChunk } from './pdfRenderer';
import type { PDFDocumentProxy } from './pdfRenderer';
import { chunkWords, CHUNK_OVERLAP, type Chunk } from './chunker';
import { createMcpBridge, type BridgeStatus, type ActivityEvent } from './mcpBridge';
import {
  dbSaveDocument, dbDeleteDocument, dbLoadAllDocuments,
  dbSaveMemory, dbSoftDeleteMemory, dbUpdateMemory, dbLoadAllMemories,
  dbSaveSnapshot, dbGetDeletedMemories, dbRestoreDeletedMemory, dbGetMemoryHistory,
  dbCreateProject, dbListProjectsWithCounts,
  dbRelateMemories, dbGetRelatedMemories, dbGetMemorySummary,
  dbGetMemoriesByProjectAndType, dbGetMemoryType,
  dbCompletePlanItem, dbGetProjectContext,
  dbListSnapshots, dbDeleteSnapshot, dbPruneOldSnapshots, dbDownloadSnapshot,
  type RelationType,
  dbStorageStats, dbExport, dbImport,
} from './storage';
import { create, insertMultiple, search } from '@orama/orama';
import { rrf } from './rrf';
import { DEMO_PROJECT_ID, isDemoLoaded, loadDemoProject } from './demoData';
import {
  isDaemonActive, onDaemonStatus,
  daemonStoreMemory, daemonSearchMemory, daemonListMemories,
  daemonDeleteMemory, daemonUpdateMemory, daemonGetMemoryHistory,
  daemonRelateMemories, daemonGetRelatedMemories, daemonGetMemorySummary,
  daemonGetProjectContext, daemonListProjects, daemonCompletePlanItem,
  daemonListTrash, daemonRestoreMemory,
  daemonListSnapshots, daemonCreateSnapshot, daemonDeleteSnapshot, daemonSnapshotDownloadUrl,
} from './daemonStore';

// ── types ────────────────────────────────────────────────────────────────────
interface StoredChunk extends Chunk {
  id:    string;
  pdf:   string;
}

interface PdfEntry {
  name:       string;
  doc:        PDFDocumentProxy;
  blobUrl:    string;
  chunks:     StoredChunk[];
  embeddings: number[][];
  colEl:      HTMLElement;
  pagesEl:    HTMLElement;
  pageEls:    HTMLElement[];  // index = pageNum - 1
}

// ── helpers ───────────────────────────────────────────────────────────────────
/** Stable dedup key — allows re-uploading a modified file that shares a name. */
const fileKey = (f: File) => `${f.name}::${f.size}::${f.lastModified}`;

// ── types ─────────────────────────────────────────────────────────────────────
interface MemoryEntry {
  id: string;
  text: string;
  vector: number[];
  tags: string[];
  createdAt: number;
  projectId?: string | null;
}

// ── state ────────────────────────────────────────────────────────────────────
const pdfs: Map<string, PdfEntry> = new Map();
const memories: Map<string, MemoryEntry> = new Map();
let daemonMode = false;
const PROJECT_PREF       = 'pagehound:project';
const SNAPSHOT_DATE_KEY  = 'pagehound:last-snapshot-date';
let activeProjectId: string | null = (() => {
  try { return localStorage.getItem(PROJECT_PREF); } catch { return null; }
})();

async function maybeDailySnapshot(): Promise<void> {
  const today = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  try {
    if (localStorage.getItem(SNAPSHOT_DATE_KEY) === today) return;
    await dbSaveSnapshot('daily', 'system');
    localStorage.setItem(SNAPSHOT_DATE_KEY, today);
  } catch { /* storage unavailable */ }
}
const pendingPdfs = new Set<string>();   // in-flight ingestions (keyed by fileKey)
let totalPdfs  = 0;
let readyPdfs  = 0;
let totalPages = 0;
const PAGE_CAP = 500;

let countHideTimer: ReturnType<typeof setTimeout>;

function updatePdfCount() {
  clearTimeout(countHideTimer);
  if (totalPdfs === 0) { pdfCount.setAttribute('hidden', ''); return; }
  pdfCount.removeAttribute('hidden');
  if (readyPdfs < totalPdfs) {
    pdfCountNumber.textContent = `${readyPdfs} / ${totalPdfs}`;
    pdfCountLabel.textContent  = 'PDFs indexed';
    library.removeAttribute('data-indexed');
  } else {
    pdfCountNumber.textContent = String(totalPdfs);
    pdfCountLabel.textContent  = `PDF${totalPdfs !== 1 ? 's' : ''} ready`;
    library.setAttribute('data-indexed', 'true');
    countHideTimer = setTimeout(() => pdfCount.setAttribute('hidden', ''), 2000);
  }
}

// ── DOM refs ─────────────────────────────────────────────────────────────────
const library          = document.getElementById('library')!;
const emptyState       = document.getElementById('empty-state')!;
const searchInput      = document.getElementById('search-input') as HTMLInputElement;
const uploadBtn        = document.getElementById('upload-btn')!;
const fileInput        = document.getElementById('file-input') as HTMLInputElement;
const resultCount      = document.getElementById('results-count') as HTMLSelectElement;
const searchHint       = document.getElementById('search-hint')!;
const askBtn           = document.getElementById('ask-btn')!;
const pdfCount        = document.getElementById('pdf-count')!;
const pdfCountNumber  = document.getElementById('pdf-count-number')!;
const pdfCountLabel   = document.getElementById('pdf-count-label')!;
const libraryBtn       = document.getElementById('library-btn')!;
const drawerEl         = document.getElementById('drawer')!;
const drawerBackdrop   = document.getElementById('drawer-backdrop')!;
const drawerClose      = document.getElementById('drawer-close')!;
const drawerBody       = document.getElementById('drawer-body')!;
const overflowBtn      = document.getElementById('drawer-overflow-btn')!;
const overflowMenu     = document.getElementById('drawer-overflow-menu')!;
const importFileInput  = document.getElementById('import-file-input') as HTMLInputElement;
const storageFill      = document.getElementById('storage-bar-fill')!;
const storageUsed      = document.getElementById('storage-used')!;
const storageQuota     = document.getElementById('storage-quota')!;
const trashBadge       = document.getElementById('trash-badge')!;
const pdfViewerBackdrop = document.getElementById('pdf-viewer-backdrop')!;
const pdfViewerClose   = document.getElementById('pdf-viewer-close')!;
const pdfViewerFrame   = document.getElementById('pdf-viewer-frame') as HTMLIFrameElement;

// ── embed worker pool — capped at min(hardwareConcurrency, 4) ─────────────────
const POOL_SIZE = Math.min(navigator.hardwareConcurrency || 2, 4);

interface PoolWorker {
  worker:    Worker;
  callbacks: Map<string, { resolve: (e: number[][]) => void; reject: (err: Error) => void }>;
  busy:      number;  // active batch count
}

const pool: PoolWorker[] = Array.from({ length: POOL_SIZE }, () => {
  const pw: PoolWorker = {
    worker:    new Worker(new URL('./embedder.worker.ts', import.meta.url), { type: 'module' }),
    callbacks: new Map(),
    busy:      0,
  };
  pw.worker.onmessage = (e: MessageEvent) => {
    const { type, id, embeddings, error, progress } = e.data;
    if (type === 'model_loading') setHint('Downloading embedding model (~22 MB)…');
    if (type === 'model_progress') setHint(`Downloading model… ${Math.round(progress ?? 0)}%`);
    if (type === 'model_ready')    setHint('');
    if (type === 'embed_result') {
      pw.busy--;
      pw.callbacks.get(id)?.resolve(embeddings);
      pw.callbacks.delete(id);
    }
    if (type === 'embed_error') {
      pw.busy--;
      pw.callbacks.get(id)?.reject(new Error(String(error)));
      pw.callbacks.delete(id);
    }
  };
  return pw;
});

function embedTexts(texts: string[]): Promise<number[][]> {
  const pw = pool.reduce((a, b) => a.busy <= b.busy ? a : b);
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    pw.callbacks.set(id, { resolve, reject });
    pw.busy++;
    pw.worker.postMessage({ id, texts });
  });
}

// ── PDF ingestion ─────────────────────────────────────────────────────────────
async function ingestPDF(file: File) {
  const key = fileKey(file);
  if (pdfs.has(key) || pendingPdfs.has(key)) return;
  pendingPdfs.add(key);

  totalPdfs++;
  updatePdfCount();
  emptyState.style.display = 'none';
  const col = buildColumn(file.name);
  library.insertBefore(col.colEl, libraryEnd);
  observeColumn(col.colEl);

  let blobUrl = '';
  let pagesAddedToTotal = 0;

  try {
    const buf = await file.arrayBuffer();
    blobUrl   = URL.createObjectURL(new Blob([buf], { type: 'application/pdf' }));
    const doc = await loadPDF(buf);

    // Pinch on mobile → open native PDF viewer (has proper pinch-zoom)
    col.pagesEl.addEventListener('touchstart', e => {
      if (e.touches.length === 2) {
        e.preventDefault();
        openPdfViewer(blobUrl, 1);
      }
    }, { passive: false });
    const numPages = doc.numPages;

    if (totalPages + numPages > PAGE_CAP) {
      const remaining = PAGE_CAP - totalPages;
      setHint(remaining > 0
        ? `"${file.name}" has ${numPages} pages but only ${remaining} remain in the ${PAGE_CAP}-page limit.`
        : `Page limit of ${PAGE_CAP} reached — remove a PDF to add more.`);
      URL.revokeObjectURL(blobUrl);
      library.removeChild(col.colEl);
      totalPdfs--;
      updatePdfCount();
      pendingPdfs.delete(file.name);
      return;
    }
    totalPages += numPages;
    pagesAddedToTotal = numPages;

    // render all pages as thumbnails
    const pageEls: HTMLElement[] = [];
    for (let p = 1; p <= numPages; p++) {
      const card = buildLoadingCard(p);
      col.pagesEl.appendChild(card);
      pageEls.push(card);

      renderPage(doc, p).then(canvas => {
        card.innerHTML = '';
        card.appendChild(canvas);
        const label = document.createElement('div');
        label.className = 'page-num';
        label.textContent = String(p);
        card.appendChild(label);
        card.classList.remove('loading');
      });

      card.addEventListener('click', () => {
        if (card.classList.contains('collapsed')) {
          card.classList.remove('collapsed');
          card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } else {
          openPdfViewer(blobUrl, p);
        }
      });
    }

    // extract text and chunk per page
    const allWords: string[] = [];
    const boundaries: Array<[number, number]> = [];

    for (let p = 1; p <= numPages; p++) {
      const page    = await doc.getPage(p);
      const content = await page.getTextContent();
      const text    = (content.items as Array<{ str: string }>).map(i => i.str).join(' ');
      const words   = text.trim().split(/\s+/).filter(Boolean);
      if (words.length) {
        boundaries.push([allWords.length, p]);
        allWords.push(...words);
      }
    }

    const rawChunks = chunkWords(allWords, boundaries);
    const chunks: StoredChunk[] = rawChunks.map((c, i) => ({
      ...c,
      id:  `${file.name}::${i}`,
      pdf: file.name,
    }));

    col.barEl.style.width = '5%';

    const BATCH = 32;
    const allEmbeddings: number[][] = [];
    for (let i = 0; i < chunks.length; i += BATCH) {
      const batch = chunks.slice(i, i + BATCH).map(c => c.text);
      const embs  = await embedTexts(batch);
      allEmbeddings.push(...embs);
      const pct = Math.round(((i + batch.length) / chunks.length) * 100);
      col.barEl.style.width = `${pct}%`;
    }

    col.barEl.style.width = '100%';
    setTimeout(() => { (col.barEl.parentElement as HTMLElement).style.display = 'none'; }, 600);
    readyPdfs++;
    updatePdfCount();

    pendingPdfs.delete(key);
    pdfs.set(key, {
      name: file.name,
      doc,
      blobUrl,
      chunks,
      embeddings: allEmbeddings,
      colEl: col.colEl,
      pagesEl: col.pagesEl,
      pageEls,
    });

    const removeBtn = document.createElement('button');
    removeBtn.className = 'pdf-remove-btn';
    removeBtn.title = `Remove ${file.name}`;
    removeBtn.textContent = '✕';
    removeBtn.addEventListener('click', () => removePdf(key));
    col.footerEl.appendChild(removeBtn);

    dbSaveDocument(key, file.name, numPages, buf.byteLength, chunks, allEmbeddings, buf)
      .catch(err => console.warn('Storage save failed:', err));

  } catch (err) {
    console.error(`Failed to ingest "${file.name}":`, err);
    setHint(`Failed to load "${file.name}" — the file may be corrupt or password-protected.`);
    pendingPdfs.delete(key);
    totalPdfs--;
    totalPages -= pagesAddedToTotal;
    if (library.contains(col.colEl)) library.removeChild(col.colEl);
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    updatePdfCount();
    if (pdfs.size === 0 && pendingPdfs.size === 0) emptyState.style.display = '';
  }
}

// ── search ────────────────────────────────────────────────────────────────────

searchInput.addEventListener('input', () => {
  if (!searchInput.value.trim()) clearResults();
});

searchInput.addEventListener('keydown', e => {
  if (e.key === 'Enter') runSearch(searchInput.value.trim());
});

askBtn.addEventListener('click', () => {
  runSearch(searchInput.value.trim());
});

/** Hybrid retrieval over every indexed PDF: dense + BM25 fused with RRF. Used by the UI and by the MCP bridge. */
async function retrieve(query: string, k: number): Promise<StoredChunk[]> {
  const [queryEmb] = await embedTexts([query]);

  // gather all chunks + embeddings across pdfs
  const allChunks: StoredChunk[]  = [];
  const allEmbs:   number[][]     = [];
  for (const entry of pdfs.values()) {
    allChunks.push(...entry.chunks);
    allEmbs.push(...entry.embeddings);
  }
  if (allChunks.length === 0) return [];

  // BM25 via Orama (rebuilt each search — fast for 100s of docs)
  const db = await create({ schema: { text: 'string', idx: 'number' } });
  await insertMultiple(db, allChunks.map((c, i) => ({ text: c.text, idx: i })));
  const bm25Res = await search(db, { term: query, properties: ['text'], limit: Math.max(200, 3 * k), threshold: 1 });
  const bm25Rank = new Map<number, number>();
  bm25Res.hits.forEach((h, rank) => bm25Rank.set((h.document as { idx: number }).idx, rank));

  // dense cosine scores
  const sims = allEmbs.map(emb => dot(emb, queryEmb));
  const pool  = Math.max(50, 3 * k);
  const denseRanked = argsort(sims, true).slice(0, pool);
  const denseRank   = new Map<number, number>();
  denseRanked.forEach((idx, rank) => denseRank.set(idx, rank));

  return rrf(denseRank, bm25Rank, k).map(idx => allChunks[idx]);
}

async function runSearch(query: string) {
  if (!query) return;
  if (pdfs.size === 0) {
    setHint(pendingPdfs.size > 0 ? 'Still indexing — try again in a moment.' : 'Add a PDF first.');
    return;
  }
  const k = parseInt(resultCount.value, 10);

  setHint('Searching…');
  let topK: StoredChunk[];
  try {
    topK = await retrieve(query, k);
  } catch (err) {
    console.error(err);
    setHint('Search failed — check console for details.');
    return;
  }
  if (topK.length === 0) { setHint('Add a PDF first.'); return; }

  applyResults(topK);
  setHint(`${topK.length} result${topK.length !== 1 ? 's' : ''} · click any page to open`);
}

function applyResults(results: StoredChunk[]) {
  clearResults();
  library.classList.add('has-results');

  // group results by "pdf::page"
  const matchedKeys = new Map<string, StoredChunk[]>();
  const matchedPdfs = new Set<string>();
  for (const c of results) {
    const key = `${c.pdf}::${c.page}`;
    if (!matchedKeys.has(key)) matchedKeys.set(key, []);
    matchedKeys.get(key)!.push(c);
    matchedPdfs.add(c.pdf);
  }

  for (const [, entry] of pdfs) {
    if (!matchedPdfs.has(entry.name)) {
      entry.colEl.style.display = 'none';
      continue;
    }

    let firstMatch: HTMLElement | null = null;

    for (const [i, card] of entry.pageEls.entries()) {
      const pageNum  = i + 1;
      const chunks   = matchedKeys.get(`${entry.name}::${pageNum}`);
      if (chunks) {
        card.classList.add('matched');
        if (!firstMatch) firstMatch = card;
        const canvas = card.querySelector('canvas') as HTMLCanvasElement | null;
        if (canvas) {
          for (const chunk of chunks) highlightChunk(canvas, entry.doc, pageNum, chunk.text);
        }
      } else {
        card.classList.add('collapsed');
      }
    }

    firstMatch?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
}

function clearResults() {
  library.classList.remove('has-results');
  for (const entry of pdfs.values()) {
    entry.colEl.style.display = '';
    for (const [i, card] of entry.pageEls.entries()) {
      card.classList.remove('matched', 'collapsed');
      const canvas = card.querySelector('canvas');
      if (canvas) {
        renderPage(entry.doc, i + 1).then(fresh => card.replaceChild(fresh, canvas));
      }
    }
  }
}

// ── DOM builders ──────────────────────────────────────────────────────────────
function buildColumn(name: string) {
  const colEl = document.createElement('div');
  colEl.className = 'pdf-col';

  const headerEl = document.createElement('div');
  headerEl.className = 'pdf-col-header';
  headerEl.innerHTML = `<span>Loading…</span>`;
  colEl.appendChild(headerEl);

  const barWrap = document.createElement('div');
  barWrap.className = 'index-bar';
  const barEl = document.createElement('div');
  barEl.className = 'index-bar-fill';
  barEl.style.width = '0%';
  barWrap.appendChild(barEl);
  colEl.appendChild(barWrap);

  const pagesEl = document.createElement('div');
  pagesEl.className = 'pdf-col-pages';
  colEl.appendChild(pagesEl);

  const footerEl = document.createElement('div');
  footerEl.className = 'pdf-col-footer';
  const nameSpan = document.createElement('span');
  nameSpan.textContent = name;
  footerEl.appendChild(nameSpan);
  colEl.appendChild(footerEl);

  return { colEl, headerEl, barEl, pagesEl, footerEl };
}

function buildLoadingCard(page: number): HTMLElement {
  const card = document.createElement('div');
  card.className = 'page-card loading';
  card.dataset['page'] = String(page);
  const spinner = document.createElement('div');
  spinner.className = 'spinner';
  card.appendChild(spinner);
  return card;
}

// ── helpers ───────────────────────────────────────────────────────────────────
function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function argsort(arr: number[], desc = false): number[] {
  return Array.from({ length: arr.length }, (_, i) => i)
    .sort((a, b) => desc ? arr[b] - arr[a] : arr[a] - arr[b]);
}

function setHint(msg: string) {
  searchHint.textContent = msg;
}

// ── upload wiring ─────────────────────────────────────────────────────────────
uploadBtn.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', () => {
  const files = Array.from(fileInput.files ?? []);
  fileInput.value = '';
  files.forEach(f => ingestPDF(f));
});

// ── drop zone (empty state click target) ─────────────────────────────────────
const dropZone      = document.getElementById('drop-zone')!;
const dropOverlay   = document.getElementById('drop-overlay')!;
const dropZoneBrowse = document.getElementById('drop-zone-browse')!;

dropZone.addEventListener('click', () => fileInput.click());
dropZoneBrowse.addEventListener('click', e => { e.stopPropagation(); fileInput.click(); });

// ── global drag-and-drop (whole page, PDFs only) ──────────────────────────────
let dragCounter = 0;

function isPdfDrag(dt: DataTransfer | null): boolean {
  if (!dt) return false;
  if (dt.items.length === 0) return true; // can't inspect type mid-drag in some browsers
  return Array.from(dt.items).some(
    item => item.kind === 'file' && (item.type === 'application/pdf' || item.type === '')
  );
}

document.addEventListener('dragenter', e => {
  if (!isPdfDrag(e.dataTransfer)) return;
  e.preventDefault();
  dragCounter++;
  if (dragCounter === 1) {
    dropOverlay.removeAttribute('hidden');
    dropZone.classList.add('drag-over');
  }
});

document.addEventListener('dragleave', () => {
  dragCounter = Math.max(0, dragCounter - 1);
  if (dragCounter === 0) {
    dropOverlay.setAttribute('hidden', '');
    dropZone.classList.remove('drag-over');
  }
});

document.addEventListener('dragover', e => {
  if (!isPdfDrag(e.dataTransfer)) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});

document.addEventListener('drop', e => {
  e.preventDefault();
  dragCounter = 0;
  dropOverlay.setAttribute('hidden', '');
  dropZone.classList.remove('drag-over');

  const files = Array.from(e.dataTransfer?.files ?? []);
  const pdfsOnly = files.filter(f => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
  const rejected = files.length - pdfsOnly.length;

  if (pdfsOnly.length === 0) {
    if (rejected > 0) setHint('Only PDF files can be added.');
    return;
  }
  if (rejected > 0) {
    setHint(`${rejected} non-PDF file${rejected > 1 ? 's' : ''} skipped — only PDFs are supported.`);
  }
  pdfsOnly.forEach(f => ingestPDF(f));
});

// ── pdf viewer ────────────────────────────────────────────────────────────────
function openPdfViewer(blobUrl: string, page: number) {
  pdfViewerFrame.src = `${blobUrl}#page=${page}`;
  pdfViewerBackdrop.removeAttribute('hidden');
}

function closePdfViewer() {
  pdfViewerBackdrop.setAttribute('hidden', '');
  pdfViewerFrame.src = '';
}

pdfViewerClose.addEventListener('click', closePdfViewer);
pdfViewerBackdrop.addEventListener('click', e => {
  if (e.target === pdfViewerBackdrop) closePdfViewer();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closePdfViewer();
});

// ── center-column pop ─────────────────────────────────────────────────────────
const colObserver = new IntersectionObserver(
  entries => {
    for (const e of entries) {
      e.target.classList.toggle('col-active', e.isIntersecting);
    }
  },
  { root: library, rootMargin: '0px -34% 0px -34%', threshold: 0 },
);

function observeColumn(colEl: HTMLElement) {
  colObserver.observe(colEl);
}

function removePdf(key: string) {
  const entry = pdfs.get(key);
  if (!entry) return;
  pdfs.delete(key);
  URL.revokeObjectURL(entry.blobUrl);
  dbDeleteDocument(key).catch(err => console.warn('Storage delete failed:', err));
  totalPdfs--;
  readyPdfs--;
  totalPages -= entry.doc.numPages;
  colObserver.unobserve(entry.colEl);
  if (library.contains(entry.colEl)) library.removeChild(entry.colEl);
  clearResults();
  updatePdfCount();
  if (pdfs.size === 0 && pendingPdfs.size === 0) emptyState.style.display = '';
}

// ── service worker (offline support) ─────────────────────────────────────────
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker
    .register(`${import.meta.env.BASE_URL}sw.js`)
    .catch(err => console.warn('Service worker registration failed:', err));
}

// ── Claude (MCP) bridge ───────────────────────────────────────────────────────
const claudeChip = document.getElementById('claude-chip') as HTMLButtonElement;

const CHIP_LABEL: Record<BridgeStatus, string> = {
  off:        'Bridge: off',
  connecting: 'Bridge: …',
  connected:  'Bridge: on',
};

const CHIP_TOOLTIP: Record<BridgeStatus, string> = {
  off:        'No bridge detected — run `npx pagehound` then click to retry',
  connecting: 'Connecting to bridge…',
  connected:  'Bridge connected — AI agents (Claude, Codex, etc.) can search your PDFs via MCP. Click to disconnect.',
};

async function buildClaudeMdBlock(projectId: string): Promise<string> {
  const ctx = await dbGetProjectContext(projectId);
  const archItem = ctx.items.find(i => i.type === 'architecture');

  const lines: string[] = [`## PageHound memory · ${projectId}`];
  if (archItem) lines.push(`Stack: ${archItem.text}`);
  if (ctx.summary) lines.push(...ctx.summary.split('\n').filter(Boolean));

  lines.push(
    '',
    '### When to drill',
    '- Starting a task → get_project_context()',
    '- Before a design choice → get_project_context("decision")',
    '- Touching architecture → get_project_context("architecture")',
    '- Memory has relations (conflicts, superseded decisions, linked details) → get_related_memories(id) to traverse the graph',
    '- Need the value at a specific point in time → get_memory_history(id) to replay the full change sequence',
    '',
    '### When to write',
    'ADD    → decision, completed plan, new constraint discovered',
    'UPDATE → (a) memory is factually wrong OR (b) a value/decision changed over time — use update_memory (not store) so the history chain is preserved; get_memory_history replays the full sequence',
    'LINK   → after storing: two memories in direct conflict → relate_memories(CONTRADICTS); newer replaces older → relate_memories(SUPERSEDES); detail belongs to a broader entry → relate_memories(PART_OF)',
    'CLEAN  → tool/library fully abandoned or replaced → delete_memory(old id), then store_memory(replacement)',
    'NOOP   → already captured accurately',
    'BEFORE storing → call search_memory() first to avoid duplicates',
  );

  return lines.join('\n') + '\n';
}

async function retrieveMemories(query: string, k: number): Promise<MemoryEntry[]> {
  if (daemonMode) {
    const hits = await daemonSearchMemory(query, k);
    return hits.map(h => ({ id: h.id, text: h.text, vector: [], tags: h.tags, createdAt: Date.now() }));
  }
  const [queryEmb] = await embedTexts([query]);
  const all = [...memories.values()].filter(m =>
    !activeProjectId || m.projectId === activeProjectId || !m.projectId,
  );
  if (!all.length) return [];
  const sims = all.map(m => dot(m.vector, queryEmb));
  return argsort(sims, true).slice(0, k).map(i => all[i]);
}

const mcp = createMcpBridge(
  // handlers:
  {
    async search(query, k) {
      if (pdfs.size === 0) {
        throw new Error(pendingPdfs.size > 0
          ? 'PDFs are still being indexed in the browser tab — try again in a moment.'
          : 'No PDFs are loaded. Ask the user to drop PDFs into the app.');
      }
      const hits = await retrieve(query, k);
      applyResults(hits);
      setHint(`AI searched: "${query}" · ${hits.length} passages`);
      return hits.map((c, i) => ({ rank: i + 1, file: c.pdf, page: c.page, text: c.text }));
    },
    list() {
      return {
        indexing: pendingPdfs.size,
        documents: [...pdfs.values()].map(e => ({
          file: e.name, pages: e.doc.numPages, passages: e.chunks.length,
        })),
      };
    },
    async storeMemory(text, tags, agent, type) {
      const projectId    = activeProjectId ?? undefined;
      const resolvedType = type ?? 'fact';
      if (daemonMode) {
        const result = await daemonStoreMemory(text, tags, resolvedType, projectId ?? null);
        memories.set(result.id, { id: result.id, text, vector: [], tags, createdAt: Date.now(), projectId });
        setHint('Memory saved.');
        return result;
      }
      const [vector] = await embedTexts([text]);
      const id = crypto.randomUUID();
      const entry: MemoryEntry = { id, text, vector, tags, createdAt: Date.now(), projectId };
      await dbSaveMemory(id, text, vector, tags, { agent, projectId, type: resolvedType });
      memories.set(id, entry);
      setHint(`Memory saved.`);

      const existing = await dbGetMemoriesByProjectAndType(projectId ?? null, resolvedType, id);
      const response: Record<string, unknown> = {
        id, text, tags, type: resolvedType, projectId: projectId ?? null,
      };
      if (existing.length > 0) {
        response['existingOfSameType'] = existing.map(m => ({
          id:        m.id,
          text:      m.text.slice(0, 120),
          createdAt: new Date(m.createdAt).toISOString(),
        }));
        response['hint'] =
          `Found ${existing.length} existing ${resolvedType} memor${existing.length === 1 ? 'y' : 'ies'} in this project. ` +
          `If this supersedes one of them, call relate_memories("${id}", oldId, "SUPERSEDES") and optionally delete_memory(oldId).`;
      }
      return response;
    },
    async searchMemory(query, k) {
      const hits = await retrieveMemories(query, k);
      return hits.map((m, i) => ({ rank: i + 1, id: m.id, text: m.text, tags: m.tags }));
    },
    async listMemories() {
      if (daemonMode) return daemonListMemories();
      return [...memories.values()]
        .filter(m => !activeProjectId || m.projectId === activeProjectId || !m.projectId)
        .map(m => ({
          id: m.id,
          text: m.text.slice(0, 120),
          tags: m.tags,
          createdAt: new Date(m.createdAt).toISOString(),
          projectId: m.projectId ?? null,
        }));
    },
    async deleteMemory(id, agent) {
      if (daemonMode) {
        const result = await daemonDeleteMemory(id);
        memories.delete(id);
        return result;
      }
      const type = await dbGetMemoryType(id);
      const PROTECTED: string[] = ['lesson', 'architectural_decision'];
      if (type && PROTECTED.includes(type)) {
        throw new Error(
          `Cannot delete a "${type}" memory — these are permanent audit records. ` +
          (type === 'lesson'
            ? 'Add a new lesson instead.'
            : 'If this decision was reversed, store the new decision and call relate_memories(new_id, old_id, "SUPERSEDES").'),
        );
      }
      await dbSoftDeleteMemory(id, agent);
      memories.delete(id);
      return { deleted: id };
    },
    async getMemoryHistory(id) {
      if (daemonMode) return daemonGetMemoryHistory(id);
      const history = await dbGetMemoryHistory(id);
      if (!history.length) throw new Error(`Memory "${id}" not found.`);
      return history.map((v, i) => ({
        version:   history.length - i,
        id:        v.id,
        text:      v.text,
        tags:      v.tags,
        agent:     v.agent ?? 'unknown',
        isCurrent: v.isCurrent,
        createdAt: new Date(v.createdAt).toISOString(),
      }));
    },
    async updateMemory(oldId, text, tags, agent, type) {
      if (daemonMode) {
        const result = await daemonUpdateMemory(oldId, text, tags, type);
        memories.delete(oldId);
        memories.set(result.newId, { id: result.newId, text, vector: [], tags, createdAt: Date.now() });
        setHint('Memory updated.');
        return result;
      }
      const memType = await dbGetMemoryType(oldId);
      if (memType === 'lesson') {
        throw new Error(
          'Cannot update a "lesson" memory — lessons are immutable records. Add a new lesson instead.',
        );
      }
      const existing = memories.get(oldId);
      if (!existing) throw new Error(`Memory "${oldId}" not found.`);
      const [vector] = await embedTexts([text]);
      const newId = crypto.randomUUID();
      const projectId = existing.projectId ?? activeProjectId ?? undefined;
      await dbUpdateMemory(oldId, newId, text, vector, tags, { agent, projectId, type });
      memories.delete(oldId);
      memories.set(newId, { id: newId, text, vector, tags, createdAt: Date.now(), projectId });
      setHint(`Memory updated.`);
      return { oldId, newId, text, tags, type: type ?? 'fact' };
    },
    async relateMemories(fromId, toId, relationType, agent) {
      if (daemonMode) return daemonRelateMemories(fromId, toId, relationType);
      await dbRelateMemories(fromId, toId, relationType as RelationType, agent);
      return { from: fromId, to: toId, relation: relationType };
    },
    async getRelatedMemories(id) {
      if (daemonMode) return daemonGetRelatedMemories(id);
      const related = await dbGetRelatedMemories(id);
      return related.map(r => ({
        id:           r.id,
        text:         r.text,
        tags:         r.tags,
        relation:     r.relationType,
        direction:    r.direction,
        agent:        r.agent ?? 'unknown',
        createdAt:    new Date(r.createdAt).toISOString(),
      }));
    },
    async listProjects() {
      const projects = await dbListProjectsWithCounts();
      const active = activeProjectId;
      return projects.map(p => ({
        id:          p.id,
        name:        p.name,
        memoryCount: p.memoryCount,
        active:      p.id === active,
      }));
    },
    async setProject(id, name) {
      if (!id) {
        activeProjectId = null;
        try { localStorage.removeItem(PROJECT_PREF); } catch { /* ok */ }
        return { active: null };
      }
      if (name) await dbCreateProject(id, name);
      activeProjectId = id;
      try { localStorage.setItem(PROJECT_PREF, id); } catch { /* ok */ }
      const claudeMdBlock = await buildClaudeMdBlock(id);
      return { active: id, claudeMdBlock };
    },
    async getMemorySummary() {
      return daemonMode ? daemonGetMemorySummary() : dbGetMemorySummary();
    },
    async getProjectContext(projectId, type) {
      return daemonMode ? daemonGetProjectContext(projectId, type) : dbGetProjectContext(projectId, type);
    },
    async updateCurrentWork(projectId, text, agent) {
      if (daemonMode) {
        const result = await daemonStoreMemory(text, [], 'current', projectId);
        for (const [k, m] of memories) {
          if (m.projectId === projectId && (m as MemoryEntry & { type?: string }).type === 'current') memories.delete(k);
        }
        memories.set(result.id, { id: result.id, text, vector: [], tags: [], createdAt: Date.now(), projectId });
        setHint('Current work updated.');
        const claudeMdBlock = await buildClaudeMdBlock(projectId);
        return { id: result.id, projectId, text, claudeMdBlock };
      }
      const [vector] = await embedTexts([text]);
      const id = crypto.randomUUID();
      for (const [k, m] of memories) {
        if (m.projectId === projectId && (m as MemoryEntry & { type?: string }).type === 'current') {
          memories.delete(k);
        }
      }
      await dbSaveMemory(id, text, vector, [], { agent, projectId, type: 'current' });
      memories.set(id, { id, text, vector, tags: [], createdAt: Date.now(), projectId });
      setHint(`Current work updated.`);
      const claudeMdBlock = await buildClaudeMdBlock(projectId);
      return { id, projectId, text, claudeMdBlock };
    },
    async addPlanItem(projectId, text, agent) {
      if (daemonMode) {
        const result = await daemonStoreMemory(text, [], 'plan', projectId);
        memories.set(result.id, { id: result.id, text, vector: [], tags: [], createdAt: Date.now(), projectId });
        setHint('Plan item added.');
        return { id: result.id, projectId, text };
      }
      const [vector] = await embedTexts([text]);
      const id = crypto.randomUUID();
      await dbSaveMemory(id, text, vector, [], { agent, projectId, type: 'plan' });
      memories.set(id, { id, text, vector, tags: [], createdAt: Date.now(), projectId });
      setHint(`Plan item added.`);
      return { id, projectId, text };
    },
    async completePlanItem(id) {
      if (daemonMode) return daemonCompletePlanItem(id);
      await dbCompletePlanItem(id);
      return { id, completed: true };
    },
    readPage(file, page) {
      const entry = [...pdfs.values()].find(e => e.name === file);
      if (!entry) throw new Error(`No loaded PDF named "${file}". Use list_documents for exact names.`);
      if (!Number.isInteger(page) || page < 1 || page > entry.doc.numPages) {
        throw new Error(`"${file}" has pages 1-${entry.doc.numPages}.`);
      }
      // Scroll to and highlight the target page
      const pageEl = entry.pageEls[page - 1];
      if (pageEl) {
        pageEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        pageEl.classList.add('claude-reading');
        setTimeout(() => pageEl.classList.remove('claude-reading'), 2000);
      }
      setHint(`AI reading: ${file} p.${page}`);
      // Stitch overlapping chunks that start on this page
      let text = '';
      for (const c of entry.chunks) {
        if (c.page !== page) continue;
        text += (text ? ' ' : '') + (text ? c.text.split(' ').slice(CHUNK_OVERLAP).join(' ') : c.text);
      }
      if (!text) throw new Error(`No indexed text starts on page ${page} (blank or image-only page?).`);
      return { file, page, note: 'Text starting on this page; the last lines may run into the next page.', text };
    },
    onActivity(event) {
      activityLog.unshift(event);
      if (activityLog.length > 200) activityLog.length = 200;
      if (activeTab === 'activity' && drawerEl.getAttribute('hidden') === null) {
        renderActivityTab();
      } else {
        activityUnread++;
        activityBadge.textContent = String(activityUnread);
        activityBadge.removeAttribute('hidden');
      }
    },
  },
  status => {
    claudeChip.dataset['status'] = status;
    claudeChip.textContent = CHIP_LABEL[status];
    claudeChip.title = CHIP_TOOLTIP[status];
    if (status === 'connected') {
      activityTab.removeAttribute('hidden');
    } else {
      activityTab.setAttribute('hidden', '');
      if (activeTab === 'activity') {
        activeTab = 'docs';
        document.querySelectorAll('.drawer-tab').forEach(t => t.classList.remove('active'));
        document.querySelector('.drawer-tab[data-tab="docs"]')?.classList.add('active');
      }
      if (status === 'off') clearResults();
    }
  },
  // optional URL override — used by E2E tests to point at a test bridge port
  typeof (window as any).__bridgeWsUrl === 'string' ? (window as any).__bridgeWsUrl : undefined,
);
claudeChip.addEventListener('click', () => (mcp.enabled ? mcp.disable() : mcp.enable()));
claudeChip.title = CHIP_TOOLTIP.off;

// ── drawer ────────────────────────────────────────────────────────────────────
let activeTab: 'docs' | 'memories' | 'project' | 'trash' | 'snapshots' | 'activity' = 'docs';

const activityTab   = document.getElementById('activity-tab')!;
const activityBadge = document.getElementById('activity-badge')!;

mcp.enable(); // auto-probe on load — connects silently if bridge running

const activityLog: ActivityEvent[] = [];
let activityUnread = 0;
let activeProjectSubTab = 'plan';

function formatBytes(b: number): string {
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  return `${(b / 1024 / 1024).toFixed(1)} MB`;
}

function openDrawer() {
  drawerEl.removeAttribute('hidden');
  drawerBackdrop.removeAttribute('hidden');
  refreshDrawer();
}

function closeDrawer() {
  drawerEl.setAttribute('hidden', '');
  drawerBackdrop.setAttribute('hidden', '');
}

async function refreshDrawer() {
  const [{ usedBytes, quotaBytes }, deleted] = await Promise.all([
    dbStorageStats(),
    dbGetDeletedMemories(),
  ]);
  storageUsed.textContent  = formatBytes(usedBytes);
  storageQuota.textContent = quotaBytes > 0 ? formatBytes(quotaBytes) : '–';
  const pct = quotaBytes > 0 ? Math.min((usedBytes / quotaBytes) * 100, 100) : 0;
  storageFill.style.width  = `${pct.toFixed(2)}%`;
  if (deleted.length > 0) {
    trashBadge.textContent = String(deleted.length);
    trashBadge.removeAttribute('hidden');
  } else {
    trashBadge.setAttribute('hidden', '');
  }
  if (activeTab === 'docs') renderDocsTab();
  else if (activeTab === 'memories') renderMemoriesTab();
  else if (activeTab === 'trash') renderTrashTab();
  else if (activeTab === 'snapshots') renderSnapshotsTab();
  else if (activeTab === 'activity') renderActivityTab();
  else renderProjectTab();
}

const TOOL_ICON: Record<string, string> = {
  search_documents: '🔍', list_documents: '📋', read_page: '📄', ingest_document: '📥',
  store_memory: '💾', search_memory: '🔍', list_memories: '📋', delete_memory: '🗑',
  update_memory: '✏️', get_memory_history: '📜', get_memory_summary: '📊',
  relate_memories: '🔗', get_related_memories: '🔗',
  list_projects: '📁', set_project: '📁', get_project_context: '📁',
  update_current_work: '✏️', add_plan_item: '➕', complete_plan_item: '✅',
};

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function renderActivityTab() {
  activityUnread = 0;
  activityBadge.setAttribute('hidden', '');
  if (activityLog.length === 0) {
    drawerBody.innerHTML = '<p class="drawer-empty">No agent activity yet this session.</p>';
    return;
  }
  drawerBody.innerHTML = '';
  for (const ev of activityLog) {
    const item = document.createElement('div');
    item.className = 'activity-item';
    const icon = TOOL_ICON[ev.tool] ?? '⚙️';
    item.innerHTML = `
      <div class="activity-row">
        <span class="activity-tool">${icon} ${ev.tool}</span>
        <span class="activity-time">${formatTime(ev.timestamp)}</span>
      </div>
      <div class="activity-summary">${ev.summary ? escHtml(ev.summary) : ''}</div>
      <div class="activity-agent">${escHtml(ev.agent)}</div>
    `;
    drawerBody.appendChild(item);
  }
}

function escHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function renderDocsTab() {
  if (pdfs.size === 0) {
    drawerBody.innerHTML = '<p class="drawer-empty">No documents loaded.</p>';
    return;
  }
  drawerBody.innerHTML = '';
  for (const [key, entry] of pdfs) {
    const item = document.createElement('div');
    item.className = 'drawer-item';

    const thumb = document.createElement('div');
    thumb.className = 'drawer-thumb';
    thumb.innerHTML = '<span class="drawer-thumb-placeholder">📄</span>';

    item.appendChild(thumb);
    item.innerHTML += `
      <div class="drawer-item-info">
        <div class="drawer-item-name" title="${entry.name}">${entry.name}</div>
        <div class="drawer-item-meta">${entry.doc.numPages} pages · ${entry.chunks.length} passages</div>
      </div>
      <button class="drawer-item-delete" title="Remove">✕</button>
    `;
    // Re-attach thumb (innerHTML += replaces it)
    item.prepend(thumb);

    item.querySelector('.drawer-item-delete')!.addEventListener('click', () => {
      removePdf(key);
      refreshDrawer();
    });
    drawerBody.appendChild(item);

    // Render page-1 thumbnail async
    entry.doc.getPage(1).then(page => {
      const scale = 0.25;
      const vp = page.getViewport({ scale });
      const canvas = document.createElement('canvas');
      canvas.width  = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      page.render({ canvasContext: ctx, viewport: vp, canvas }).promise.then(() => {
        thumb.innerHTML = '';
        thumb.appendChild(canvas);
      });
    }).catch(() => { /* thumbnail optional */ });
  }
}

async function refreshMemoriesFromDaemon() {
  if (!daemonMode) return;
  const mems = await daemonListMemories();
  memories.clear();
  for (const m of mems) {
    memories.set(m.id, {
      id: m.id, text: m.text, vector: [], tags: m.tags,
      createdAt: new Date(m.createdAt).getTime(), projectId: m.projectId,
    });
  }
}

async function renderMemoriesTab() {
  drawerBody.innerHTML = '';

  if (daemonMode) {
    await refreshMemoriesFromDaemon();
    const chip = document.createElement('div');
    chip.className = 'daemon-chip';
    chip.textContent = '⬡ Unified — connected to local daemon';
    chip.title = 'All Claude sessions share this memory store via the PageHound desktop app.';
    drawerBody.appendChild(chip);
  }

  // project filter selector
  const projects = daemonMode
    ? (await daemonListProjects()).map(p => ({ id: p.id, name: p.name, createdAt: 0, memoryCount: p.memoryCount }))
    : await dbListProjectsWithCounts();
  if (projects.length > 0) {
    const sel = document.createElement('select');
    sel.className = 'drawer-project-select';
    const allOpt = document.createElement('option');
    allOpt.value = '';
    allOpt.textContent = 'All projects';
    if (!activeProjectId) allOpt.selected = true;
    sel.appendChild(allOpt);
    for (const p of projects) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = `${p.name} (${p.memoryCount})`;
      if (p.id === activeProjectId) opt.selected = true;
      sel.appendChild(opt);
    }
    sel.addEventListener('change', () => {
      activeProjectId = sel.value || null;
      try {
        if (activeProjectId) localStorage.setItem(PROJECT_PREF, activeProjectId);
        else localStorage.removeItem(PROJECT_PREF);
      } catch { /* ok */ }
      renderMemoriesTab();
    });
    drawerBody.appendChild(sel);
  }

  const visible = [...memories.values()].filter(
    m => !activeProjectId || m.projectId === activeProjectId,
  );
  if (visible.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'drawer-empty';
    empty.textContent = memories.size === 0
      ? 'No memories stored yet.\nAsk your AI agent (Claude, Codex…) to remember something.'
      : 'No memories in this project.';
    drawerBody.appendChild(empty);
    return;
  }
  for (const mem of visible) {
    const id = mem.id;
    const item = document.createElement('div');
    item.className = 'drawer-item';
    const preview = mem.text.length > 90 ? mem.text.slice(0, 90) + '…' : mem.text;
    const date = new Date(mem.createdAt).toLocaleDateString();
    const projectBadge = (!activeProjectId && mem.projectId)
      ? ` · <span class="memory-project-badge">${mem.projectId}</span>` : '';
    item.innerHTML = `
      <div class="drawer-item-info">
        <div class="drawer-item-name">${preview}</div>
        <div class="drawer-item-meta">${date}${mem.tags.length ? ' · ' + mem.tags.join(', ') : ''}${projectBadge}</div>
      </div>
      <button class="drawer-item-delete" title="Delete">✕</button>
    `;
    item.querySelector('.drawer-item-delete')!.addEventListener('click', async () => {
      if (daemonMode) await daemonDeleteMemory(id);
      else await dbSoftDeleteMemory(id, 'user');
      memories.delete(id);
      refreshDrawer();
    });
    drawerBody.appendChild(item);
  }
}

async function renderTrashTab() {
  drawerBody.innerHTML = '<p class="drawer-empty">Loading…</p>';

  type TrashEntry = { id: string; text: string; tags: string[]; deletedAt: number | string; deletedBy?: string | null };
  let deleted: TrashEntry[] = [];
  if (daemonMode) {
    const rows = await daemonListTrash();
    deleted = rows.map(r => ({ ...r, deletedAt: new Date(r.deletedAt).getTime() }));
  } else {
    deleted = await dbGetDeletedMemories();
  }

  if (deleted.length === 0) {
    drawerBody.innerHTML = '<p class="drawer-empty">Trash is empty.<br><small style="color:var(--text-muted)">Deleted memories are kept for 30 days.</small></p>';
    return;
  }
  drawerBody.innerHTML = '';

  const note = document.createElement('p');
  note.className = 'drawer-trash-note';
  note.textContent = 'Deleted memories are kept for 30 days, then permanently removed.';
  drawerBody.appendChild(note);

  for (const mem of deleted) {
    const item = document.createElement('div');
    item.className = 'drawer-item';
    const preview = mem.text.length > 90 ? mem.text.slice(0, 90) + '…' : mem.text;
    const deletedDate = new Date(Number(mem.deletedAt)).toLocaleDateString();
    const by = mem.deletedBy ? ` by ${mem.deletedBy}` : '';
    item.innerHTML = `
      <div class="drawer-item-info">
        <div class="drawer-item-name">${preview}</div>
        <div class="drawer-item-meta">${mem.tags.length ? mem.tags.join(', ') + ' · ' : ''}deleted ${deletedDate}${by}</div>
      </div>
      <button class="drawer-item-restore" title="Restore">Restore</button>
    `;
    item.querySelector('.drawer-item-restore')!.addEventListener('click', async () => {
      if (daemonMode) {
        await daemonRestoreMemory(mem.id);
        await refreshMemoriesFromDaemon();
      } else {
        await dbRestoreDeletedMemory(mem.id);
        const restored = (await dbLoadAllMemories()).find(m => m.id === mem.id);
        if (restored) memories.set(restored.id, restored);
      }
      refreshDrawer();
    });
    drawerBody.appendChild(item);
  }
}

function relativeTime(ts: number): string {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60_000);
  if (mins < 1)  return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24)  return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days === 1) return 'yesterday';
  if (days < 7)  return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

function snapSection(title: string): HTMLElement {
  const h = document.createElement('div');
  h.className = 'snap-section-header';
  h.textContent = title;
  return h;
}

async function renderSnapshotsTab() {
  drawerBody.innerHTML = '<p class="drawer-empty">Loading…</p>';

  type SnapEntry = { id?: string; fname?: string; label: string; savedAt: number; memoryCount: number; size?: number };
  let list: SnapEntry[] = [];
  if (daemonMode) {
    list = await daemonListSnapshots();
  } else {
    list = await dbListSnapshots();
  }

  if (list.length === 0) {
    drawerBody.innerHTML = '<p class="drawer-empty">No snapshots yet.<br>Created automatically once daily and before bulk operations.</p>';
    if (daemonMode) {
      const btn = document.createElement('button');
      btn.className = 'demo-btn';
      btn.textContent = 'Take snapshot now';
      btn.addEventListener('click', async () => {
        btn.disabled = true; btn.textContent = 'Saving…';
        await daemonCreateSnapshot('manual');
        refreshDrawer();
      });
      drawerBody.appendChild(btn);
    }
    return;
  }
  drawerBody.innerHTML = '';

  if (daemonMode) {
    const btn = document.createElement('button');
    btn.className = 'demo-btn';
    btn.style.marginBottom = '8px';
    btn.textContent = 'Take snapshot now';
    btn.addEventListener('click', async () => {
      btn.disabled = true; btn.textContent = 'Saving…';
      await daemonCreateSnapshot('manual');
      refreshDrawer();
    });
    drawerBody.appendChild(btn);
  }

  const todayStr     = new Date().toDateString();
  const yesterdayStr = new Date(Date.now() - 86_400_000).toDateString();
  const groups = { today: [] as SnapEntry[], yesterday: [] as SnapEntry[], older: [] as SnapEntry[] };
  for (const s of list) {
    const d = new Date(s.savedAt).toDateString();
    if (d === todayStr)          groups.today.push(s);
    else if (d === yesterdayStr) groups.yesterday.push(s);
    else                         groups.older.push(s);
  }

  const renderGroup = (title: string, items: SnapEntry[]) => {
    if (!items.length) return;
    drawerBody.appendChild(snapSection(title));
    for (const snap of items) {
      const isAuto    = snap.label === 'startup' || snap.label === 'daily';
      const badgeCls  = isAuto ? 'snap-badge-auto' : snap.label.startsWith('before') ? 'snap-badge-trigger' : 'snap-badge-manual';
      const badgeText = isAuto ? 'auto' : snap.label.startsWith('before') ? 'triggered' : 'manual';
      const labelStr  = snap.label.replace(/-/g, ' ');
      const countStr  = snap.memoryCount > 0 ? `${snap.memoryCount} memor${snap.memoryCount === 1 ? 'y' : 'ies'}` : 'empty';
      const sizeStr   = snap.size ? ` · ${(snap.size / 1024).toFixed(0)} KB` : '';

      const item = document.createElement('div');
      item.className = 'drawer-item';
      item.innerHTML = `
        <div class="drawer-item-info">
          <div class="drawer-item-name snap-label">
            ${labelStr}
            <span class="snap-badge ${badgeCls}">${badgeText}</span>
          </div>
          <div class="drawer-item-meta">${relativeTime(snap.savedAt)} · ${countStr}${sizeStr}</div>
        </div>
        <div class="drawer-item-actions">
          <button class="snap-download" title="Download">↓</button>
          <button class="drawer-item-delete snap-delete" title="Delete snapshot">✕</button>
        </div>
      `;
      item.querySelector('.snap-download')!.addEventListener('click', () => {
        if (daemonMode && snap.id) {
          const a = document.createElement('a');
          a.href = daemonSnapshotDownloadUrl(snap.id);
          a.download = `${snap.id}.sqlite`;
          a.click();
        } else if (snap.fname) {
          dbDownloadSnapshot(snap.fname).catch(err => console.error('Download failed:', err));
        }
      });
      item.querySelector('.snap-delete')!.addEventListener('click', async () => {
        if (daemonMode && snap.id) await daemonDeleteSnapshot(snap.id);
        else if (snap.fname)       await dbDeleteSnapshot(snap.fname);
        refreshDrawer();
      });
      drawerBody.appendChild(item);
    }
  };

  renderGroup('Today', groups.today);
  renderGroup('Yesterday', groups.yesterday);
  renderGroup('Earlier', groups.older);
}

// ── Mermaid loader (CDN, once) ────────────────────────────────────────────────
interface MermaidApi { initialize(opts: Record<string, unknown>): void; render(id: string, def: string): Promise<{ svg: string }>; }
declare global { interface Window { mermaid?: MermaidApi; } }
let mermaidLoading: Promise<MermaidApi> | null = null;
function loadMermaid(): Promise<MermaidApi> {
  if (!mermaidLoading) {
    mermaidLoading = new Promise(resolve => {
      if (window.mermaid) { resolve(window.mermaid); return; }
      const s = document.createElement('script');
      s.src = 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js';
      s.onload = () => {
        window.mermaid!.initialize({ startOnLoad: false, theme: 'dark' });
        resolve(window.mermaid!);
      };
      document.head.appendChild(s);
    });
  }
  return mermaidLoading;
}

// ── project tab ───────────────────────────────────────────────────────────────
async function renderProjectTab() {
  drawerBody.innerHTML = '';
  if (!activeProjectId) {
    const wrap = document.createElement('div');
    wrap.className = 'project-empty-state';
    wrap.innerHTML = '<p class="drawer-empty">No project selected.<br>Use <strong>set_project</strong> via your AI agent to activate one.</p>';
    const demoBtn = document.createElement('button');
    demoBtn.className = 'demo-btn';
    demoBtn.textContent = 'Load demo project';
    demoBtn.addEventListener('click', async () => {
      demoBtn.disabled = true;
      demoBtn.textContent = 'Loading…';
      try {
        const alreadyLoaded = await isDemoLoaded();
        if (!alreadyLoaded) await loadDemoProject();
        activeProjectId = DEMO_PROJECT_ID;
        try { localStorage.setItem(PROJECT_PREF, DEMO_PROJECT_ID); } catch { /* ok */ }
        await refreshDrawer();
      } catch (e) {
        demoBtn.disabled = false;
        demoBtn.textContent = 'Load demo project';
        console.error('Demo load failed:', e);
      }
    });
    wrap.appendChild(demoBtn);
    drawerBody.appendChild(wrap);
    return;
  }

  drawerBody.innerHTML = '<p class="drawer-empty">Loading…</p>';
  const ctx = await dbGetProjectContext(activeProjectId);
  drawerBody.innerHTML = '';

  // Overview card
  const card = document.createElement('div');
  card.className = 'project-overview-card';
  const nowItem = ctx.items.find(i => i.type === 'current');
  const openPlans  = ctx.items.filter(i => i.type === 'plan' && !i.completedAt).length;
  const totalPlans = ctx.items.filter(i => i.type === 'plan').length;
  const countLine  = ctx.summary?.split('\n').pop() ?? '';
  const planLabel  = totalPlans > 0 ? `p(${openPlans}/${totalPlans})` : '';
  const otherCounts = countLine.replace(/p\(\d+\)/g, planLabel || '').replace(/\s*·\s*$/, '');
  card.innerHTML = `
    <div class="poc-id">${activeProjectId}</div>
    ${nowItem ? `<div class="poc-now">${nowItem.text}</div>` : ''}
    <div class="poc-counts">${otherCounts || countLine}</div>
  `;
  drawerBody.appendChild(card);

  // Sub-tabs
  const subtabs = document.createElement('div');
  subtabs.className = 'project-subtabs';
  const SUBTAB_TYPES = ['plan', 'decision', 'architecture', 'scope', 'lesson', 'constraint'] as const;
  for (const st of SUBTAB_TYPES) {
    const btn = document.createElement('button');
    btn.className = 'project-subtab' + (activeProjectSubTab === st ? ' active' : '');
    btn.textContent = st.charAt(0).toUpperCase() + st.slice(1);
    btn.addEventListener('click', () => {
      activeProjectSubTab = st;
      subtabs.querySelectorAll('.project-subtab').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      content.innerHTML = '';
      renderProjectSubTab(content, activeProjectId!, st);
    });
    subtabs.appendChild(btn);
  }
  drawerBody.appendChild(subtabs);

  const content = document.createElement('div');
  content.className = 'project-content';
  drawerBody.appendChild(content);

  renderProjectSubTab(content, activeProjectId, activeProjectSubTab);
}

async function renderProjectSubTab(container: HTMLElement, projectId: string, type: string) {
  container.innerHTML = '<p class="drawer-empty">Loading…</p>';
  if (type === 'plan')       { await renderPlansContent(container, projectId); return; }
  if (type === 'decision')   { await renderDecisionsContent(container, projectId); return; }
  if (type === 'lesson')     { await renderLessonsContent(container, projectId); return; }
  if (type === 'constraint') { await renderConstraintsContent(container, projectId); return; }
  if (type === 'scope')      { await renderScopeContent(container, projectId); return; }
  await renderTypeContent(container, projectId, type);
}

async function renderPlansContent(container: HTMLElement, projectId: string) {
  const ctx = await dbGetProjectContext(projectId, 'plan');
  container.innerHTML = '';
  if (!ctx.items.length) {
    container.innerHTML = '<p class="drawer-empty">No plan items yet.</p>';
    return;
  }
  const list = document.createElement('div');
  list.className = 'plan-list';
  // Open items first, then completed
  const sorted = [...ctx.items].sort((a, b) => {
    if (!!a.completedAt === !!b.completedAt) return a.createdAt - b.createdAt;
    return a.completedAt ? 1 : -1;
  });
  for (const item of sorted) {
    const div = document.createElement('div');
    div.className = 'plan-item' + (item.completedAt ? ' completed' : '');
    const check = document.createElement('button');
    check.className = 'plan-check';
    check.textContent = item.completedAt ? '✓' : '○';
    check.title = item.completedAt ? 'Completed' : 'Mark complete';
    if (!item.completedAt) {
      check.addEventListener('click', async () => {
        check.disabled = true;
        await dbCompletePlanItem(item.id);
        await renderPlansContent(container, projectId);
      });
    }
    const text = document.createElement('span');
    text.className = 'plan-text';
    text.textContent = item.text;
    div.appendChild(check);
    div.appendChild(text);
    if (item.completedAt) {
      const date = document.createElement('span');
      date.className = 'plan-date';
      date.textContent = relativeTime(item.completedAt);
      div.appendChild(date);
    }
    list.appendChild(div);
  }
  container.appendChild(list);
}

async function renderDecisionsContent(container: HTMLElement, projectId: string) {
  const ctx = await dbGetProjectContext(projectId, 'decision');
  container.innerHTML = '';
  if (!ctx.items.length) {
    container.innerHTML = '<p class="drawer-empty">No decisions recorded yet.</p>';
    return;
  }

  // Fetch all relations in parallel to find SUPERSEDES edges
  const relationsMap = new Map<string, Awaited<ReturnType<typeof dbGetRelatedMemories>>>();
  await Promise.all(ctx.items.map(async item => {
    const rels = await dbGetRelatedMemories(item.id);
    if (rels.length) relationsMap.set(item.id, rels);
  }));

  // Build set of IDs that have been superseded by another decision in this project
  const supersededIds = new Set<string>();
  for (const rels of relationsMap.values()) {
    for (const r of rels) {
      if (r.relationType === 'SUPERSEDES' && r.direction === 'outgoing') {
        supersededIds.add(r.id);
      }
    }
  }

  const timeline = document.createElement('div');
  timeline.className = 'decision-timeline';
  for (const item of ctx.items) {
    const isSuperseded = supersededIds.has(item.id);
    const div = document.createElement('div');
    div.className = 'decision-item' + (isSuperseded ? ' superseded' : '');
    const dot = document.createElement('div');
    dot.className = 'decision-dot';
    const body = document.createElement('div');
    body.className = 'decision-body';
    const text = document.createElement('div');
    text.className = 'decision-text';
    text.textContent = item.text;
    const meta = document.createElement('div');
    meta.className = 'decision-meta';
    meta.textContent = relativeTime(item.createdAt) + (item.tags.length ? ' · ' + item.tags.join(', ') : '');
    body.appendChild(text);
    body.appendChild(meta);
    // Chain links: show what this decision supersedes
    const rels = relationsMap.get(item.id) ?? [];
    const supersedes = rels.filter(r => r.relationType === 'SUPERSEDES' && r.direction === 'outgoing');
    for (const rel of supersedes) {
      const link = document.createElement('div');
      link.className = 'decision-chain-link';
      link.textContent = `↳ supersedes: ${rel.text.slice(0, 60)}${rel.text.length > 60 ? '…' : ''}`;
      body.appendChild(link);
    }
    div.appendChild(dot);
    div.appendChild(body);
    timeline.appendChild(div);
  }
  container.appendChild(timeline);

  // Mermaid graph toggle
  if (ctx.items.length > 1) {
    const toggle = document.createElement('button');
    toggle.className = 'graph-toggle';
    toggle.textContent = 'Show decision graph';
    let graphOpen = false;
    const graphContainer = document.createElement('div');
    graphContainer.className = 'graph-container';
    graphContainer.hidden = true;
    toggle.addEventListener('click', async () => {
      graphOpen = !graphOpen;
      toggle.textContent = graphOpen ? 'Hide graph' : 'Show decision graph';
      graphContainer.hidden = !graphOpen;
      if (graphOpen && !graphContainer.dataset['rendered']) {
        graphContainer.innerHTML = '<p class="drawer-empty">Loading Mermaid…</p>';
        try {
          const mermaid = await loadMermaid();
          let def = 'graph TD\n';
          for (const item of ctx.items) {
            const label = item.text.slice(0, 35).replace(/"/g, "'");
            def += `  ${item.shortId}["${label}"]\n`;
          }
          for (const [fromId, rels] of relationsMap) {
            const fromShort = fromId.slice(0, 8);
            for (const r of rels) {
              const toShort = r.id.slice(0, 8);
              if (ctx.items.find(i => i.id === r.id)) {
                def += `  ${fromShort} -->|${r.relationType}| ${toShort}\n`;
              }
            }
          }
          const id = 'ph-decision-graph-' + Date.now();
          const { svg } = await mermaid.render(id, def);
          graphContainer.innerHTML = svg;
          graphContainer.dataset['rendered'] = '1';
        } catch (e) {
          graphContainer.innerHTML = `<p class="drawer-empty">Graph failed: ${String(e)}</p>`;
        }
      }
    });
    container.appendChild(toggle);
    container.appendChild(graphContainer);
  }
}

async function renderScopeContent(container: HTMLElement, projectId: string) {
  const ctx = await dbGetProjectContext(projectId, 'scope');
  container.innerHTML = '';
  if (!ctx.items.length) {
    container.innerHTML = '<p class="drawer-empty">No scope entries yet.</p>';
    return;
  }
  for (const item of ctx.items) {
    // Try to parse two-column format: lines prefixed with + / ✓ / ✗ / -
    const lines = item.text.split('\n').map(l => l.trim()).filter(Boolean);
    const inLines  = lines.filter(l => /^[+✓]|^in:/i.test(l)).map(l => l.replace(/^[+✓]|^in:\s*/i, '').trim());
    const outLines = lines.filter(l => /^[-✗]|^out:/i.test(l)).map(l => l.replace(/^[-✗]|^out:\s*/i, '').trim());
    if (inLines.length || outLines.length) {
      const cols = document.createElement('div');
      cols.className = 'scope-columns';
      const inCol = document.createElement('div');
      inCol.className = 'scope-col';
      inCol.innerHTML = `<div class="scope-col-header scope-in">✓ In scope</div>` +
        inLines.map(l => `<div class="scope-item scope-in">${l}</div>`).join('');
      const outCol = document.createElement('div');
      outCol.className = 'scope-col';
      outCol.innerHTML = `<div class="scope-col-header scope-out">✗ Out of scope</div>` +
        outLines.map(l => `<div class="scope-item scope-out">${l}</div>`).join('');
      cols.appendChild(inCol);
      cols.appendChild(outCol);
      container.appendChild(cols);
    } else {
      const div = document.createElement('div');
      div.className = 'type-card';
      div.innerHTML = `
        <div class="type-card-text">${item.text}</div>
        <div class="type-card-meta">${relativeTime(item.createdAt)}${item.tags.length ? ' · ' + item.tags.join(', ') : ''}</div>
      `;
      container.appendChild(div);
    }
  }
}

async function renderTypeContent(container: HTMLElement, projectId: string, type: string) {
  const ctx = await dbGetProjectContext(projectId, type);
  container.innerHTML = '';
  if (!ctx.items.length) {
    container.innerHTML = `<p class="drawer-empty">No ${type} entries yet.</p>`;
    return;
  }
  for (const item of ctx.items) {
    const div = document.createElement('div');
    div.className = 'type-card';
    div.innerHTML = `
      <div class="type-card-text">${item.text}</div>
      <div class="type-card-meta">${relativeTime(item.createdAt)}${item.tags.length ? ' · ' + item.tags.join(', ') : ''}</div>
    `;
    container.appendChild(div);
  }
}

async function renderLessonsContent(container: HTMLElement, projectId: string) {
  const ctx = await dbGetProjectContext(projectId, 'lesson');
  container.innerHTML = '';
  if (!ctx.items.length) {
    container.innerHTML = '<p class="drawer-empty">No lessons recorded yet.</p>';
    return;
  }
  const list = document.createElement('div');
  list.className = 'lesson-list';
  ctx.items.forEach((item, i) => {
    const div = document.createElement('div');
    div.className = 'lesson-item';
    div.innerHTML = `
      <span class="lesson-num">${i + 1}</span>
      <span class="lesson-text">${item.text}</span>
    `;
    list.appendChild(div);
  });
  container.appendChild(list);
}

async function renderConstraintsContent(container: HTMLElement, projectId: string) {
  const ctx = await dbGetProjectContext(projectId, 'constraint');
  container.innerHTML = '';
  if (!ctx.items.length) {
    container.innerHTML = '<p class="drawer-empty">No constraints recorded yet.</p>';
    return;
  }
  for (const item of ctx.items) {
    const div = document.createElement('div');
    div.className = 'constraint-card';
    div.innerHTML = `
      <div class="type-card-text">${item.text}</div>
      <div class="type-card-meta">${relativeTime(item.createdAt)}${item.tags.length ? ' · ' + item.tags.join(', ') : ''}</div>
    `;
    container.appendChild(div);
  }
}

libraryBtn.addEventListener('click', openDrawer);
drawerClose.addEventListener('click', closeDrawer);
drawerBackdrop.addEventListener('click', closeDrawer);

document.querySelectorAll('.drawer-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.drawer-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    overflowBtn.classList.remove('active');
    activeTab = (tab as HTMLElement).dataset['tab'] as typeof activeTab;
    refreshDrawer();
  });
});

// Overflow ⋯ menu
overflowBtn.addEventListener('click', e => {
  e.stopPropagation();
  const hidden = overflowMenu.hasAttribute('hidden');
  if (hidden) overflowMenu.removeAttribute('hidden');
  else overflowMenu.setAttribute('hidden', '');
});

document.addEventListener('click', () => overflowMenu.setAttribute('hidden', ''));

overflowMenu.addEventListener('click', e => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>('.overflow-item');
  if (!btn) return;
  const action = btn.dataset['action'];
  overflowMenu.setAttribute('hidden', '');
  if (action === 'trash' || action === 'snapshots') {
    document.querySelectorAll('.drawer-tab').forEach(t => t.classList.remove('active'));
    overflowBtn.classList.add('active');
    activeTab = action;
    refreshDrawer();
  } else if (action === 'export') {
    dbExport().catch(err => { console.error('Export failed:', err); setHint('Export failed.'); });
  } else if (action === 'import') {
    importFileInput.click();
  }
});
importFileInput.addEventListener('change', async () => {
  const file = importFileInput.files?.[0];
  if (!file) return;
  importFileInput.value = '';
  try {
    const count = await dbImport(file);
    const allMems = await dbLoadAllMemories();
    memories.clear();
    for (const m of allMems) memories.set(m.id, m);
    setHint(`Imported ${count} memories.`);
    refreshDrawer();
  } catch (err) {
    console.error('Import failed:', err);
    setHint('Import failed — invalid backup file.');
  }
});

// ── IndexedDB restore ─────────────────────────────────────────────────────────
async function restorePdf(rec: Awaited<ReturnType<typeof dbLoadAllDocuments>>[number]) {
  const { key, name, bytes, chunks, embeddings } = rec;
  if (pdfs.has(key) || totalPages >= PAGE_CAP) return;

  totalPdfs++;
  updatePdfCount();
  emptyState.style.display = 'none';

  const col = buildColumn(name);
  library.insertBefore(col.colEl, libraryEnd);
  observeColumn(col.colEl);

  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  const doc     = await loadPDF(bytes.slice(0));
  const numPages = doc.numPages;

  if (totalPages + numPages > PAGE_CAP) {
    URL.revokeObjectURL(blobUrl);
    library.removeChild(col.colEl);
    totalPdfs--;
    updatePdfCount();
    return;
  }
  totalPages += numPages;

  col.pagesEl.addEventListener('touchstart', e => {
    if (e.touches.length === 2) { e.preventDefault(); openPdfViewer(blobUrl, 1); }
  }, { passive: false });

  const pageEls: HTMLElement[] = [];
  for (let p = 1; p <= numPages; p++) {
    const card = buildLoadingCard(p);
    col.pagesEl.appendChild(card);
    pageEls.push(card);
    renderPage(doc, p).then(canvas => {
      card.innerHTML = '';
      card.appendChild(canvas);
      const label = document.createElement('div');
      label.className = 'page-num';
      label.textContent = String(p);
      card.appendChild(label);
      card.classList.remove('loading');
    });
    card.addEventListener('click', () => {
      if (card.classList.contains('collapsed')) {
        card.classList.remove('collapsed');
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } else {
        openPdfViewer(blobUrl, p);
      }
    });
  }

  (col.barEl.parentElement as HTMLElement).style.display = 'none';
  readyPdfs++;
  updatePdfCount();

  pdfs.set(key, { name, doc, blobUrl, chunks: chunks as StoredChunk[], embeddings, colEl: col.colEl, pagesEl: col.pagesEl, pageEls });

  const removeBtn = document.createElement('button');
  removeBtn.className = 'pdf-remove-btn';
  removeBtn.title = `Remove ${name}`;
  removeBtn.textContent = '✕';
  removeBtn.addEventListener('click', () => removePdf(key));
  col.footerEl.appendChild(removeBtn);
}

// ── init ──────────────────────────────────────────────────────────────────────
const libraryEnd = (() => {
  const mk = () => { const d = document.createElement('div'); d.className = 'library-spacer'; return d; };
  library.insertBefore(mk(), library.firstChild);
  const end = mk();
  library.appendChild(end);
  return end;
})();

Promise.all([
  dbLoadAllDocuments()
    .then(records => {
      if (records.length) setHint(`Restoring ${records.length} PDF${records.length !== 1 ? 's' : ''}…`);
      return Promise.all(records.map(restorePdf));
    })
    .then(() => { if (pdfs.size > 0) setHint(''); }),
  isDaemonActive().then(async active => {
    daemonMode = active;
    if (active) {
      onDaemonStatus(ok => { daemonMode = ok; });
      const mems = await daemonListMemories();
      for (const m of mems) {
        memories.set(m.id, {
          id: m.id, text: m.text, vector: [], tags: m.tags,
          createdAt: new Date(m.createdAt).getTime(), projectId: m.projectId,
        });
      }
    } else {
      onDaemonStatus(ok => { daemonMode = ok; });
      const mems = await dbLoadAllMemories();
      for (const m of mems) memories.set(m.id, m);
    }
  }),
]).then(async () => {
  if (!daemonMode && memories.size > 0) await maybeDailySnapshot();
  if (!daemonMode) dbPruneOldSnapshots().catch(() => { /* non-critical */ });
}).catch(err => console.warn('Storage restore failed:', err));

// ── dev/test seed helpers ─────────────────────────────────────────────────────
if (import.meta.env.DEV) {
  (window as any).__seed = {
    async memory(text: string, tags: string[] = []): Promise<string> {
      const id = crypto.randomUUID();
      const vec = Array.from({ length: 384 }, () => Math.random());
      await dbSaveMemory(id, text, vec, tags, { agent: 'test', type: 'fact' });
      memories.set(id, { id, text, vector: vec, tags, createdAt: Date.now() });
      return id;
    },
    async softDelete(id: string): Promise<void> {
      await dbSoftDeleteMemory(id, 'user');
      memories.delete(id);
    },
  };
}
