/**
 * node:sqlite backend for the daemon.
 * Data stored at ~/.pagehound/memories.sqlite
 *
 * API is identical to the former PGlite version — all functions stay async
 * for caller compatibility even though the SQLite operations are synchronous.
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync }    from 'node:fs';
import { copyFile, unlink } from 'node:fs/promises';
import { join }         from 'node:path';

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
    created_at INTEGER NOT NULL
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
    chunk_id TEXT PRIMARY KEY,
    vector   BLOB NOT NULL
  );
  CREATE TABLE IF NOT EXISTS projects (
    id         TEXT    PRIMARY KEY,
    name       TEXT    NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS memories (
    id             TEXT    PRIMARY KEY,
    text           TEXT    NOT NULL,
    vector         BLOB    NOT NULL,
    tags           TEXT    NOT NULL DEFAULT '',
    created_at     INTEGER NOT NULL,
    deleted_at     INTEGER,
    deleted_by     TEXT,
    deleted_reason TEXT,
    project_id     TEXT,
    parent_id      TEXT,
    is_current     INTEGER NOT NULL DEFAULT 1,
    agent          TEXT,
    type           TEXT    NOT NULL DEFAULT 'fact',
    locked         INTEGER NOT NULL DEFAULT 0,
    conflict       INTEGER NOT NULL DEFAULT 0,
    completed_at   INTEGER
  );
  CREATE TABLE IF NOT EXISTS memory_relations (
    from_id       TEXT    NOT NULL,
    to_id         TEXT    NOT NULL,
    relation_type TEXT    NOT NULL,
    created_at    INTEGER NOT NULL,
    agent         TEXT,
    PRIMARY KEY (from_id, to_id, relation_type)
  );
`;

function tx(db, fn) {
  db.exec('BEGIN');
  try { fn(); db.exec('COMMIT'); }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

export async function initDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(join(dataDir, 'docs'), { recursive: true });
  const db = new DatabaseSync(join(dataDir, 'memories.sqlite'));
  db.exec(SCHEMA);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('PRAGMA foreign_keys=ON');
  return db;
}

// ── documents ─────────────────────────────────────────────────────────────────
export async function dbSaveDocument(db, docsDir, key, name, numPages, fileSize, chunks, embeddings, pageTexts, srcPath) {
  await copyFile(srcPath, join(docsDir, `${encodeURIComponent(key)}.pdf`));

  const insertDoc   = db.prepare(`INSERT INTO documents (key, name, num_pages, file_size, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET name = excluded.name`);
  const insertChunk = db.prepare(`INSERT INTO chunks (id, doc_key, text, page) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`);
  const insertEmb   = db.prepare(`INSERT INTO embeddings (chunk_id, vector) VALUES (?, ?) ON CONFLICT DO NOTHING`);
  const insertPage  = db.prepare(`INSERT INTO pages (id, doc_key, page, text) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`);

  tx(db, () => {
    insertDoc.run(key, name, numPages, fileSize, Date.now());
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      insertChunk.run(c.id, key, c.text, c.page);
      insertEmb.run(c.id, encodeVec(embeddings[i]));
    }
    for (const [page, text] of pageTexts.entries()) {
      insertPage.run(`${key}:${page}`, key, page, text);
    }
  });
}

export async function dbDeleteDocument(db, docsDir, key) {
  const getChunks   = db.prepare(`SELECT id FROM chunks WHERE doc_key = ?`);
  const deleteChunk = db.prepare(`DELETE FROM chunks WHERE doc_key = ?`);
  const deletePage  = db.prepare(`DELETE FROM pages  WHERE doc_key = ?`);
  const deleteDoc   = db.prepare(`DELETE FROM documents WHERE key = ?`);

  tx(db, () => {
    const ids = getChunks.all(key).map(r => r.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(', ');
      db.prepare(`DELETE FROM embeddings WHERE chunk_id IN (${ph})`).run(...ids);
    }
    deleteChunk.run(key);
    deletePage.run(key);
    deleteDoc.run(key);
  });

  try { await unlink(join(docsDir, `${encodeURIComponent(key)}.pdf`)); } catch { /* already gone */ }
}

export async function dbListDocuments(db) {
  const rows = db.prepare(`
    SELECT d.key, d.name, d.num_pages, COUNT(c.id) AS chunk_count
    FROM documents d LEFT JOIN chunks c ON c.doc_key = d.key
    GROUP BY d.key, d.name, d.num_pages
    ORDER BY d.created_at ASC
  `).all();
  return rows.map(r => ({
    key: r.key, name: r.name, numPages: r.num_pages, chunkCount: Number(r.chunk_count),
  }));
}

export async function dbGetPageText(db, docKey, page) {
  const row = db.prepare(`SELECT text FROM pages WHERE doc_key = ? AND page = ?`).get(docKey, page);
  return row ? row.text : null;
}

export async function dbLoadAllChunksAndEmbeddings(db) {
  const chunks = db.prepare(`
    SELECT c.id, c.doc_key, c.text, c.page, d.name AS doc_name
    FROM chunks c JOIN documents d ON d.key = c.doc_key
  `).all();
  if (!chunks.length) return { chunks: [], embeddings: [] };

  const ph = chunks.map(() => '?').join(', ');
  const embs = db.prepare(
    `SELECT chunk_id, vector FROM embeddings WHERE chunk_id IN (${ph})`
  ).all(...chunks.map(c => c.id));
  const embMap = new Map(embs.map(e => [e.chunk_id, decodeVec(e.vector)]));

  return {
    chunks:     chunks.map(c => ({ id: c.id, docKey: c.doc_key, name: c.doc_name, text: c.text, page: c.page })),
    embeddings: chunks.map(c => embMap.get(c.id) ?? []),
  };
}

// ── projects ──────────────────────────────────────────────────────────────────
export async function dbCreateProject(db, id, name) {
  db.prepare(`INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).run(id, name, Date.now());
}

export async function dbListProjectsWithCounts(db) {
  const rows = db.prepare(`
    SELECT p.id, p.name, p.created_at, COUNT(m.id) AS memory_count
    FROM projects p
    LEFT JOIN memories m ON m.project_id = p.id AND m.deleted_at IS NULL AND m.is_current = 1
    GROUP BY p.id, p.name, p.created_at
    ORDER BY p.created_at ASC
  `).all();
  return rows.map(r => ({ id: r.id, name: r.name, createdAt: r.created_at, memoryCount: Number(r.memory_count) }));
}

// ── memories ──────────────────────────────────────────────────────────────────
export async function dbSaveMemory(db, id, text, vector, tags, opts = {}) {
  const type      = opts.type ?? 'fact';
  const projectId = opts.projectId ?? null;

  const updateCurrent = db.prepare(
    `UPDATE memories SET is_current = 0
     WHERE type = 'current' AND project_id IS ? AND deleted_at IS NULL AND is_current = 1`
  );
  const insertMemory = db.prepare(
    `INSERT INTO memories (id, text, vector, tags, created_at, project_id, agent, type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET text = excluded.text, vector = excluded.vector,
       tags = excluded.tags, project_id = excluded.project_id,
       agent = excluded.agent, type = excluded.type`
  );

  tx(db, () => {
    if (type === 'current') updateCurrent.run(projectId);
    insertMemory.run(id, text, encodeVec(vector), tags.join(','), Date.now(),
                     projectId, opts.agent ?? null, type);
  });
}

export async function dbGetMemoriesByProjectAndType(db, projectId, type, excludeId) {
  const rows = db.prepare(
    `SELECT id, text, tags, created_at FROM memories
     WHERE type = ? AND project_id IS ? AND deleted_at IS NULL AND is_current = 1 AND id != ?
     ORDER BY created_at DESC`
  ).all(type, projectId ?? null, excludeId);
  return rows.map(r => ({
    id: r.id, text: r.text,
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at,
  }));
}

export async function dbUpdateMemory(db, oldId, newId, text, vector, tags, opts = {}) {
  const setOld    = db.prepare(`UPDATE memories SET is_current = 0 WHERE id = ?`);
  const insertNew = db.prepare(
    `INSERT INTO memories (id, text, vector, tags, created_at, project_id, agent, type, parent_id, is_current)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
  );

  tx(db, () => {
    setOld.run(oldId);
    insertNew.run(newId, text, encodeVec(vector), tags.join(','), Date.now(),
                  opts.projectId ?? null, opts.agent ?? null, opts.type ?? 'fact', oldId);
  });
}

export async function dbGetMemoryHistory(db, id) {
  const getOne = db.prepare(
    `SELECT id, text, tags, created_at, is_current, parent_id, agent FROM memories WHERE id = ?`
  );
  const result = [];
  let currentId = id;
  while (currentId) {
    const r = getOne.get(currentId);
    if (!r) break;
    result.push({
      id: r.id, text: r.text,
      tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
      createdAt: r.created_at, isCurrent: Boolean(r.is_current),
      parentId: r.parent_id, agent: r.agent,
    });
    currentId = r.parent_id;
  }
  return result;
}

export async function dbGetMemoryType(db, id) {
  const row = db.prepare(`SELECT type FROM memories WHERE id = ?`).get(id);
  return row ? row.type : null;
}

export async function dbSoftDeleteMemory(db, id, deletedBy, reason) {
  db.prepare(
    `UPDATE memories SET deleted_at = ?, deleted_by = ?, deleted_reason = ? WHERE id = ?`
  ).run(Date.now(), deletedBy, reason ?? null, id);
}

export async function dbLoadAllCurrentMemories(db) {
  const rows = db.prepare(
    `SELECT id, text, vector, tags, created_at, project_id, type FROM memories
     WHERE deleted_at IS NULL AND is_current = 1 ORDER BY created_at DESC`
  ).all();
  return rows.map(r => ({
    id: r.id, text: r.text, vector: decodeVec(r.vector),
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at, projectId: r.project_id, type: r.type,
  }));
}

export async function dbRelateMemories(db, fromId, toId, relationType, agent) {
  db.prepare(
    `INSERT INTO memory_relations (from_id, to_id, relation_type, created_at, agent)
     VALUES (?, ?, ?, ?, ?) ON CONFLICT(from_id, to_id, relation_type) DO NOTHING`
  ).run(fromId, toId, relationType, Date.now(), agent ?? null);
}

export async function dbGetRelatedMemories(db, id) {
  const outRows = db.prepare(`
    SELECT m.id, m.text, m.tags, m.created_at, r.relation_type, r.agent
    FROM memory_relations r JOIN memories m ON m.id = r.to_id
    WHERE r.from_id = ? AND m.deleted_at IS NULL
  `).all(id);
  const incRows = db.prepare(`
    SELECT m.id, m.text, m.tags, m.created_at, r.relation_type, r.agent
    FROM memory_relations r JOIN memories m ON m.id = r.from_id
    WHERE r.to_id = ? AND m.deleted_at IS NULL
  `).all(id);
  const fmt = (rows, direction) => rows.map(r => ({
    id: r.id, text: r.text,
    tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
    createdAt: r.created_at, relationType: r.relation_type, direction, agent: r.agent,
  }));
  return [...fmt(outRows, 'outgoing'), ...fmt(incRows, 'incoming')];
}

export async function dbGetMemorySummary(db) {
  const typeRows = db.prepare(
    `SELECT type, COUNT(*) AS cnt FROM memories WHERE deleted_at IS NULL AND is_current = 1 GROUP BY type`
  ).all();
  const projRows = db.prepare(`
    SELECT m.project_id, p.name, COUNT(*) AS cnt
    FROM memories m LEFT JOIN projects p ON p.id = m.project_id
    WHERE m.deleted_at IS NULL AND m.is_current = 1
    GROUP BY m.project_id, p.name
  `).all();
  const tagRows = db.prepare(
    `SELECT tags FROM memories WHERE deleted_at IS NULL AND is_current = 1 AND tags != ''`
  ).all();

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
  db.prepare(`UPDATE memories SET completed_at = ? WHERE id = ?`).run(Date.now(), id);
}

// Map get_project_context type aliases to the actual DB type(s) they cover.
const TYPE_ALIASES = {
  architecture: ['architecture', 'architectural_decision'],
  decision:     ['decision', 'architectural_decision'],
};

export async function dbGetProjectContext(db, projectId, type) {
  if (type) {
    const dbTypes = TYPE_ALIASES[type] ?? [type];
    const placeholders = dbTypes.map(() => '?').join(', ');
    const rows = db.prepare(
      `SELECT id, text, tags, created_at, type, completed_at, parent_id
       FROM memories WHERE project_id = ? AND type IN (${placeholders})
         AND deleted_at IS NULL AND is_current = 1 ORDER BY created_at DESC`
    ).all(projectId, ...dbTypes);
    const items = rows.map(r => ({
      id: r.id, shortId: r.id.slice(0, 8), text: r.text,
      tags: r.tags ? r.tags.split(',').filter(Boolean) : [],
      createdAt: r.created_at, type: r.type, completedAt: r.completed_at, parentId: r.parent_id,
    }));
    return { project: projectId, type, count: items.length, items };
  }

  const rows = db.prepare(
    `SELECT id, text, tags, created_at, type, completed_at
     FROM memories WHERE project_id = ? AND deleted_at IS NULL AND is_current = 1
     ORDER BY type, created_at DESC`
  ).all(projectId);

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
