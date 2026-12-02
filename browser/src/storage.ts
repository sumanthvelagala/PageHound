/**
 * PGlite (PostgreSQL in WASM) + OPFS persistent storage.
 * Replaces the previous IndexedDB-based db.ts.
 *
 * Layout:
 *   OPFS pagehound-pdfs/<encodedKey>.pdf  — raw PDF bytes
 *   OPFS pagehound/ (pgdata dir)          — PGlite database files
 *
 * Tables: documents · chunks · embeddings · memories
 */

import { PGlite } from '@electric-sql/pglite';

// ── vector encoding ───────────────────────────────────────────────────────────
function encodeVec(emb: number[]): Uint8Array {
  const f32 = new Float32Array(emb);
  return new Uint8Array(f32.buffer);
}

function decodeVec(data: Uint8Array | string): number[] {
  let u8: Uint8Array;
  if (typeof data === 'string') {
    const hex = data.startsWith('\\x') ? data.slice(2) : data;
    u8 = new Uint8Array(hex.match(/.{2}/g)!.map(b => parseInt(b, 16)));
  } else {
    u8 = data;
  }
  const buf = new ArrayBuffer(u8.byteLength);
  new Uint8Array(buf).set(u8);
  return Array.from(new Float32Array(buf));
}

// ── PGlite singleton ──────────────────────────────────────────────────────────
let _dbInit: Promise<PGlite> | null = null;

async function getDb(): Promise<PGlite> {
  if (_dbInit) return _dbInit;
  _dbInit = (async () => {
    const db = new PGlite('idb://pagehound');
    await db.exec(`
    CREATE TABLE IF NOT EXISTS documents (
      key        TEXT    PRIMARY KEY,
      name       TEXT    NOT NULL,
      num_pages  INTEGER NOT NULL,
      file_size  INTEGER NOT NULL,
      created_at BIGINT  NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chunks (
      id      TEXT    PRIMARY KEY,
      doc_key TEXT    NOT NULL,
      text    TEXT    NOT NULL,
      page    INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS embeddings (
      chunk_id TEXT  PRIMARY KEY,
      vector   BYTEA NOT NULL
    );
    CREATE TABLE IF NOT EXISTS projects (
      id         TEXT   PRIMARY KEY,
      name       TEXT   NOT NULL,
      created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memories (
      id         TEXT    PRIMARY KEY,
      text       TEXT    NOT NULL,
      vector     BYTEA   NOT NULL,
      tags       TEXT    NOT NULL DEFAULT '',
      created_at BIGINT  NOT NULL,
      deleted_at     BIGINT,
      deleted_by     TEXT,
      deleted_reason TEXT,
      project_id   TEXT,
      parent_id    TEXT,
      is_current   BOOLEAN NOT NULL DEFAULT TRUE,
      agent        TEXT,
      type         TEXT    NOT NULL DEFAULT 'fact',
      locked       BOOLEAN NOT NULL DEFAULT FALSE,
      conflict     BOOLEAN NOT NULL DEFAULT FALSE,
      completed_at BIGINT
    );
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS deleted_at     BIGINT;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS deleted_by     TEXT;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS deleted_reason TEXT;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS project_id  TEXT;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS parent_id   TEXT;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS is_current  BOOLEAN NOT NULL DEFAULT TRUE;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS agent       TEXT;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS type        TEXT    NOT NULL DEFAULT 'fact';
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS locked        BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS conflict      BOOLEAN NOT NULL DEFAULT FALSE;
    ALTER TABLE memories ADD COLUMN IF NOT EXISTS completed_at  BIGINT;
    CREATE TABLE IF NOT EXISTS memory_relations (
      from_id       TEXT   NOT NULL,
      to_id         TEXT   NOT NULL,
      relation_type TEXT   NOT NULL,
      created_at    BIGINT NOT NULL,
      agent         TEXT,
      PRIMARY KEY (from_id, to_id, relation_type)
    );
  `);
    return db;
  })();
  return _dbInit;
}

// ── OPFS PDF file storage ─────────────────────────────────────────────────────
async function getPdfDir(): Promise<FileSystemDirectoryHandle> {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('pagehound-pdfs', { create: true });
}

async function savePdfBytes(key: string, bytes: ArrayBuffer): Promise<void> {
  const dir = await getPdfDir();
  const fh  = await dir.getFileHandle(`${encodeURIComponent(key)}.pdf`, { create: true });
  const w   = await fh.createWritable();
  await w.write(bytes);
  await w.close();
}

async function loadPdfBytes(key: string): Promise<ArrayBuffer> {
  const dir = await getPdfDir();
  const fh  = await dir.getFileHandle(`${encodeURIComponent(key)}.pdf`);
  const f   = await fh.getFile();
  return f.arrayBuffer();
}

async function deletePdfFile(key: string): Promise<void> {
  try {
    const dir = await getPdfDir();
    await dir.removeEntry(`${encodeURIComponent(key)}.pdf`);
  } catch { /* already gone */ }
}

// ── document CRUD ─────────────────────────────────────────────────────────────
export async function dbSaveDocument(
  key: string,
  name: string,
  numPages: number,
  fileSize: number,
  chunks: Array<{ id: string; text: string; page: number }>,
  embeddings: number[][],
  bytes: ArrayBuffer,
): Promise<void> {
  const db = await getDb();
  await savePdfBytes(key, bytes);
  await db.transaction(async tx => {
    await tx.query(
      `INSERT INTO documents (key, name, num_pages, file_size, created_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name`,
      [key, name, numPages, fileSize, Date.now()],
    );
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      await tx.query(
        `INSERT INTO chunks (id, doc_key, text, page) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [c.id, key, c.text, c.page],
      );
      await tx.query(
        `INSERT INTO embeddings (chunk_id, vector) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [c.id, encodeVec(embeddings[i])],
      );
    }
  });
}

export async function dbDeleteDocument(key: string): Promise<void> {
  const db = await getDb();
  await deletePdfFile(key);
  const { rows } = await db.query<{ id: string }>(`SELECT id FROM chunks WHERE doc_key = $1`, [key]);
  if (rows.length) {
    const ph = rows.map((_, i) => `$${i + 1}`).join(', ');
    await db.query(`DELETE FROM embeddings WHERE chunk_id IN (${ph})`, rows.map(r => r.id));
  }
  await db.query(`DELETE FROM chunks    WHERE doc_key = $1`, [key]);
  await db.query(`DELETE FROM documents WHERE key     = $1`, [key]);
}

export async function dbLoadAllDocuments(): Promise<Array<{
  key: string; name: string; numPages: number; fileSize: number; createdAt: number;
  chunks: Array<{ id: string; text: string; page: number }>;
  embeddings: number[][];
  bytes: ArrayBuffer;
}>> {
  const db = await getDb();
  const { rows: docs } = await db.query<{
    key: string; name: string; num_pages: number; file_size: number; created_at: number;
  }>(`SELECT * FROM documents ORDER BY created_at ASC`);

  const result = [];
  for (const doc of docs) {
    const { rows: chunkRows } = await db.query<{ id: string; text: string; page: number }>(
      `SELECT id, text, page FROM chunks WHERE doc_key = $1 ORDER BY page ASC`,
      [doc.key],
    );

    let embMap = new Map<string, number[]>();
    if (chunkRows.length) {
      const ph = chunkRows.map((_, i) => `$${i + 1}`).join(', ');
      const { rows: embRows } = await db.query<{ chunk_id: string; vector: Uint8Array | string }>(
        `SELECT chunk_id, vector FROM embeddings WHERE chunk_id IN (${ph})`,
        chunkRows.map(c => c.id),
      );
      embMap = new Map(embRows.map(e => [e.chunk_id, decodeVec(e.vector)]));
    }

    const bytes = await loadPdfBytes(doc.key).catch(() => new ArrayBuffer(0));
    result.push({
      key:        doc.key,
      name:       doc.name,
      numPages:   doc.num_pages,
      fileSize:   doc.file_size,
      createdAt:  doc.created_at,
      chunks:     chunkRows,
      embeddings: chunkRows.map(c => embMap.get(c.id) ?? []),
      bytes,
    });
  }
  return result;
}

// ── project CRUD ──────────────────────────────────────────────────────────────
export async function dbCreateProject(id: string, name: string): Promise<void> {
  const db = await getDb();
  await db.query(
    `INSERT INTO projects (id, name, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [id, name, Date.now()],
  );
}

export async function dbListProjects(): Promise<Array<{ id: string; name: string; createdAt: number }>> {
  const db = await getDb();
  const { rows } = await db.query<{ id: string; name: string; created_at: number }>(
    `SELECT id, name, created_at FROM projects ORDER BY created_at ASC`,
  );
  return rows.map(r => ({ id: r.id, name: r.name, createdAt: r.created_at }));
}

export async function dbListProjectsWithCounts(): Promise<Array<{
  id: string; name: string; createdAt: number; memoryCount: number;
}>> {
  const db = await getDb();
  const { rows } = await db.query<{
    id: string; name: string; created_at: number; memory_count: number;
  }>(`
    SELECT p.id, p.name, p.created_at,
           COUNT(m.id) AS memory_count
    FROM projects p
    LEFT JOIN memories m
      ON m.project_id = p.id AND m.deleted_at IS NULL AND m.is_current = TRUE
    GROUP BY p.id, p.name, p.created_at
    ORDER BY p.created_at ASC
  `);
  return rows.map(r => ({
    id:          r.id,
    name:        r.name,
    createdAt:   r.created_at,
    memoryCount: Number(r.memory_count),
  }));
}

// ── memory relations (lightweight KG) ────────────────────────────────────────
export const RELATION_TYPES = ['SUPERSEDES', 'RELATES_TO', 'CONTRADICTS', 'PART_OF'] as const;
export type RelationType = typeof RELATION_TYPES[number];

export async function dbRelateMemories(
  fromId: string,
  toId: string,
  relationType: RelationType,
  agent?: string,
): Promise<void> {
  const db = await getDb();
  await db.query(
    `INSERT INTO memory_relations (from_id, to_id, relation_type, created_at, agent)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (from_id, to_id, relation_type) DO NOTHING`,
    [fromId, toId, relationType, Date.now(), agent ?? null],
  );
}

export async function dbGetRelatedMemories(id: string): Promise<Array<{
  id: string; text: string; tags: string[]; createdAt: number;
  relationType: RelationType; direction: 'outgoing' | 'incoming';
  agent: string | null;
}>> {
  const db = await getDb();

  // outgoing: memories that `id` points to
  const { rows: out } = await db.query<{
    id: string; text: string; tags: string; created_at: number;
    relation_type: RelationType; agent: string | null;
  }>(`
    SELECT m.id, m.text, m.tags, m.created_at, r.relation_type, r.agent
    FROM memory_relations r
    JOIN memories m ON m.id = r.to_id
    WHERE r.from_id = $1 AND m.deleted_at IS NULL
  `, [id]);

  // incoming: memories that point to `id`
  const { rows: inc } = await db.query<{
    id: string; text: string; tags: string; created_at: number;
    relation_type: RelationType; agent: string | null;
  }>(`
    SELECT m.id, m.text, m.tags, m.created_at, r.relation_type, r.agent
    FROM memory_relations r
    JOIN memories m ON m.id = r.from_id
    WHERE r.to_id = $1 AND m.deleted_at IS NULL
  `, [id]);

  const map = (rows: typeof out, direction: 'outgoing' | 'incoming') =>
    rows.map(r => ({
      id:           r.id,
      text:         r.text,
      tags:         r.tags ? r.tags.split(',').filter(Boolean) : [],
      createdAt:    r.created_at,
      relationType: r.relation_type,
      direction,
      agent:        r.agent,
    }));

  return [...map(out, 'outgoing'), ...map(inc, 'incoming')];
}

// ── memory CRUD ───────────────────────────────────────────────────────────────
export async function dbSaveMemory(
  id: string,
  text: string,
  vector: number[],
  tags: string[],
  opts: { projectId?: string; agent?: string; type?: string } = {},
): Promise<void> {
  const db  = await getDb();
  const type = opts.type ?? 'fact';
  await db.transaction(async tx => {
    // 'current' is a single rolling entry per project — supersede the previous one
    if (type === 'current') {
      await tx.query(
        `UPDATE memories SET is_current = FALSE
         WHERE type = 'current'
           AND project_id IS NOT DISTINCT FROM $1
           AND deleted_at IS NULL AND is_current = TRUE`,
        [opts.projectId ?? null],
      );
    }
    await tx.query(
      `INSERT INTO memories (id, text, vector, tags, created_at, project_id, agent, type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET
         text = EXCLUDED.text, vector = EXCLUDED.vector, tags = EXCLUDED.tags,
         project_id = EXCLUDED.project_id, agent = EXCLUDED.agent, type = EXCLUDED.type`,
      [id, text, encodeVec(vector), tags.join(','), Date.now(),
       opts.projectId ?? null, opts.agent ?? null, type],
    );
  });
}

/**
 * Return current non-deleted memories with the same project + type as the one just stored.
 * Used to surface potential duplicates so the agent can declare SUPERSEDES instead.
 * excludeId is the id of the memory that was just created (always excluded from results).
 */
export async function dbGetMemoriesByProjectAndType(
  projectId: string | null | undefined,
  type: string,
  excludeId: string,
): Promise<Array<{ id: string; text: string; tags: string[]; createdAt: number }>> {
  const db = await getDb();
  const { rows } = await db.query<{ id: string; text: string; tags: string; created_at: number }>(
    `SELECT id, text, tags, created_at FROM memories
     WHERE type = $1
       AND project_id IS NOT DISTINCT FROM $2
       AND deleted_at IS NULL AND is_current = TRUE
       AND id != $3
     ORDER BY created_at DESC`,
    [type, projectId ?? null, excludeId],
  );
  return rows.map(r => ({
    id:        r.id,
    text:      r.text,
    tags:      r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at,
  }));
}

/** Create a new version of a memory. Old row is marked is_current=FALSE; new row links back via parent_id. */
export async function dbUpdateMemory(
  oldId: string,
  newId: string,
  text: string,
  vector: number[],
  tags: string[],
  opts: { projectId?: string; agent?: string; type?: string } = {},
): Promise<void> {
  const db = await getDb();
  await db.transaction(async tx => {
    await tx.query(`UPDATE memories SET is_current = FALSE WHERE id = $1`, [oldId]);
    await tx.query(
      `INSERT INTO memories (id, text, vector, tags, created_at, project_id, agent, type, parent_id, is_current)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE)`,
      [newId, text, encodeVec(vector), tags.join(','), Date.now(),
       opts.projectId ?? null, opts.agent ?? null, opts.type ?? 'fact', oldId],
    );
  });
}

/** Walk the parent_id chain backwards from the given id, returning all versions newest-first. */
export async function dbGetMemoryHistory(id: string): Promise<Array<{
  id: string; text: string; tags: string[]; createdAt: number;
  isCurrent: boolean; parentId: string | null; agent: string | null;
}>> {
  const db = await getDb();
  const result: Array<{
    id: string; text: string; tags: string[]; createdAt: number;
    isCurrent: boolean; parentId: string | null; agent: string | null;
  }> = [];
  let currentId: string | null = id;

  type HistoryRow = {
    id: string; text: string; tags: string; created_at: number;
    is_current: boolean; parent_id: string | null; agent: string | null;
  };
  while (currentId) {
    const qr = await db.query<HistoryRow>(
      `SELECT id, text, tags, created_at, is_current, parent_id, agent FROM memories WHERE id = $1`,
      [currentId],
    );
    if (!qr.rows.length) break;
    const r: HistoryRow = qr.rows[0];
    result.push({
      id:        r.id,
      text:      r.text,
      tags:      r.tags ? r.tags.split(',').filter(Boolean) : [],
      createdAt: r.created_at,
      isCurrent: r.is_current,
      parentId:  r.parent_id,
      agent:     r.agent,
    });
    currentId = r.parent_id;
  }

  return result;
}

/** Return all soft-deleted memories (latest version only). */
export async function dbGetDeletedMemories(): Promise<Array<{
  id: string; text: string; tags: string[]; createdAt: number;
  deletedAt: number; deletedBy: string | null; deletedReason: string | null;
}>> {
  const db = await getDb();
  const { rows } = await db.query<{
    id: string; text: string; tags: string; created_at: number;
    deleted_at: number; deleted_by: string | null; deleted_reason: string | null;
  }>(`SELECT id, text, tags, created_at, deleted_at, deleted_by, deleted_reason
      FROM memories
      WHERE deleted_at IS NOT NULL AND is_current = TRUE
      ORDER BY deleted_at DESC`);
  return rows.map(r => ({
    id:            r.id,
    text:          r.text,
    tags:          r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt:     r.created_at,
    deletedAt:     r.deleted_at,
    deletedBy:     r.deleted_by,
    deletedReason: r.deleted_reason,
  }));
}

/** Structured overview of current memories grouped by type, project, and top tags. */
export async function dbGetMemorySummary(): Promise<{
  total: number;
  byType: Record<string, number>;
  byProject: Record<string, number>;
  topTags: Array<{ tag: string; count: number }>;
}> {
  const db = await getDb();

  const { rows: typeRows } = await db.query<{ type: string; cnt: number }>(
    `SELECT type, COUNT(*) AS cnt FROM memories WHERE deleted_at IS NULL AND is_current = TRUE GROUP BY type`,
  );

  const { rows: projRows } = await db.query<{
    project_id: string | null; name: string | null; cnt: number;
  }>(`
    SELECT m.project_id, p.name, COUNT(*) AS cnt
    FROM memories m
    LEFT JOIN projects p ON p.id = m.project_id
    WHERE m.deleted_at IS NULL AND m.is_current = TRUE
    GROUP BY m.project_id, p.name
  `);

  const { rows: tagRows } = await db.query<{ tags: string }>(
    `SELECT tags FROM memories WHERE deleted_at IS NULL AND is_current = TRUE AND tags != ''`,
  );

  const byType: Record<string, number> = {};
  let total = 0;
  for (const r of typeRows) {
    byType[r.type] = Number(r.cnt);
    total += Number(r.cnt);
  }

  const byProject: Record<string, number> = {};
  for (const r of projRows) {
    const key = r.name ?? r.project_id ?? '(none)';
    byProject[key] = Number(r.cnt);
  }

  const tagCounts = new Map<string, number>();
  for (const r of tagRows) {
    for (const tag of r.tags.split(',').filter(Boolean)) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const topTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([tag, count]) => ({ tag, count }));

  return { total, byType, byProject, topTags };
}

/** Mark a plan item as completed (sets completed_at). Never deletes the row. */
export async function dbCompletePlanItem(id: string): Promise<void> {
  const db = await getDb();
  await db.query(`UPDATE memories SET completed_at = $1 WHERE id = $2`, [Date.now(), id]);
}

/**
 * Tiered project context.
 *
 * No type  → Tier 1: compact index — one-line preview per memory, counts by type.
 * With type → Tier 2: full group — all memories of that type with text + tags + relations.
 *
 * Type symbols used in compact output: d=decision a=architecture s=scope
 *   p=plan l=lesson c=constraint f=fact pr=preference cur=current
 */
export async function dbGetProjectContext(
  projectId: string,
  type?: string,
): Promise<{
  project: string;
  type: string | null;
  count: number;
  items: Array<{
    id: string; shortId: string; text: string; tags: string[];
    createdAt: number; type: string;
    completedAt?: number | null; parentId?: string | null;
  }>;
  summary?: string;
}> {
  const db = await getDb();

  if (type) {
    // Tier 2 — full group
    const { rows } = await db.query<{
      id: string; text: string; tags: string; created_at: number;
      type: string; completed_at: number | null; parent_id: string | null;
    }>(
      `SELECT id, text, tags, created_at, type, completed_at, parent_id
       FROM memories
       WHERE project_id = $1 AND type = $2
         AND deleted_at IS NULL AND is_current = TRUE
       ORDER BY created_at DESC`,
      [projectId, type],
    );
    const items = rows.map(r => ({
      id:          r.id,
      shortId:     r.id.slice(0, 8),
      text:        r.text,
      tags:        r.tags ? r.tags.split(',').filter(Boolean) : [],
      createdAt:   r.created_at,
      type:        r.type,
      completedAt: r.completed_at,
      parentId:    r.parent_id,
    }));
    return { project: projectId, type, count: items.length, items };
  }

  // Tier 1 — compact index: one line per memory, counts by type
  const { rows } = await db.query<{
    id: string; text: string; tags: string; created_at: number;
    type: string; completed_at: number | null;
  }>(
    `SELECT id, text, tags, created_at, type, completed_at
     FROM memories
     WHERE project_id = $1 AND deleted_at IS NULL AND is_current = TRUE
     ORDER BY type, created_at DESC`,
    [projectId],
  );

  const TYPE_SYMBOL: Record<string, string> = {
    decision: 'd', architecture: 'a', scope: 's', plan: 'p',
    lesson: 'l', constraint: 'c', fact: 'f', preference: 'pr', current: 'cur',
  };

  const counts: Record<string, number> = {};
  for (const r of rows) {
    counts[r.type] = (counts[r.type] ?? 0) + 1;
  }
  const countLine = Object.entries(counts)
    .map(([t, n]) => `${TYPE_SYMBOL[t] ?? t}(${n})`)
    .join(' · ');

  const currentRow = rows.find(r => r.type === 'current');
  const nowLine    = currentRow ? `NOW: ${currentRow.text.slice(0, 80)}` : '';

  const items = rows.map(r => ({
    id:          r.id,
    shortId:     r.id.slice(0, 8),
    text:        r.text.slice(0, 60) + (r.text.length > 60 ? '…' : ''),
    tags:        r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt:   r.created_at,
    type:        r.type,
    completedAt: r.completed_at,
    parentId:    null,
  }));

  const summary = [nowLine, countLine].filter(Boolean).join('\n');

  return { project: projectId, type: null, count: items.length, items, summary };
}

/** Snapshot all current (non-deleted) memories to OPFS before destructive ops. */
export async function dbSaveSnapshot(label: string, triggeredBy: string): Promise<string> {
  const db  = await getDb();
  const { rows } = await db.query<{ id: string; text: string; tags: string; created_at: number }>(
    `SELECT id, text, tags, created_at FROM memories WHERE deleted_at IS NULL`,
  );
  const root     = await navigator.storage.getDirectory();
  const snapDir  = await root.getDirectoryHandle('pagehound-snapshots', { create: true });
  const fname    = `${Date.now()}-${label}.json`;
  const fh       = await snapDir.getFileHandle(fname, { create: true });
  const w        = await fh.createWritable();
  await w.write(JSON.stringify({ label, triggeredBy, savedAt: Date.now(), memories: rows }));
  await w.close();
  return fname;
}

/** Return the type of a memory, or null if not found. Used to enforce deletion guards. */
export async function dbGetMemoryType(id: string): Promise<string | null> {
  const db = await getDb();
  const { rows } = await db.query<{ type: string }>(`SELECT type FROM memories WHERE id = $1`, [id]);
  return rows.length ? rows[0].type : null;
}

/** Soft-delete a memory — sets deleted_at/deleted_by/deleted_reason, never removes the row. Auto-snapshots first. */
export async function dbSoftDeleteMemory(id: string, deletedBy: string, reason?: string): Promise<void> {
  await dbSaveSnapshot(`before-delete`, deletedBy);
  const db = await getDb();
  await db.query(
    `UPDATE memories SET deleted_at = $1, deleted_by = $2, deleted_reason = $3 WHERE id = $4`,
    [Date.now(), deletedBy, reason ?? null, id],
  );
}

/** Restore a soft-deleted memory. */
export async function dbRestoreDeletedMemory(id: string): Promise<void> {
  const db = await getDb();
  await db.query(
    `UPDATE memories SET deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL WHERE id = $1`,
    [id],
  );
}

export async function dbLoadAllMemories(): Promise<Array<{
  id: string; text: string; vector: number[]; tags: string[]; createdAt: number;
}>> {
  const db = await getDb();
  const { rows } = await db.query<{
    id: string; text: string; vector: Uint8Array | string; tags: string; created_at: number;
  }>(`SELECT * FROM memories WHERE deleted_at IS NULL ORDER BY created_at DESC`);
  return rows.map(r => ({
    id:        r.id,
    text:      r.text,
    vector:    decodeVec(r.vector),
    tags:      r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at,
  }));
}

// ── snapshot management ───────────────────────────────────────────────────────
/** List all snapshots in OPFS, newest-first. Returns [] if directory not yet created. */
export async function dbListSnapshots(): Promise<Array<{ fname: string; label: string; savedAt: number; memoryCount: number }>> {
  const root = await navigator.storage.getDirectory();
  let snapDir: FileSystemDirectoryHandle;
  try {
    snapDir = await root.getDirectoryHandle('pagehound-snapshots');
  } catch {
    return [];
  }
  const entries: Array<{ fname: string; label: string; savedAt: number; memoryCount: number }> = [];
  for await (const [fname] of snapDir.entries()) {
    const m = (fname as string).match(/^(\d+)-(.+)\.json$/);
    if (m) entries.push({ fname: fname as string, label: m[2], savedAt: Number(m[1]), memoryCount: 0 });
  }
  // Read memory counts in parallel (files are small JSON, acceptable overhead)
  await Promise.all(entries.map(async e => {
    try {
      const fh   = await snapDir.getFileHandle(e.fname);
      const file = await fh.getFile();
      const json = JSON.parse(await file.text());
      e.memoryCount = Array.isArray(json.memories) ? json.memories.length : 0;
    } catch { /* skip if unreadable */ }
  }));

  return entries.sort((a, b) => b.savedAt - a.savedAt);
}

/** Delete a single snapshot file from OPFS by filename. */
export async function dbDeleteSnapshot(fname: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const snapDir = await root.getDirectoryHandle('pagehound-snapshots');
  await snapDir.removeEntry(fname);
}

/** Delete snapshots older than keepDays. Returns the number pruned. */
export async function dbPruneOldSnapshots(keepDays = 30): Promise<number> {
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
  const list = await dbListSnapshots();
  let pruned = 0;
  for (const s of list) {
    if (s.savedAt < cutoff) {
      await dbDeleteSnapshot(s.fname);
      pruned++;
    }
  }
  return pruned;
}

/** Read a snapshot file and trigger a browser download. */
export async function dbDownloadSnapshot(fname: string): Promise<void> {
  const root = await navigator.storage.getDirectory();
  const snapDir = await root.getDirectoryHandle('pagehound-snapshots');
  const fh   = await snapDir.getFileHandle(fname);
  const file = await fh.getFile();
  const text = await file.text();
  const blob = new Blob([text], { type: 'application/json' });
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement('a'), { href: url, download: fname });
  a.click();
  URL.revokeObjectURL(url);
}

// ── storage stats ─────────────────────────────────────────────────────────────
export async function dbStorageStats(): Promise<{ usedBytes: number; quotaBytes: number }> {
  const est = await navigator.storage.estimate();
  return { usedBytes: est.usage ?? 0, quotaBytes: est.quota ?? 0 };
}

// ── export (JSON) ─────────────────────────────────────────────────────────────
export async function dbExport(): Promise<void> {
  const db = await getDb();
  const { rows: docs }   = await db.query(`SELECT * FROM documents`);
  const { rows: chunks } = await db.query(`SELECT id, doc_key, text, page FROM chunks`);
  const { rows: embs }   = await db.query<{ chunk_id: string; vector: Uint8Array | string }>(`SELECT * FROM embeddings`);
  const { rows: mems }   = await db.query<{ id: string; text: string; vector: Uint8Array | string; tags: string; created_at: number }>(`SELECT * FROM memories`);
  const snapshots        = await dbListSnapshots();

  const toB64 = (v: Uint8Array | string) =>
    typeof v === 'string' ? v : btoa(String.fromCharCode(...v));

  const payload = {
    version: 1,
    exportedAt: Date.now(),
    documents:  docs,
    chunks,
    embeddings: embs.map(e => ({ chunk_id: e.chunk_id, vector: toB64(e.vector) })),
    memories:   mems.map(m => ({ ...m, vector: toB64(m.vector) })),
    snapshots,
  };

  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement('a'), { href: url, download: 'pagehound-backup.json' });
  a.click();
  URL.revokeObjectURL(url);
}

// ── import (JSON) ─────────────────────────────────────────────────────────────
export async function dbImport(file: File): Promise<number> {
  const payload = JSON.parse(await file.text());
  if (payload.version !== 1) throw new Error('Unsupported backup version');

  const db = await getDb();
  let memoriesImported = 0;

  await db.transaction(async tx => {
    for (const doc of payload.documents ?? []) {
      await tx.query(
        `INSERT INTO documents (key, name, num_pages, file_size, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [doc.key, doc.name, doc.num_pages, doc.file_size, doc.created_at],
      );
    }
    for (const c of payload.chunks ?? []) {
      await tx.query(
        `INSERT INTO chunks (id, doc_key, text, page) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [c.id, c.doc_key, c.text, c.page],
      );
    }
    for (const e of payload.embeddings ?? []) {
      const bytes = Uint8Array.from(atob(e.vector), ch => ch.charCodeAt(0));
      await tx.query(
        `INSERT INTO embeddings (chunk_id, vector) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [e.chunk_id, bytes],
      );
    }
    for (const m of payload.memories ?? []) {
      const bytes = Uint8Array.from(atob(m.vector), ch => ch.charCodeAt(0));
      await tx.query(
        `INSERT INTO memories (id, text, vector, tags, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [m.id, m.text, bytes, m.tags ?? '', m.created_at],
      );
      memoriesImported++;
    }
  });

  return memoriesImported;
}
