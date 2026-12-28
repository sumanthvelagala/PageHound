/**
 * Standalone Node handlers for all 18 PageHound MCP tools + ingest_document.
 * Used when no browser tab is connected (Mode 2 / standalone).
 *
 * Factory: createHandlers(dataDir, log?) → async dispatch(tool, args, agent)
 */
import { randomUUID }                from 'node:crypto';
import { resolve as resolvePath }   from 'node:path';
import { stat, mkdir, readdir, readFile, writeFile, unlink, copyFile } from 'node:fs/promises';
import { statSync }                 from 'node:fs';
import { join }                     from 'node:path';
import { DatabaseSync }             from 'node:sqlite';

import {
  initDb,
  dbSaveDocument, dbDeleteDocument, dbListDocuments, dbGetPageText, dbLoadAllChunksAndEmbeddings,
  dbSaveMemory, dbGetMemoriesByProjectAndType, dbUpdateMemory,
  dbGetMemoryHistory, dbGetMemoryType, dbSoftDeleteMemory, dbLoadAllCurrentMemories,
  dbRelateMemories, dbGetRelatedMemories, dbGetMemorySummary,
  dbCreateProject, dbListProjectsWithCounts,
  dbGetProjectContext, dbCompletePlanItem,
} from './nodeStore.mjs';

import {
  extractPdf, chunkWords, buildOramaIndex, oramaSearch, hybridSearch, embedBatch, dot,
} from './nodeSearch.mjs';

const EMBED_BATCH   = 32;
// Configurable via env for testing: PAGEHOUND_MAX_CHUNKS=500 npx tsx evictionTest.ts
const MAX_CHUNKS    = Number(process.env.PAGEHOUND_MAX_CHUNKS) || 50_000;

// ── Snapshot helpers ──────────────────────────────────────────────────────────

function snapTimestamp() {
  return new Date().toISOString().replace(/:/g, '-').replace(/\.\d+Z$/, 'Z');
}

async function createSnapshot(dbPath, snapshotsDir, label) {
  const ts   = snapTimestamp();
  const name = `${ts}-${label}`;
  const dest = join(snapshotsDir, `${name}.sqlite`);

  // VACUUM INTO creates a clean, compacted copy even with WAL mode active
  const snap = new DatabaseSync(dbPath);
  snap.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
  snap.close();

  const size        = statSync(dest).size;
  const countDb     = new DatabaseSync(dest);
  const memoryCount = countDb.prepare('SELECT COUNT(*) as n FROM memories WHERE deleted_at IS NULL').get().n;
  countDb.close();

  await writeFile(join(snapshotsDir, `${name}.json`), JSON.stringify({ label, savedAt: Date.now(), memoryCount, size }));
  return { id: name, label, savedAt: Date.now(), memoryCount, size };
}

async function listSnapshots(snapshotsDir) {
  const files = await readdir(snapshotsDir).catch(() => []);
  const results = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(await readFile(join(snapshotsDir, f), 'utf8'));
      const id   = f.replace(/\.json$/, '');
      results.push({ id, ...meta });
    } catch { /* skip corrupt sidecar */ }
  }
  return results.sort((a, b) => b.savedAt - a.savedAt);
}

async function pruneSnapshots(snapshotsDir) {
  const all = await listSnapshots(snapshotsDir);
  if (all.length === 0) return;

  const now      = Date.now();
  const ONE_DAY  = 86_400_000;
  const ONE_WEEK = 7 * ONE_DAY;

  const toKeep = new Set();

  // Keep everything from the last 24 h
  for (const s of all) {
    if (now - s.savedAt < ONE_DAY) toKeep.add(s.id);
  }

  // Keep latest per calendar day for the last 7 days
  const byDay = {};
  for (const s of all) {
    if (now - s.savedAt < 7 * ONE_DAY) {
      const day = new Date(s.savedAt).toDateString();
      if (!byDay[day] || byDay[day].savedAt < s.savedAt) byDay[day] = s;
    }
  }
  Object.values(byDay).forEach(s => toKeep.add(s.id));

  // Keep latest per week for the last 30 days
  const byWeek = {};
  for (const s of all) {
    if (now - s.savedAt >= 7 * ONE_DAY && now - s.savedAt < 30 * ONE_DAY) {
      const week = Math.floor(s.savedAt / ONE_WEEK);
      if (!byWeek[week] || byWeek[week].savedAt < s.savedAt) byWeek[week] = s;
    }
  }
  Object.values(byWeek).forEach(s => toKeep.add(s.id));

  // Keep latest per month for anything older
  const byMonth = {};
  for (const s of all) {
    if (now - s.savedAt >= 30 * ONE_DAY) {
      const d = new Date(s.savedAt);
      const key = `${d.getFullYear()}-${d.getMonth()}`;
      if (!byMonth[key] || byMonth[key].savedAt < s.savedAt) byMonth[key] = s;
    }
  }
  Object.values(byMonth).forEach(s => toKeep.add(s.id));

  // Always keep "triggered" snapshots (before-delete, manual) for 30 days
  for (const s of all) {
    if ((s.label.startsWith('before') || s.label === 'manual') && now - s.savedAt < 30 * ONE_DAY) {
      toKeep.add(s.id);
    }
  }

  for (const s of all) {
    if (!toKeep.has(s.id)) {
      await unlink(join(snapshotsDir, `${s.id}.sqlite`)).catch(() => {});
      await unlink(join(snapshotsDir, `${s.id}.json`)).catch(() => {});
    }
  }
}

// ── CLAUDE.md builder (matches browser/src/main.ts buildClaudeMdBlock) ────────
async function buildClaudeMdBlock(db, projectId) {
  const ctx     = await dbGetProjectContext(db, projectId);
  const archItem = ctx.items.find(i => i.type === 'architecture');
  const lines   = [`## PageHound memory · ${projectId}`];
  if (archItem) lines.push(`Stack: ${archItem.text}`);
  if (ctx.summary) lines.push(...ctx.summary.split('\n').filter(Boolean));
  lines.push(
    '', '### When to drill',
    '- Starting a task → get_project_context()',
    '- Before a design choice → get_project_context("decision")',
    '- Touching architecture → get_project_context("architecture")',
    '', '### When to write',
    'ADD    → decision, completed plan, new constraint discovered',
    'UPDATE → memory is factually wrong (not just outdated phrasing)',
    'NOOP   → already captured accurately',
    'BEFORE storing → call search_memory() first to avoid duplicates',
  );
  return lines.join('\n') + '\n';
}

// ── factory ───────────────────────────────────────────────────────────────────
export async function createHandlers(dataDir, log = () => {}) {
  const db           = await initDb(dataDir);
  const docsDir      = join(dataDir, 'docs');
  const snapshotsDir = join(dataDir, 'snapshots');
  const dbPath       = join(dataDir, 'memories.sqlite');
  await mkdir(snapshotsDir, { recursive: true });

  // Load all existing chunks+embeddings into memory for fast search
  const { chunks: loadedChunks, embeddings: loadedEmbs } = await dbLoadAllChunksAndEmbeddings(db);
  const chunkMeta = [...loadedChunks];   // { id, docKey, name, text, page }
  const chunkVecs = [...loadedEmbs];     // parallel number[][] (pre-normalised)
  let oramaDb     = await buildOramaIndex(chunkMeta.map((c, i) => ({ text: c.text, idx: i })));

  if (chunkMeta.length > 0) log(`Loaded ${chunkMeta.length} indexed chunks from ${dataDir}`);

  // Memory cache: id → { id, text, vector, tags, createdAt, projectId, type }
  const memories = new Map();
  for (const m of await dbLoadAllCurrentMemories(db)) memories.set(m.id, m);

  // Purge memories soft-deleted more than 30 days ago
  const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;
  db.prepare(`DELETE FROM memories WHERE deleted_at IS NOT NULL AND deleted_at < ?`).run(Date.now() - THIRTY_DAYS);

  // Auto-snapshot on startup: once per calendar day, only when memories exist
  {
    const todayPrefix = new Date().toISOString().slice(0, 10);
    const existing    = await readdir(snapshotsDir).catch(() => []);
    const hasToday    = existing.some(f => f.startsWith(todayPrefix) && f.includes('startup'));
    const { n }       = db.prepare('SELECT COUNT(*) as n FROM memories WHERE deleted_at IS NULL').get();
    if (!hasToday && n > 0) {
      await createSnapshot(dbPath, snapshotsDir, 'startup').catch(e => log(`snapshot warn: ${e.message}`));
      await pruneSnapshots(snapshotsDir).catch(() => {});
      log('Daily startup snapshot created');
    }
  }

  // Active project (single-process; per-connection isolation is a future 3e improvement)
  let activeProjectId = null;

  // ── dispatch ─────────────────────────────────────────────────────────────────
  return async function dispatch(tool, args, agent) {
    switch (tool) {

      // ── document tools ───────────────────────────────────────────────────────

      case 'ingest_document': {
        const rawPath = String(args.path ?? '').trim();
        if (!rawPath) throw new Error('`path` must be a non-empty string');
        const absPath = resolvePath(rawPath);
        if (!absPath.toLowerCase().endsWith('.pdf')) throw new Error('Only PDF files are supported');

        let fileStat;
        try { fileStat = await stat(absPath); } catch {
          throw new Error(`File not found: ${absPath}`);
        }
        if (!fileStat.isFile()) throw new Error(`Not a file: ${absPath}`);
        const MAX_PDF_BYTES = 100 * 1024 * 1024; // 100 MB
        if (fileStat.size > MAX_PDF_BYTES) throw new Error(`PDF too large (${(fileStat.size / 1048576).toFixed(1)} MB > 100 MB limit).`);

        log(`Ingesting: ${absPath}`);
        const { words, boundaries, numPages, pageTexts } = await extractPdf(absPath);
        const chunks = chunkWords(words, boundaries);
        if (!chunks.length) throw new Error('No extractable text found in PDF — may be image-only.');

        // Check if this PDF alone would exceed the limit (nothing to evict would help)
        if (chunks.length > MAX_CHUNKS) {
          throw new Error(`PDF produces ${chunks.length.toLocaleString()} chunks which exceeds the ${MAX_CHUNKS.toLocaleString()} chunk limit on its own.`);
        }

        // Auto-evict oldest documents if needed to make room, oldest first
        const evicted = [];
        if (chunkMeta.length + chunks.length > MAX_CHUNKS) {
          const allDocs    = await dbListDocuments(db); // ordered by created_at ASC
          const toEvict    = [];
          let   willFree   = 0;
          const need       = (chunkMeta.length + chunks.length) - MAX_CHUNKS;
          for (const doc of allDocs) {
            toEvict.push(doc);
            willFree += doc.chunkCount;
            if (willFree >= need) break;
          }

          // DB deletes
          for (const doc of toEvict) {
            await dbDeleteDocument(db, docsDir, doc.key);
            log(`Auto-evicted: ${doc.name} (index full — oldest document removed)`);
          }

          // Single in-memory cleanup pass + one Orama rebuild
          const evictedNames = new Set(toEvict.map(d => d.name));
          for (let i = chunkMeta.length - 1; i >= 0; i--) {
            if (evictedNames.has(chunkMeta[i].name)) { chunkMeta.splice(i, 1); chunkVecs.splice(i, 1); }
          }
          oramaDb = await buildOramaIndex(chunkMeta.map((c, i) => ({ text: c.text, idx: i })));

          for (const doc of toEvict) {
            evicted.push({ name: doc.name, chunksFreed: doc.chunkCount });
          }
        }

        log(`  ${numPages} pages, ${chunks.length} chunks — embedding...`);
        const embVecs = [];
        for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
          embVecs.push(...await embedBatch(chunks.slice(i, i + EMBED_BATCH).map(c => c.text), log));
        }

        const name         = absPath.split('/').pop();
        const fileSize     = fileStat.size;
        const key          = `${name}::${fileSize}`;
        const chunksWithId = chunks.map(c => ({ id: randomUUID(), text: c.text, page: c.page }));

        await dbSaveDocument(db, docsDir, key, name, numPages, fileSize, chunksWithId, embVecs, pageTexts, absPath);

        // Update in-memory index
        for (let i = 0; i < chunksWithId.length; i++) {
          chunkMeta.push({ id: chunksWithId[i].id, docKey: key, name, text: chunksWithId[i].text, page: chunksWithId[i].page });
          chunkVecs.push(embVecs[i]);
        }
        oramaDb = await buildOramaIndex(chunkMeta.map((c, i) => ({ text: c.text, idx: i })));
        log(`  Done: ${name} — ${numPages} pages, ${chunks.length} passages`);

        const result = { name, key, numPages, passages: chunks.length, totalChunks: chunkMeta.length };
        if (evicted.length) {
          const names = evicted.map(e => `"${e.name}" (${e.chunksFreed} chunks)`).join(', ');
          result.evicted = evicted;
          result.warning =
            `Index was full — automatically removed ${evicted.length} oldest document${evicted.length > 1 ? 's' : ''} to make space: ${names}. ` +
            `Total: ${chunkMeta.length.toLocaleString()}/${MAX_CHUNKS.toLocaleString()} chunks. ` +
            `Let the user know if any of these were still needed.`;
        }
        return result;
      }

      case 'search_documents': {
        const query = String(args.query ?? '').trim();
        const k     = Math.min(20, Math.max(1, Number(args.k ?? 8) | 0));
        if (!chunkMeta.length) {
          throw new Error('No PDFs are indexed. Use ingest_document(path) to add a PDF first.');
        }
        const [queryVec] = await embedBatch([query], log);
        const bm25Hits   = await oramaSearch(oramaDb, query, Math.max(200, 3 * k));
        const topIdxs    = hybridSearch(queryVec, k, bm25Hits, chunkVecs);
        return topIdxs.map((idx, rank) => ({
          rank: rank + 1,
          file: chunkMeta[idx].name,
          page: chunkMeta[idx].page,
          text: chunkMeta[idx].text,
        }));
      }

      case 'remove_document': {
        const name = String(args.name ?? '').trim();
        if (!name) throw new Error('`name` must be a non-empty string');
        const docs = await dbListDocuments(db);
        const doc  = docs.find(d => d.name === name);
        if (!doc) throw new Error(`No indexed PDF named "${name}". Use list_documents for exact names.`);

        await dbDeleteDocument(db, docsDir, doc.key);

        // Drop from in-memory index
        const removed = new Set();
        for (let i = chunkMeta.length - 1; i >= 0; i--) {
          if (chunkMeta[i].name === name) { removed.add(i); chunkMeta.splice(i, 1); chunkVecs.splice(i, 1); }
        }
        oramaDb = await buildOramaIndex(chunkMeta.map((c, i) => ({ text: c.text, idx: i })));
        log(`Removed: ${name} (${removed.size} chunks freed)`);
        return { removed: name, chunksFreed: removed.size, totalChunks: chunkMeta.length };
      }

      case 'list_documents': {
        const docs = await dbListDocuments(db);
        return {
          indexing:    0,
          totalChunks: chunkMeta.length,
          chunkLimit:  MAX_CHUNKS,
          documents:   docs.map(d => ({ file: d.name, pages: d.numPages, passages: d.chunkCount })),
        };
      }

      case 'read_page': {
        const file = String(args.file ?? '').trim();
        const page = Number(args.page);
        const docs = await dbListDocuments(db);
        const doc  = docs.find(d => d.name === file);
        if (!doc) throw new Error(`No indexed PDF named "${file}". Use list_documents for exact names.`);
        if (!Number.isInteger(page) || page < 1 || page > doc.numPages) {
          throw new Error(`"${file}" has pages 1-${doc.numPages}.`);
        }
        const text = await dbGetPageText(db, doc.key, page);
        if (!text) throw new Error(`No indexed text for page ${page} (blank or image-only page?).`);
        return { file, page, note: 'Full page text from standalone index.', text };
      }

      // ── memory tools ─────────────────────────────────────────────────────────

      case 'store_memory': {
        const text = String(args.text ?? '').trim();
        const tags = Array.isArray(args.tags) ? args.tags.map(String) : [];
        const type = args.type !== undefined ? String(args.type) : 'fact';
        const [vector]    = await embedBatch([text], log);
        const id          = randomUUID();
        const projectId   = activeProjectId ?? undefined;
        await dbSaveMemory(db, id, text, vector, tags, { agent, projectId, type });
        memories.set(id, { id, text, vector, tags, createdAt: Date.now(), projectId, type });
        const existing = await dbGetMemoriesByProjectAndType(db, projectId ?? null, type, id);
        const response = { id, text, tags, type, projectId: projectId ?? null };
        if (existing.length > 0) {
          response.existingOfSameType = existing.map(m => ({
            id: m.id, text: m.text.slice(0, 120), createdAt: new Date(m.createdAt).toISOString(),
          }));
          response.hint =
            `Found ${existing.length} existing ${type} memor${existing.length === 1 ? 'y' : 'ies'} ` +
            `in this project. If this supersedes one, call relate_memories("${id}", oldId, "SUPERSEDES") ` +
            `and optionally delete_memory(oldId).`;
        }
        return response;
      }

      case 'search_memory': {
        const query = String(args.query ?? '').trim();
        const k     = Math.min(20, Math.max(1, Number(args.k ?? 5) | 0));
        const [queryVec] = await embedBatch([query], log);
        const all = [...memories.values()].filter(m =>
          !activeProjectId || m.projectId === activeProjectId || !m.projectId,
        );
        if (!all.length) return [];
        // Fall back to keyword ranking when embeddings are unavailable (compiled binary)
        if (!queryVec?.length) {
          const ql = query.toLowerCase();
          return all
            .map((m, i) => ({ m, score: m.text.toLowerCase().includes(ql) ? 1 : 0 }))
            .sort((a, b) => b.score - a.score)
            .slice(0, k)
            .map(({ m }, rank) => ({ rank: rank + 1, id: m.id, text: m.text, tags: m.tags }));
        }
        const sims    = all.map(m => dot(m.vector, queryVec));
        const topIdxs = Array.from({ length: all.length }, (_, i) => i)
          .sort((a, b) => sims[b] - sims[a]).slice(0, k);
        return topIdxs.map((i, rank) => ({ rank: rank + 1, id: all[i].id, text: all[i].text, tags: all[i].tags }));
      }

      case 'list_memories': {
        return [...memories.values()]
          .filter(m => !activeProjectId || m.projectId === activeProjectId || !m.projectId)
          .map(m => ({
            id: m.id, text: m.text.slice(0, 120), tags: m.tags,
            createdAt: new Date(m.createdAt).toISOString(), projectId: m.projectId ?? null,
          }));
      }

      case 'delete_memory': {
        const id      = String(args.id ?? '').trim();
        const type    = await dbGetMemoryType(db, id);
        const LOCKED  = ['lesson', 'architectural_decision'];
        if (type && LOCKED.includes(type)) {
          throw new Error(
            `Cannot delete a "${type}" memory — these are permanent audit records. ` +
            (type === 'lesson'
              ? 'Add a new lesson instead.'
              : 'If this decision was reversed, store the new decision and call relate_memories(new_id, old_id, "SUPERSEDES").'),
          );
        }
        await dbSoftDeleteMemory(db, id, agent);
        memories.delete(id);
        return { deleted: id };
      }

      case 'list_trash': {
        const rows = db.prepare(
          `SELECT id, text, tags, type, project_id, created_at, deleted_at, deleted_by
           FROM memories WHERE deleted_at IS NOT NULL ORDER BY deleted_at DESC`,
        ).all();
        return rows.map(r => ({
          id: r.id,
          text: r.text.slice(0, 120),
          tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
          type: r.type,
          projectId: r.project_id ?? null,
          createdAt: new Date(Number(r.created_at)).toISOString(),
          deletedAt: new Date(Number(r.deleted_at)).toISOString(),
          deletedBy: r.deleted_by ?? null,
        }));
      }

      case 'list_snapshots': {
        return listSnapshots(snapshotsDir);
      }

      case 'create_snapshot': {
        const label = String(args.label ?? 'manual').replace(/[^a-z0-9-]/gi, '-').slice(0, 40);
        return createSnapshot(dbPath, snapshotsDir, label);
      }

      case 'delete_snapshot': {
        const id = String(args.id ?? '').trim();
        await unlink(join(snapshotsDir, `${id}.sqlite`)).catch(() => {});
        await unlink(join(snapshotsDir, `${id}.json`)).catch(() => {});
        return { deleted: id };
      }

      case 'get_snapshot_path': {
        const id = String(args.id ?? '').trim();
        return { path: join(snapshotsDir, `${id}.sqlite`) };
      }

      case 'restore_memory': {
        const id = String(args.id ?? '').trim();
        db.prepare(`UPDATE memories SET deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL WHERE id = ?`).run(id);
        const row = db.prepare(`SELECT * FROM memories WHERE id = ?`).get(id);
        if (row) {
          memories.set(row.id, {
            id: row.id, text: row.text,
            tags: row.tags ? row.tags.split(',').filter(Boolean) : [],
            projectId: row.project_id ?? null,
            createdAt: Number(row.created_at),
          });
        }
        return { restored: id };
      }

      case 'update_memory': {
        const oldId = String(args.id   ?? '').trim();
        const text  = String(args.text ?? '').trim();
        const tags  = Array.isArray(args.tags) ? args.tags.map(String) : [];
        const type  = args.type !== undefined ? String(args.type) : undefined;
        const memType = await dbGetMemoryType(db, oldId);
        if (memType === 'lesson') {
          throw new Error('Cannot update a "lesson" memory — lessons are immutable records. Add a new lesson instead.');
        }
        const existing = memories.get(oldId);
        if (!existing) throw new Error(`Memory "${oldId}" not found.`);
        const [vector]  = await embedBatch([text], log);
        const newId     = randomUUID();
        const projectId = existing.projectId ?? activeProjectId ?? undefined;
        await dbUpdateMemory(db, oldId, newId, text, vector, tags, { agent, projectId, type });
        memories.delete(oldId);
        memories.set(newId, { id: newId, text, vector, tags, createdAt: Date.now(), projectId, type: type ?? 'fact' });
        return { oldId, newId, text, tags, type: type ?? 'fact' };
      }

      case 'get_memory_history': {
        const id      = String(args.id ?? '').trim();
        const history = await dbGetMemoryHistory(db, id);
        if (!history.length) throw new Error(`Memory "${id}" not found.`);
        return history.map((v, i) => ({
          version: history.length - i, id: v.id, text: v.text, tags: v.tags,
          agent: v.agent ?? 'unknown', isCurrent: v.isCurrent,
          createdAt: new Date(v.createdAt).toISOString(),
        }));
      }

      case 'relate_memories': {
        const fromId = String(args.from_id       ?? '');
        const toId   = String(args.to_id         ?? '');
        const rel    = String(args.relation_type ?? '');
        await dbRelateMemories(db, fromId, toId, rel, agent);
        return { from: fromId, to: toId, relation: rel };
      }

      case 'get_related_memories': {
        const id      = String(args.id ?? '').trim();
        const related = await dbGetRelatedMemories(db, id);
        return related.map(r => ({
          id: r.id, text: r.text, tags: r.tags, relation: r.relationType,
          direction: r.direction, agent: r.agent ?? 'unknown',
          createdAt: new Date(r.createdAt).toISOString(),
        }));
      }

      case 'get_memory_summary':
        return dbGetMemorySummary(db);

      // ── project tools ─────────────────────────────────────────────────────────

      case 'list_projects': {
        const projects = await dbListProjectsWithCounts(db);
        return projects.map(p => ({ id: p.id, name: p.name, memoryCount: p.memoryCount, active: p.id === activeProjectId }));
      }

      case 'set_project': {
        const id   = String(args.id ?? '').trim();
        const name = args.name !== undefined ? String(args.name).trim() : undefined;
        if (!id) { activeProjectId = null; return { active: null }; }
        if (name) await dbCreateProject(db, id, name);
        activeProjectId = id;
        const claudeMdBlock = await buildClaudeMdBlock(db, id);
        return { active: id, claudeMdBlock };
      }

      case 'get_project_context': {
        const projectId = String(args.project_id ?? '').trim();
        const type      = args.type !== undefined ? String(args.type) : undefined;
        return dbGetProjectContext(db, projectId, type);
      }

      case 'update_current_work': {
        const projectId = String(args.project_id ?? '').trim();
        const text      = String(args.text       ?? '').trim();
        const [vector]  = await embedBatch([text], log);
        const id        = randomUUID();
        for (const [k, m] of memories) {
          if (m.projectId === projectId && m.type === 'current') memories.delete(k);
        }
        await dbSaveMemory(db, id, text, vector, [], { agent, projectId, type: 'current' });
        memories.set(id, { id, text, vector, tags: [], createdAt: Date.now(), projectId, type: 'current' });
        const claudeMdBlock = await buildClaudeMdBlock(db, projectId);
        return { id, projectId, text, claudeMdBlock };
      }

      case 'add_plan_item': {
        const projectId = String(args.project_id ?? '').trim();
        const text      = String(args.text       ?? '').trim();
        const [vector]  = await embedBatch([text], log);
        const id        = randomUUID();
        await dbSaveMemory(db, id, text, vector, [], { agent, projectId, type: 'plan' });
        memories.set(id, { id, text, vector, tags: [], createdAt: Date.now(), projectId, type: 'plan' });
        return { id, projectId, text };
      }

      case 'complete_plan_item': {
        const id = String(args.id ?? '').trim();
        await dbCompletePlanItem(db, id);
        return { id, completed: true };
      }

      default:
        throw new Error(`Unknown tool: ${tool}`);
    }
  };
}
