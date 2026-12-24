/**
 * PGlite (PostgreSQL in WASM) — Node.js filesystem backend.
 * Data stored at ~/.pagehound/pgdata/
 *
 * Port of browser/src/storage.ts with:
 *   - Filesystem path instead of idb://
 *   - node:fs/promises for PDF file storage
 *   - Buffer instead of Uint8Array for binary data
 */
import { PGlite }                   from '@electric-sql/pglite';
import { mkdirSync }                from 'node:fs';
import { copyFile, rm, unlink }     from 'node:fs/promises';
import { join }                     from 'node:path';

// ── vector encoding ───────────────────────────────────────────────────────────
export function encodeVec(emb) {
  const f32 = new Float32Array(emb);
  return Buffer.from(f32.buffer);
}

export function decodeVec(data) {
  if (typeof data === 'string') {
    const hex = data.startsWith('\\x') ? data.slice(2) : data;
    data = Buffer.from(hex, 'hex');
  }
  const buf = new ArrayBuffer(data.byteLength);
  new Uint8Array(buf).set(data);
  return Array.from(new Float32Array(buf));
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS documents (
    key        TEXT    PRIMARY KEY,
    name       TEXT    NOT NULL,
    num_pages  INTEGER NOT NULL,
    file_size  INTEGER NOT NULL,
    created_at BIGINT  NOT NULL
  );
  CREATE TABLE IF NOT EXISTS pages (
    id      TEXT    PRIMARY KEY,
    doc_key TEXT    NOT NULL,
    page    INTEGER NOT NULL,
    text    TEXT    NOT NULL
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
    id             TEXT    PRIMARY KEY,
    text           TEXT    NOT NULL,
    vector         BYTEA   NOT NULL,
    tags           TEXT    NOT NULL DEFAULT '',
    created_at     BIGINT  NOT NULL,
    deleted_at     BIGINT,
    deleted_by     TEXT,
    deleted_reason TEXT,
    project_id     TEXT,
    parent_id      TEXT,
    is_current     BOOLEAN NOT NULL DEFAULT TRUE,
    agent          TEXT,
    type           TEXT    NOT NULL DEFAULT 'fact',
    locked         BOOLEAN NOT NULL DEFAULT FALSE,
    conflict       BOOLEAN NOT NULL DEFAULT FALSE,
    completed_at   BIGINT
  );
  CREATE TABLE IF NOT EXISTS memory_relations (
    from_id       TEXT   NOT NULL,
    to_id         TEXT   NOT NULL,
    relation_type TEXT   NOT NULL,
    created_at    BIGINT NOT NULL,
    agent         TEXT,
    PRIMARY KEY (from_id, to_id, relation_type)
  );
`;

export async function initDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'docs'), { recursive: true });
  const pgDir = join(dataDir, 'pgdata');
  mkdirSync(pgDir, { recursive: true });
  const db = new PGlite(pgDir);
  await db.exec(SCHEMA);
  return db;
}

// ── documents ─────────────────────────────────────────────────────────────────
export async function dbSaveDocument(db, docsDir, key, name, numPages, fileSize, chunks, embeddings, pageTexts, srcPath) {
  // Copy from source path — no PDF binary ever loaded into the Node.js heap.
  await copyFile(srcPath, join(docsDir, `${encodeURIComponent(key)}.pdf`));

  await db.transaction(async tx => {
    await tx.query(
      `INSERT INTO documents (key, name, num_pages, file_size, created_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (key) DO UPDATE SET name = EXCLUDED.name`,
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
    for (const [page, text] of pageTexts.entries()) {
      await tx.query(
        `INSERT INTO pages (id, doc_key, page, text) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`,
        [`${key}:${page}`, key, page, text],
      );
    }
  });
}

export async function dbDeleteDocument(db, docsDir, key) {
  await db.transaction(async tx => {
    const { rows: chunkRows } = await tx.query(`SELECT id FROM chunks WHERE doc_key = $1`, [key]);
    const ids = chunkRows.map(r => r.id);
    if (ids.length) {
      const ph = ids.map((_, i) => `$${i + 1}`).join(', ');
      await tx.query(`DELETE FROM embeddings WHERE chunk_id IN (${ph})`, ids);
    }
    await tx.query(`DELETE FROM chunks WHERE doc_key = $1`, [key]);
    await tx.query(`DELETE FROM pages  WHERE doc_key = $1`, [key]);
    await tx.query(`DELETE FROM documents WHERE key  = $1`, [key]);
  });
  try { await unlink(join(docsDir, `${encodeURIComponent(key)}.pdf`)); } catch { /* already gone */ }
}

export async function dbListDocuments(db) {
  const { rows } = await db.query(`
    SELECT d.key, d.name, d.num_pages, COUNT(c.id) AS chunk_count
    FROM documents d LEFT JOIN chunks c ON c.doc_key = d.key
    GROUP BY d.key, d.name, d.num_pages
    ORDER BY d.created_at ASC
  `);
  return rows.map(r => ({
    key: r.key, name: r.name, numPages: r.num_pages, chunkCount: Number(r.chunk_count),
  }));
}

export async function dbGetPageText(db, docKey, page) {
  const { rows } = await db.query(
    `SELECT text FROM pages WHERE doc_key = $1 AND page = $2`,
    [docKey, page],
  );
  return rows.length ? rows[0].text : null;
}

/** Returns all chunks+embeddings+docName for rebuilding the in-memory search index. */
export async function dbLoadAllChunksAndEmbeddings(db) {
  const { rows: chunks } = await db.query(`
    SELECT c.id, c.doc_key, c.text, c.page, d.name AS doc_name
    FROM chunks c JOIN documents d ON d.key = c.doc_key
  `);
  if (!chunks.length) return { chunks: [], embeddings: [] };

  const ph = chunks.map((_, i) => `$${i + 1}`).join(', ');
  const { rows: embs } = await db.query(
    `SELECT chunk_id, vector FROM embeddings WHERE chunk_id IN (${ph})`,
    chunks.map(c => c.id),
  );
  const embMap = new Map(embs.map(e => [e.chunk_id, decodeVec(e.vector)]));

  return {
    chunks:     chunks.map(c => ({ id: c.id, docKey: c.doc_key, name: c.doc_name, text: c.text, page: c.page })),
    embeddings: chunks.map(c => embMap.get(c.id) ?? []),
  };
}

// ── projects ──────────────────────────────────────────────────────────────────
export async function dbCreateProject(db, id, name) {
  await db.query(
    `INSERT INTO projects (id, name, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
    [id, name, Date.now()],
  );
}

export async function dbListProjectsWithCounts(db) {
  const { rows } = await db.query(`
    SELECT p.id, p.name, p.created_at, COUNT(m.id) AS memory_count
    FROM projects p
    LEFT JOIN memories m ON m.project_id = p.id AND m.deleted_at IS NULL AND m.is_current = TRUE
    GROUP BY p.id, p.name, p.created_at
    ORDER BY p.created_at ASC
  `);
  return rows.map(r => ({ id: r.id, name: r.name, createdAt: r.created_at, memoryCount: Number(r.memory_count) }));
}

// ── memories ──────────────────────────────────────────────────────────────────
export async function dbSaveMemory(db, id, text, vector, tags, opts = {}) {
  const type = opts.type ?? 'fact';
  await db.transaction(async tx => {
    if (type === 'current') {
      await tx.query(
        `UPDATE memories SET is_current = FALSE
         WHERE type = 'current' AND project_id IS NOT DISTINCT FROM $1
           AND deleted_at IS NULL AND is_current = TRUE`,
        [opts.projectId ?? null],
      );
    }
    await tx.query(
      `INSERT INTO memories (id, text, vector, tags, created_at, project_id, agent, type)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (id) DO UPDATE SET text = EXCLUDED.text, vector = EXCLUDED.vector,
         tags = EXCLUDED.tags, project_id = EXCLUDED.project_id, agent = EXCLUDED.agent, type = EXCLUDED.type`,
      [id, text, encodeVec(vector), tags.join(','), Date.now(),
       opts.projectId ?? null, opts.agent ?? null, type],
    );
  });
}

export async function dbGetMemoriesByProjectAndType(db, projectId, type, excludeId) {
  const { rows } = await db.query(
    `SELECT id, text, tags, created_at FROM memories
     WHERE type = $1 AND project_id IS NOT DISTINCT FROM $2
       AND deleted_at IS NULL AND is_current = TRUE AND id != $3
     ORDER BY created_at DESC`,
    [type, projectId ?? null, excludeId],
  );
  return rows.map(r => ({
    id: r.id, text: r.text,
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at,
  }));
}

export async function dbUpdateMemory(db, oldId, newId, text, vector, tags, opts = {}) {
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

export async function dbGetMemoryHistory(db, id) {
  const result = [];
  let currentId = id;
  while (currentId) {
    const { rows } = await db.query(
      `SELECT id, text, tags, created_at, is_current, parent_id, agent FROM memories WHERE id = $1`,
      [currentId],
    );
    if (!rows.length) break;
    const r = rows[0];
    result.push({
      id: r.id, text: r.text,
      tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
      createdAt: r.created_at, isCurrent: r.is_current, parentId: r.parent_id, agent: r.agent,
    });
    currentId = r.parent_id;
  }
  return result;
}

export async function dbGetMemoryType(db, id) {
  const { rows } = await db.query(`SELECT type FROM memories WHERE id = $1`, [id]);
  return rows.length ? rows[0].type : null;
}

export async function dbSoftDeleteMemory(db, id, deletedBy, reason) {
  await db.query(
    `UPDATE memories SET deleted_at = $1, deleted_by = $2, deleted_reason = $3 WHERE id = $4`,
    [Date.now(), deletedBy, reason ?? null, id],
  );
}

export async function dbLoadAllCurrentMemories(db) {
  const { rows } = await db.query(
    `SELECT id, text, vector, tags, created_at, project_id, type FROM memories
     WHERE deleted_at IS NULL AND is_current = TRUE ORDER BY created_at DESC`,
  );
  return rows.map(r => ({
    id: r.id, text: r.text, vector: decodeVec(r.vector),
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at, projectId: r.project_id, type: r.type,
  }));
}

export async function dbRelateMemories(db, fromId, toId, relationType, agent) {
  await db.query(
    `INSERT INTO memory_relations (from_id, to_id, relation_type, created_at, agent)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT (from_id, to_id, relation_type) DO NOTHING`,
    [fromId, toId, relationType, Date.now(), agent ?? null],
  );
}

export async function dbGetRelatedMemories(db, id) {
  const { rows: out } = await db.query(`
    SELECT m.id, m.text, m.tags, m.created_at, r.relation_type, r.agent
    FROM memory_relations r JOIN memories m ON m.id = r.to_id
    WHERE r.from_id = $1 AND m.deleted_at IS NULL
  `, [id]);
  const { rows: inc } = await db.query(`
    SELECT m.id, m.text, m.tags, m.created_at, r.relation_type, r.agent
    FROM memory_relations r JOIN memories m ON m.id = r.from_id
    WHERE r.to_id = $1 AND m.deleted_at IS NULL
  `, [id]);
  const fmt = (rows, direction) => rows.map(r => ({
    id: r.id, text: r.text,
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at, relationType: r.relation_type, direction, agent: r.agent,
  }));
  return [...fmt(out, 'outgoing'), ...fmt(inc, 'incoming')];
}

export async function dbGetMemorySummary(db) {
  const { rows: typeRows } = await db.query(
    `SELECT type, COUNT(*) AS cnt FROM memories WHERE deleted_at IS NULL AND is_current = TRUE GROUP BY type`,
  );
  const { rows: projRows } = await db.query(`
    SELECT m.project_id, p.name, COUNT(*) AS cnt
    FROM memories m LEFT JOIN projects p ON p.id = m.project_id
    WHERE m.deleted_at IS NULL AND m.is_current = TRUE
    GROUP BY m.project_id, p.name
  `);
  const { rows: tagRows } = await db.query(
    `SELECT tags FROM memories WHERE deleted_at IS NULL AND is_current = TRUE AND tags != ''`,
  );

  const byType = {};
  let total = 0;
  for (const r of typeRows) { byType[r.type] = Number(r.cnt); total += Number(r.cnt); }

  const byProject = {};
  for (const r of projRows) {
    byProject[r.name ?? r.project_id ?? '(none)'] = Number(r.cnt);
  }

  const tagCounts = new Map();
  for (const r of tagRows) {
    for (const tag of r.tags.split(',').filter(Boolean)) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  const topTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1]).slice(0, 10)
    .map(([tag, count]) => ({ tag, count }));

  return { total, byType, byProject, topTags };
}

export async function dbCompletePlanItem(db, id) {
  await db.query(`UPDATE memories SET completed_at = $1 WHERE id = $2`, [Date.now(), id]);
}

// Map get_project_context type aliases to the actual DB type(s) they cover.
const TYPE_ALIASES = {
  architecture: ['architecture', 'architectural_decision'],
  decision:     ['decision', 'architectural_decision'],
};

export async function dbGetProjectContext(db, projectId, type) {
  if (type) {
    const dbTypes = TYPE_ALIASES[type] ?? [type];
    const placeholders = dbTypes.map((_, i) => `$${i + 2}`).join(', ');
    const { rows } = await db.query(
      `SELECT id, text, tags, created_at, type, completed_at, parent_id
       FROM memories WHERE project_id = $1 AND type IN (${placeholders})
         AND deleted_at IS NULL AND is_current = TRUE ORDER BY created_at DESC`,
      [projectId, ...dbTypes],
    );
    const items = rows.map(r => ({
      id: r.id, shortId: r.id.slice(0, 8), text: r.text,
      tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
      createdAt: r.created_at, type: r.type, completedAt: r.completed_at, parentId: r.parent_id,
    }));
    return { project: projectId, type, count: items.length, items };
  }

  const { rows } = await db.query(
    `SELECT id, text, tags, created_at, type, completed_at
     FROM memories WHERE project_id = $1 AND deleted_at IS NULL AND is_current = TRUE
     ORDER BY type, created_at DESC`,
    [projectId],
  );

  const DISPLAY_TYPE = { architectural_decision: 'architecture' };
  const counts = {};
  for (const r of rows) {
    const t = DISPLAY_TYPE[r.type] ?? r.type;
    counts[t] = (counts[t] ?? 0) + 1;
  }
  const countLine = Object.entries(counts).map(([t, n]) => `${t}(${n})`).join(' · ');
  const currentRow = rows.find(r => r.type === 'current');
  const nowLine    = currentRow ? `NOW: ${currentRow.text.slice(0, 80)}` : '';

  const items = rows.map(r => ({
    id: r.id, shortId: r.id.slice(0, 8),
    text: r.text.slice(0, 60) + (r.text.length > 60 ? '…' : ''),
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at, type: r.type, completedAt: r.completed_at, parentId: null,
  }));

  return { project: projectId, type: null, count: items.length, items,
           summary: [nowLine, countLine].filter(Boolean).join('\n') };
}
