/**
 * Tests for storage.ts:
 *   dbCreateProject      — INSERT into projects, ignore duplicate
 *   dbListProjects       — SELECT ordered by created_at ASC
 *   dbSaveMemory         — INSERT with new fields (project_id, agent, type)
 *   dbSaveSnapshot       — write point-in-time backup to OPFS
 *   dbSoftDeleteMemory   — soft delete (UPDATE) with auto-snapshot, never hard DELETE
 *   dbRestoreDeletedMemory — clear deletion markers
 *   dbLoadAllMemories    — only returns alive (non-deleted) memories
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── OPFS mock ─────────────────────────────────────────────────────────────────
// Must be set up before importing storage.ts so navigator.storage is available.

const writtenData: string[] = [];
const mockWrite    = vi.fn().mockImplementation(async (data: string) => { writtenData.push(data); });
const mockClose    = vi.fn().mockResolvedValue(undefined);
const mockWritable = { write: mockWrite, close: mockClose };

const mockFileHandle = {
  createWritable: vi.fn().mockResolvedValue(mockWritable),
  getFile:        vi.fn().mockResolvedValue(new Blob(['{}'])),
};
// entries() yields [name, handle] pairs — mirrors FileSystemDirectoryHandle.entries()
function makeAsyncIterator(fnames: string[]) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() { return this; },
    async next() {
      return i < fnames.length
        ? { value: [fnames[i++], {}] as [string, object], done: false as const }
        : { value: ['', {}]        as [string, object], done: true  as const };
    },
  };
}

const mockSnapDir = {
  getFileHandle: vi.fn().mockResolvedValue(mockFileHandle),
  removeEntry:   vi.fn().mockResolvedValue(undefined),
  entries:       vi.fn().mockReturnValue(makeAsyncIterator([])),
};
const mockPdfDir  = {
  getFileHandle: vi.fn().mockResolvedValue(mockFileHandle),
  removeEntry:   vi.fn().mockResolvedValue(undefined),
};
const mockRoot = {
  getDirectoryHandle: vi.fn().mockImplementation(async (name: string) =>
    name === 'pagehound-snapshots' ? mockSnapDir : mockPdfDir,
  ),
};

Object.defineProperty(global, 'navigator', {
  value: {
    storage: {
      getDirectory: vi.fn().mockResolvedValue(mockRoot),
      estimate:     vi.fn().mockResolvedValue({ usage: 1024, quota: 1_000_000 }),
    },
  },
  writable: true,
});

// ── PGlite mock ───────────────────────────────────────────────────────────────
// Track every SQL call in order so we can assert on sequence.

const sqlLog: Array<{ sql: string; params: unknown[] }> = [];

const mockQuery = vi.fn().mockImplementation(async (sql: string, params: unknown[] = []) => {
  sqlLog.push({ sql: sql.trim(), params });
  return { rows: [] };
});

const mockExec = vi.fn().mockResolvedValue(undefined);

vi.mock('@electric-sql/pglite', () => ({
  PGlite: vi.fn().mockImplementation(function (this: Record<string, unknown>) {
    this['exec']        = mockExec;
    this['query']       = mockQuery;
    this['transaction'] = vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<void>) =>
      fn({ query: mockQuery }),
    );
  }),
}));

// ── import after mocks are in place ──────────────────────────────────────────
import {
  dbCreateProject,
  dbListProjects,
  dbListProjectsWithCounts,
  dbRelateMemories,
  dbGetRelatedMemories,
  dbSaveMemory,
  dbUpdateMemory,
  dbGetMemoryHistory,
  dbGetDeletedMemories,
  dbSaveSnapshot,
  dbSoftDeleteMemory,
  dbRestoreDeletedMemory,
  dbLoadAllMemories,
  dbGetMemorySummary,
  dbGetMemoriesByProjectAndType,
  dbListSnapshots,
  dbDeleteSnapshot,
  dbPruneOldSnapshots,
  dbCompletePlanItem,
  dbGetProjectContext,
  dbSaveDocument,
  dbDeleteDocument,
  dbLoadAllDocuments,
  dbStorageStats,
  dbExport,
  dbImport,
} from './storage';

// ── helpers ───────────────────────────────────────────────────────────────────
function resetLogs() {
  sqlLog.length    = 0;
  writtenData.length = 0;
  mockWrite.mockClear();
  mockQuery.mockClear();
  mockSnapDir.removeEntry.mockClear();
  mockSnapDir.entries.mockClear();
  mockSnapDir.entries.mockReturnValue(makeAsyncIterator([]));
  // restore default mock implementation after per-test overrides
  mockQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    sqlLog.push({ sql: sql.trim(), params });
    return { rows: [] };
  });
}

function findQuery(fragment: string) {
  return sqlLog.find(q => q.sql.includes(fragment));
}

// ── dbCreateProject ───────────────────────────────────────────────────────────
describe('dbCreateProject', () => {
  beforeEach(resetLogs);

  it('inserts into projects table', async () => {
    await dbCreateProject('proj-1', 'My Project');
    const q = findQuery('INSERT INTO projects');
    expect(q).toBeDefined();
  });

  it('passes id and name as params', async () => {
    await dbCreateProject('proj-abc', 'Alpha');
    const q = findQuery('INSERT INTO projects');
    expect(q!.params[0]).toBe('proj-abc');
    expect(q!.params[1]).toBe('Alpha');
  });

  it('sets created_at to a current timestamp', async () => {
    const before = Date.now();
    await dbCreateProject('proj-1', 'Test');
    const q = findQuery('INSERT INTO projects');
    const ts = q!.params[2] as number;
    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(Date.now());
  });

  it('uses ON CONFLICT DO NOTHING (no duplicate error)', async () => {
    await dbCreateProject('proj-1', 'Test');
    const q = findQuery('INSERT INTO projects');
    expect(q?.sql).toContain('ON CONFLICT DO NOTHING');
  });
});

// ── dbListProjects ────────────────────────────────────────────────────────────
describe('dbListProjects', () => {
  beforeEach(resetLogs);

  it('selects from projects table', async () => {
    await dbListProjects();
    const q = findQuery('FROM projects');
    expect(q).toBeDefined();
  });

  it('orders by created_at ASC', async () => {
    await dbListProjects();
    const q = findQuery('FROM projects');
    expect(q?.sql).toContain('ORDER BY created_at ASC');
  });

  it('returns empty array when no projects exist', async () => {
    const result = await dbListProjects();
    expect(result).toEqual([]);
  });

  it('maps rows to { id, name, createdAt }', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return {
        rows: [
          { id: 'p1', name: 'Alpha', created_at: 1000 },
          { id: 'p2', name: 'Beta',  created_at: 2000 },
        ],
      };
    });
    const result = await dbListProjects();
    expect(result).toHaveLength(2);
    expect(result[0]).toEqual({ id: 'p1', name: 'Alpha', createdAt: 1000 });
    expect(result[1]).toEqual({ id: 'p2', name: 'Beta',  createdAt: 2000 });
  });
});

// ── dbRelateMemories ──────────────────────────────────────────────────────────
describe('dbRelateMemories', () => {
  beforeEach(resetLogs);

  it('inserts into memory_relations table', async () => {
    await dbRelateMemories('mem-a', 'mem-b', 'SUPERSEDES');
    const q = findQuery('INSERT INTO memory_relations');
    expect(q).toBeDefined();
  });

  it('stores from_id, to_id, relation_type as params', async () => {
    await dbRelateMemories('mem-a', 'mem-b', 'SUPERSEDES');
    const q = findQuery('INSERT INTO memory_relations');
    expect(q!.params[0]).toBe('mem-a');
    expect(q!.params[1]).toBe('mem-b');
    expect(q!.params[2]).toBe('SUPERSEDES');
  });

  it('stores agent when provided', async () => {
    await dbRelateMemories('mem-a', 'mem-b', 'RELATES_TO', 'claude');
    const q = findQuery('INSERT INTO memory_relations');
    expect(q!.params[4]).toBe('claude');
  });

  it('stores null agent when not provided', async () => {
    await dbRelateMemories('mem-a', 'mem-b', 'RELATES_TO');
    const q = findQuery('INSERT INTO memory_relations');
    expect(q!.params[4]).toBeNull();
  });

  it('uses ON CONFLICT DO NOTHING (idempotent)', async () => {
    await dbRelateMemories('mem-a', 'mem-b', 'CONTRADICTS');
    const q = findQuery('INSERT INTO memory_relations');
    expect(q?.sql).toContain('ON CONFLICT');
    expect(q?.sql).toContain('DO NOTHING');
  });

  it('works for all four relation types', async () => {
    for (const type of ['SUPERSEDES', 'RELATES_TO', 'CONTRADICTS', 'PART_OF'] as const) {
      resetLogs();
      await dbRelateMemories('a', 'b', type);
      const q = findQuery('INSERT INTO memory_relations');
      expect(q!.params[2]).toBe(type);
    }
  });
});

// ── dbGetRelatedMemories ──────────────────────────────────────────────────────
describe('dbGetRelatedMemories', () => {
  beforeEach(resetLogs);

  it('issues two queries: one outgoing, one incoming', async () => {
    await dbGetRelatedMemories('mem-1');
    const queries = sqlLog.filter(q => q.sql.includes('memory_relations'));
    expect(queries).toHaveLength(2);
  });

  it('outgoing query uses from_id = $1 with the given id', async () => {
    await dbGetRelatedMemories('mem-1');
    const q = sqlLog.find(q => q.sql.includes('r.from_id = $1'));
    expect(q).toBeDefined();
    expect(q!.params[0]).toBe('mem-1');
  });

  it('incoming query uses to_id = $1 with the given id', async () => {
    await dbGetRelatedMemories('mem-1');
    const q = sqlLog.find(q => q.sql.includes('r.to_id = $1'));
    expect(q).toBeDefined();
    expect(q!.params[0]).toBe('mem-1');
  });

  it('filters out soft-deleted memories (deleted_at IS NULL)', async () => {
    await dbGetRelatedMemories('mem-1');
    const queries = sqlLog.filter(q => q.sql.includes('memory_relations'));
    for (const q of queries) expect(q.sql).toContain('deleted_at IS NULL');
  });

  it('returns empty array when no relations exist', async () => {
    const result = await dbGetRelatedMemories('mem-1');
    expect(result).toEqual([]);
  });

  it('maps outgoing rows with direction "outgoing"', async () => {
    // First call = outgoing query
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return {
          rows: [{ id: 'mem-2', text: 'old decision', tags: '', created_at: 1000,
                   relation_type: 'SUPERSEDES', agent: 'claude' }],
        };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      });

    const result = await dbGetRelatedMemories('mem-1');
    expect(result).toHaveLength(1);
    expect(result[0].direction).toBe('outgoing');
    expect(result[0].relationType).toBe('SUPERSEDES');
    expect(result[0].id).toBe('mem-2');
    expect(result[0].agent).toBe('claude');
  });

  it('maps incoming rows with direction "incoming"', async () => {
    // First call = outgoing (empty), second = incoming
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return {
          rows: [{ id: 'mem-3', text: 'newer decision', tags: 'arch', created_at: 2000,
                   relation_type: 'SUPERSEDES', agent: 'codex' }],
        };
      });

    const result = await dbGetRelatedMemories('mem-1');
    expect(result).toHaveLength(1);
    expect(result[0].direction).toBe('incoming');
    expect(result[0].tags).toEqual(['arch']);
  });
});

// ── dbListProjectsWithCounts ──────────────────────────────────────────────────
describe('dbListProjectsWithCounts', () => {
  beforeEach(resetLogs);

  it('queries projects with LEFT JOIN on memories', async () => {
    await dbListProjectsWithCounts();
    const q = findQuery('FROM projects');
    expect(q?.sql).toContain('LEFT JOIN memories');
  });

  it('filters joined memories by deleted_at IS NULL', async () => {
    await dbListProjectsWithCounts();
    const q = findQuery('FROM projects');
    expect(q?.sql).toContain('deleted_at IS NULL');
  });

  it('filters joined memories by is_current = TRUE', async () => {
    await dbListProjectsWithCounts();
    const q = findQuery('FROM projects');
    expect(q?.sql).toContain('is_current = TRUE');
  });

  it('orders by created_at ASC', async () => {
    await dbListProjectsWithCounts();
    const q = findQuery('FROM projects');
    expect(q?.sql).toContain('ORDER BY p.created_at ASC');
  });

  it('maps memory_count to number', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return {
        rows: [{ id: 'p1', name: 'Alpha', created_at: 1000, memory_count: '3' }],
      };
    });
    const result = await dbListProjectsWithCounts();
    expect(result[0].memoryCount).toBe(3);
    expect(typeof result[0].memoryCount).toBe('number');
  });
});

// ── dbSaveMemory ──────────────────────────────────────────────────────────────
describe('dbSaveMemory', () => {
  beforeEach(resetLogs);

  it('inserts into memories table', async () => {
    await dbSaveMemory('m1', 'hello', [0.1], []);
    const q = findQuery('INSERT INTO memories');
    expect(q).toBeDefined();
  });

  it('stores project_id when provided', async () => {
    await dbSaveMemory('m1', 'hello', [0.1], [], { projectId: 'proj-1' });
    const q = findQuery('INSERT INTO memories');
    expect(q!.params).toContain('proj-1');
  });

  it('stores null project_id when not provided', async () => {
    await dbSaveMemory('m1', 'hello', [0.1], []);
    const q = findQuery('INSERT INTO memories');
    expect(q!.params).toContain(null);
  });

  it('stores agent when provided', async () => {
    await dbSaveMemory('m1', 'hello', [0.1], [], { agent: 'claude' });
    const q = findQuery('INSERT INTO memories');
    expect(q!.params).toContain('claude');
  });

  it('stores type when provided', async () => {
    await dbSaveMemory('m1', 'hello', [0.1], [], { type: 'preference' });
    const q = findQuery('INSERT INTO memories');
    expect(q!.params).toContain('preference');
  });

  it('defaults type to fact when not provided', async () => {
    await dbSaveMemory('m1', 'hello', [0.1], []);
    const q = findQuery('INSERT INTO memories');
    expect(q!.params).toContain('fact');
  });
});

// ── dbUpdateMemory ────────────────────────────────────────────────────────────
describe('dbUpdateMemory', () => {
  beforeEach(resetLogs);

  it('marks old row as is_current = FALSE', async () => {
    await dbUpdateMemory('old-id', 'new-id', 'updated text', [0.1], []);
    const q = findQuery('UPDATE memories SET is_current');
    expect(q).toBeDefined();
    expect(q!.params[0]).toBe('old-id');
  });

  it('inserts new row with is_current = TRUE', async () => {
    await dbUpdateMemory('old-id', 'new-id', 'updated text', [0.1], []);
    const q = findQuery('INSERT INTO memories');
    expect(q?.sql).toContain('is_current');
    expect(q?.sql).toContain('TRUE');
  });

  it('sets parent_id on the new row to the old id', async () => {
    await dbUpdateMemory('old-id', 'new-id', 'text', [0.1], []);
    const q = findQuery('INSERT INTO memories');
    expect(q!.params).toContain('old-id');
  });

  it('new row uses the new id', async () => {
    await dbUpdateMemory('old-id', 'new-id', 'text', [0.1], []);
    const q = findQuery('INSERT INTO memories');
    expect(q!.params[0]).toBe('new-id');
  });

  it('stores agent on new row', async () => {
    await dbUpdateMemory('old-id', 'new-id', 'text', [0.1], [], { agent: 'claude' });
    const q = findQuery('INSERT INTO memories');
    expect(q!.params).toContain('claude');
  });

  it('runs both queries inside a transaction', async () => {
    // transaction mock calls the fn with { query: mockQuery }
    // so both queries still appear in sqlLog — just verify both are present
    await dbUpdateMemory('old-id', 'new-id', 'text', [0.1], []);
    expect(findQuery('UPDATE memories SET is_current')).toBeDefined();
    expect(findQuery('INSERT INTO memories')).toBeDefined();
  });
});

// ── dbGetMemoryHistory ────────────────────────────────────────────────────────
describe('dbGetMemoryHistory', () => {
  beforeEach(resetLogs);

  it('queries by id', async () => {
    await dbGetMemoryHistory('mem-1');
    const q = findQuery('FROM memories WHERE id');
    expect(q).toBeDefined();
    expect(q!.params[0]).toBe('mem-1');
  });

  it('returns empty array when memory not found', async () => {
    const result = await dbGetMemoryHistory('ghost');
    expect(result).toEqual([]);
  });

  it('returns single entry for memory with no parent', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return {
        rows: [{ id: 'mem-1', text: 'hello', tags: '', created_at: 1000,
                 is_current: true, parent_id: null, agent: 'claude' }],
      };
    });
    const result = await dbGetMemoryHistory('mem-1');
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('mem-1');
    expect(result[0].parentId).toBeNull();
    expect(result[0].isCurrent).toBe(true);
    expect(result[0].agent).toBe('claude');
  });

  it('walks parent_id chain and returns all versions newest-first', async () => {
    // mem-2 (current) → parent mem-1 (old)
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ id: 'mem-2', text: 'v2', tags: '', created_at: 2000,
                          is_current: true, parent_id: 'mem-1', agent: null }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ id: 'mem-1', text: 'v1', tags: '', created_at: 1000,
                          is_current: false, parent_id: null, agent: null }] };
      });

    const result = await dbGetMemoryHistory('mem-2');
    expect(result).toHaveLength(2);
    expect(result[0].id).toBe('mem-2');
    expect(result[1].id).toBe('mem-1');
    expect(result[1].isCurrent).toBe(false);
  });

  it('maps tags string to array', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return { rows: [{ id: 'm', text: 't', tags: 'a,b,c', created_at: 1,
                        is_current: true, parent_id: null, agent: null }] };
    });
    const result = await dbGetMemoryHistory('m');
    expect(result[0].tags).toEqual(['a', 'b', 'c']);
  });
});

// ── dbGetDeletedMemories ──────────────────────────────────────────────────────
describe('dbGetDeletedMemories', () => {
  beforeEach(resetLogs);

  it('filters WHERE deleted_at IS NOT NULL', async () => {
    await dbGetDeletedMemories();
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('deleted_at IS NOT NULL');
  });

  it('filters WHERE is_current = TRUE', async () => {
    await dbGetDeletedMemories();
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('is_current = TRUE');
  });

  it('orders by deleted_at DESC', async () => {
    await dbGetDeletedMemories();
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('ORDER BY deleted_at DESC');
  });

  it('returns empty array when no deleted memories', async () => {
    const result = await dbGetDeletedMemories();
    expect(result).toEqual([]);
  });

  it('maps rows to correct shape', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return {
        rows: [{ id: 'mem-1', text: 'gone', tags: 'x', created_at: 1000,
                 deleted_at: 2000, deleted_by: 'claude' }],
      };
    });
    const result = await dbGetDeletedMemories();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('mem-1');
    expect(result[0].deletedAt).toBe(2000);
    expect(result[0].deletedBy).toBe('claude');
    expect(result[0].tags).toEqual(['x']);
  });
});

// ── dbRestoreDeletedMemory + dbGetDeletedMemories round-trip ──────────────────
describe('restore → no longer appears in dbGetDeletedMemories', () => {
  beforeEach(resetLogs);

  it('after restore, UPDATE clears both deleted_at and deleted_by', async () => {
    await dbRestoreDeletedMemory('mem-1');
    const q = findQuery('UPDATE memories');
    expect(q?.sql).toContain('deleted_at = NULL');
    expect(q?.sql).toContain('deleted_by = NULL');
    expect(q!.params).toContain('mem-1');
  });

  it('dbGetDeletedMemories only queries rows where deleted_at IS NOT NULL', async () => {
    await dbGetDeletedMemories();
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('deleted_at IS NOT NULL');
  });

  it('dbGetDeletedMemories only returns is_current rows', async () => {
    await dbGetDeletedMemories();
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('is_current = TRUE');
  });
});

// ── dbSaveSnapshot ────────────────────────────────────────────────────────────
describe('dbSaveSnapshot', () => {
  beforeEach(resetLogs);

  it('queries only non-deleted memories (deleted_at IS NULL)', async () => {
    await dbSaveSnapshot('test', 'claude');
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('deleted_at IS NULL');
  });

  it('writes JSON to OPFS once', async () => {
    await dbSaveSnapshot('daily', 'system');
    expect(mockWrite).toHaveBeenCalledOnce();
  });

  it('snapshot JSON contains label and triggeredBy', async () => {
    await dbSaveSnapshot('before-delete', 'claude');
    const parsed = JSON.parse(writtenData[0]);
    expect(parsed.label).toBe('before-delete');
    expect(parsed.triggeredBy).toBe('claude');
  });

  it('snapshot JSON contains savedAt timestamp', async () => {
    const before = Date.now();
    await dbSaveSnapshot('test', 'user');
    const parsed = JSON.parse(writtenData[0]);
    expect(parsed.savedAt).toBeGreaterThanOrEqual(before);
    expect(parsed.savedAt).toBeLessThanOrEqual(Date.now());
  });

  it('snapshot JSON contains memories array', async () => {
    // set up mock to return two memories
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return {
        rows: [
          { id: 'mem-1', text: 'first memory',  tags: '',     created_at: 1000 },
          { id: 'mem-2', text: 'second memory', tags: 'work', created_at: 2000 },
        ],
      };
    });
    await dbSaveSnapshot('test', 'claude');
    const parsed = JSON.parse(writtenData[0]);
    expect(parsed.memories).toHaveLength(2);
    expect(parsed.memories[0].id).toBe('mem-1');
    expect(parsed.memories[1].id).toBe('mem-2');
  });

  it('returns a filename ending in .json containing the label', async () => {
    const fname = await dbSaveSnapshot('before-delete', 'codex');
    expect(fname.endsWith('.json')).toBe(true);
    expect(fname).toContain('before-delete');
  });

  it('writes to pagehound-snapshots directory', async () => {
    await dbSaveSnapshot('test', 'user');
    expect(mockRoot.getDirectoryHandle).toHaveBeenCalledWith('pagehound-snapshots', { create: true });
  });
});

// ── dbSoftDeleteMemory ────────────────────────────────────────────────────────
describe('dbSoftDeleteMemory', () => {
  beforeEach(resetLogs);

  it('writes a snapshot to OPFS before modifying the row', async () => {
    await dbSoftDeleteMemory('mem-1', 'claude');
    expect(mockWrite).toHaveBeenCalledOnce();
    const parsed = JSON.parse(writtenData[0]);
    expect(parsed.label).toBe('before-delete');
  });

  it('snapshot records the agent that triggered the delete', async () => {
    await dbSoftDeleteMemory('mem-1', 'codex');
    const parsed = JSON.parse(writtenData[0]);
    expect(parsed.triggeredBy).toBe('codex');
  });

  it('uses UPDATE — never hard DELETEs the row', async () => {
    await dbSoftDeleteMemory('mem-1', 'claude');
    const hardDelete = findQuery('DELETE FROM memories');
    expect(hardDelete).toBeUndefined();
    const softUpdate = findQuery('UPDATE memories SET deleted_at');
    expect(softUpdate).toBeDefined();
  });

  it('sets deleted_at to a current timestamp', async () => {
    const before = Date.now();
    await dbSoftDeleteMemory('mem-1', 'claude');
    const q = findQuery('UPDATE memories SET deleted_at');
    const deletedAt = q!.params[0] as number;
    expect(deletedAt).toBeGreaterThanOrEqual(before);
    expect(deletedAt).toBeLessThanOrEqual(Date.now());
  });

  it('sets deleted_by to the caller name', async () => {
    await dbSoftDeleteMemory('mem-42', 'cursor');
    const q = findQuery('UPDATE memories SET deleted_at');
    expect(q!.params[1]).toBe('cursor');
  });

  it('targets the correct memory id', async () => {
    await dbSoftDeleteMemory('mem-99', 'claude');
    const q = findQuery('UPDATE memories SET deleted_at');
    expect(q!.params[3]).toBe('mem-99');
  });

  it('snapshot is written before the UPDATE query executes', async () => {
    const callOrder: string[] = [];

    mockWrite.mockImplementationOnce(async () => { callOrder.push('snapshot'); });
    mockQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      if (sql.includes('UPDATE memories SET deleted_at')) callOrder.push('update');
      return { rows: [] };
    });

    await dbSoftDeleteMemory('mem-1', 'claude');

    expect(callOrder.indexOf('snapshot')).toBeLessThan(callOrder.indexOf('update'));
  });

  it('works with any agent name', async () => {
    for (const agent of ['claude', 'codex', 'cursor', 'user']) {
      resetLogs();
      await dbSoftDeleteMemory(`mem-${agent}`, agent);
      const q = findQuery('UPDATE memories SET deleted_at');
      expect(q!.params[1]).toBe(agent);
    }
  });
});

// ── dbRestoreDeletedMemory ────────────────────────────────────────────────────
describe('dbRestoreDeletedMemory', () => {
  beforeEach(resetLogs);

  it('clears deleted_at (sets to NULL)', async () => {
    await dbRestoreDeletedMemory('mem-1');
    const q = findQuery('UPDATE memories');
    expect(q?.sql).toContain('deleted_at = NULL');
  });

  it('clears deleted_by (sets to NULL)', async () => {
    await dbRestoreDeletedMemory('mem-1');
    const q = findQuery('UPDATE memories');
    expect(q?.sql).toContain('deleted_by = NULL');
  });

  it('targets the correct memory id', async () => {
    await dbRestoreDeletedMemory('mem-55');
    const q = findQuery('UPDATE memories');
    expect(q!.params).toContain('mem-55');
  });

  it('does NOT take a snapshot on restore', async () => {
    await dbRestoreDeletedMemory('mem-1');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('issues exactly one query', async () => {
    await dbRestoreDeletedMemory('mem-1');
    const updates = sqlLog.filter(q => q.sql.includes('UPDATE memories'));
    expect(updates).toHaveLength(1);
  });
});

// ── dbLoadAllMemories ─────────────────────────────────────────────────────────
describe('dbLoadAllMemories', () => {
  beforeEach(resetLogs);

  it('filters out soft-deleted rows with WHERE deleted_at IS NULL', async () => {
    await dbLoadAllMemories();
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('deleted_at IS NULL');
  });

  it('orders results by created_at DESC (newest first)', async () => {
    await dbLoadAllMemories();
    const q = findQuery('FROM memories');
    expect(q?.sql).toContain('ORDER BY created_at DESC');
  });

  it('returns empty array when no memories exist', async () => {
    const result = await dbLoadAllMemories();
    expect(result).toEqual([]);
  });

  it('maps rows to correct shape with decoded vector', async () => {
    // encode a known float32 vector
    const vec = [0.1, 0.2, 0.3];
    const f32  = new Float32Array(vec);
    const u8   = new Uint8Array(f32.buffer);

    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return {
        rows: [{ id: 'mem-1', text: 'hello', vector: u8, tags: 'a,b', created_at: 9999 }],
      };
    });

    const result = await dbLoadAllMemories();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe('mem-1');
    expect(result[0].text).toBe('hello');
    expect(result[0].tags).toEqual(['a', 'b']);
    expect(result[0].createdAt).toBe(9999);
    // vector decoded back to floats (allow small fp error)
    result[0].vector.forEach((v, i) => expect(v).toBeCloseTo(vec[i], 5));
  });

  it('returns empty tags array when tags field is empty string', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      const u8 = new Uint8Array(new Float32Array([0]).buffer);
      return { rows: [{ id: 'm', text: 't', vector: u8, tags: '', created_at: 1 }] };
    });
    const result = await dbLoadAllMemories();
    expect(result[0].tags).toEqual([]);
  });
});

// ── dbGetMemorySummary ────────────────────────────────────────────────────────
describe('dbGetMemorySummary', () => {
  beforeEach(resetLogs);

  it('queries memories grouped by type', async () => {
    await dbGetMemorySummary();
    const q = findQuery('GROUP BY type');
    expect(q).toBeDefined();
    expect(q?.sql).toContain('deleted_at IS NULL');
    expect(q?.sql).toContain('is_current = TRUE');
  });

  it('queries memories grouped by project_id', async () => {
    await dbGetMemorySummary();
    const q = findQuery('GROUP BY m.project_id');
    expect(q).toBeDefined();
  });

  it('queries tags from non-deleted current memories', async () => {
    await dbGetMemorySummary();
    const q = findQuery("tags != ''");
    expect(q).toBeDefined();
    expect(q?.sql).toContain('deleted_at IS NULL');
    expect(q?.sql).toContain('is_current = TRUE');
  });

  it('returns zero total when no memories exist', async () => {
    const result = await dbGetMemorySummary();
    expect(result.total).toBe(0);
    expect(result.byType).toEqual({});
    expect(result.byProject).toEqual({});
    expect(result.topTags).toEqual([]);
  });

  it('accumulates total across all types', async () => {
    // first query returns type rows, second returns proj rows, third returns tag rows
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ type: 'fact', cnt: 10 }, { type: 'preference', cnt: 3 }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      });
    const result = await dbGetMemorySummary();
    expect(result.total).toBe(13);
    expect(result.byType).toEqual({ fact: 10, preference: 3 });
  });

  it('maps project rows using project name when available', async () => {
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ project_id: 'proj-1', name: 'My App', cnt: 5 }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      });
    const result = await dbGetMemorySummary();
    expect(result.byProject).toEqual({ 'My App': 5 });
  });

  it('falls back to project_id when name is null', async () => {
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ project_id: 'proj-x', name: null, cnt: 2 }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      });
    const result = await dbGetMemorySummary();
    expect(result.byProject).toEqual({ 'proj-x': 2 });
  });

  it('uses "(none)" when both project_id and name are null', async () => {
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ project_id: null, name: null, cnt: 7 }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      });
    const result = await dbGetMemorySummary();
    expect(result.byProject).toEqual({ '(none)': 7 });
  });

  it('counts tags and sorts by frequency descending', async () => {
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [
          { tags: 'ts,auth' },
          { tags: 'ts,database' },
          { tags: 'auth' },
        ]};
      });
    const result = await dbGetMemorySummary();
    expect(result.topTags[0]).toEqual({ tag: 'ts', count: 2 });
    expect(result.topTags[1]).toEqual({ tag: 'auth', count: 2 });
    expect(result.topTags.map(t => t.tag)).toContain('database');
  });

  it('limits topTags to 10 entries', async () => {
    // 11 unique tags
    const tags = Array.from({ length: 11 }, (_, i) => `tag${i}`).join(',');
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ tags }] };
      });
    const result = await dbGetMemorySummary();
    expect(result.topTags.length).toBeLessThanOrEqual(10);
  });
});

// ── dbGetMemoriesByProjectAndType ─────────────────────────────────────────────
describe('dbGetMemoriesByProjectAndType', () => {
  beforeEach(resetLogs);

  it('filters by type as first param', async () => {
    await dbGetMemoriesByProjectAndType('proj-1', 'preference', 'new-id');
    const q = findQuery('FROM memories');
    expect(q).toBeDefined();
    expect(q!.params[0]).toBe('preference');
  });

  it('passes project_id as second param for IS NOT DISTINCT FROM', async () => {
    await dbGetMemoriesByProjectAndType('proj-1', 'fact', 'new-id');
    const q = findQuery('FROM memories');
    expect(q!.params[1]).toBe('proj-1');
  });

  it('passes null project_id when projectId is null', async () => {
    await dbGetMemoriesByProjectAndType(null, 'fact', 'new-id');
    const q = findQuery('FROM memories');
    expect(q!.params[1]).toBeNull();
  });

  it('passes null project_id when projectId is undefined', async () => {
    await dbGetMemoriesByProjectAndType(undefined, 'fact', 'new-id');
    const q = findQuery('FROM memories');
    expect(q!.params[1]).toBeNull();
  });

  it('excludes the given id as third param', async () => {
    await dbGetMemoriesByProjectAndType('proj-1', 'fact', 'mem-exclude');
    const q = findQuery('FROM memories');
    expect(q!.params[2]).toBe('mem-exclude');
    expect(q!.sql).toContain('id != $3');
  });

  it('filters deleted_at IS NULL and is_current = TRUE', async () => {
    await dbGetMemoriesByProjectAndType('p', 'fact', 'x');
    const q = findQuery('FROM memories');
    expect(q!.sql).toContain('deleted_at IS NULL');
    expect(q!.sql).toContain('is_current = TRUE');
  });

  it('uses IS NOT DISTINCT FROM for null-safe project comparison', async () => {
    await dbGetMemoriesByProjectAndType('p', 'fact', 'x');
    const q = findQuery('FROM memories');
    expect(q!.sql).toContain('IS NOT DISTINCT FROM');
  });

  it('orders by created_at DESC', async () => {
    await dbGetMemoriesByProjectAndType('p', 'fact', 'x');
    const q = findQuery('FROM memories');
    expect(q!.sql).toContain('ORDER BY created_at DESC');
  });

  it('returns empty array when no matches', async () => {
    const result = await dbGetMemoriesByProjectAndType('p', 'fact', 'x');
    expect(result).toEqual([]);
  });

  it('maps rows to { id, text, tags, createdAt }', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return {
        rows: [{ id: 'mem-1', text: 'use tabs', tags: 'code,style', created_at: 5000 }],
      };
    });
    const result = await dbGetMemoriesByProjectAndType('p', 'preference', 'new');
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({ id: 'mem-1', text: 'use tabs', tags: ['code', 'style'], createdAt: 5000 });
  });

  it('returns empty tags array when tags field is empty', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[] = []) => {
      sqlLog.push({ sql: sql.trim(), params });
      return { rows: [{ id: 'm', text: 't', tags: '', created_at: 1 }] };
    });
    const result = await dbGetMemoriesByProjectAndType(null, 'fact', 'x');
    expect(result[0].tags).toEqual([]);
  });
});

// ── dbListSnapshots ───────────────────────────────────────────────────────────
describe('dbListSnapshots', () => {
  beforeEach(resetLogs);

  it('returns empty array when directory has no matching files', async () => {
    const result = await dbListSnapshots();
    expect(result).toEqual([]);
  });

  it('parses timestamp and label from filename', async () => {
    mockSnapDir.entries.mockReturnValueOnce(makeAsyncIterator(['1700000000000-daily.json']));
    const result = await dbListSnapshots();
    expect(result).toHaveLength(1);
    expect(result[0].fname).toBe('1700000000000-daily.json');
    expect(result[0].label).toBe('daily');
    expect(result[0].savedAt).toBe(1700000000000);
  });

  it('ignores files that do not match the naming pattern', async () => {
    mockSnapDir.entries.mockReturnValueOnce(makeAsyncIterator(['not-a-snapshot.txt', '1700000000000-daily.json']));
    const result = await dbListSnapshots();
    expect(result).toHaveLength(1);
  });

  it('sorts results newest-first', async () => {
    mockSnapDir.entries.mockReturnValueOnce(makeAsyncIterator([
      '1000-daily.json',
      '3000-before-delete.json',
      '2000-daily.json',
    ]));
    const result = await dbListSnapshots();
    expect(result[0].savedAt).toBe(3000);
    expect(result[1].savedAt).toBe(2000);
    expect(result[2].savedAt).toBe(1000);
  });

  it('handles multi-word labels with hyphens', async () => {
    mockSnapDir.entries.mockReturnValueOnce(makeAsyncIterator(['1700000000000-before-delete.json']));
    const result = await dbListSnapshots();
    expect(result[0].label).toBe('before-delete');
  });
});

// ── dbDeleteSnapshot ──────────────────────────────────────────────────────────
describe('dbDeleteSnapshot', () => {
  beforeEach(resetLogs);

  it('calls removeEntry on the snapshots directory with the filename', async () => {
    await dbDeleteSnapshot('1700000000000-daily.json');
    expect(mockSnapDir.removeEntry).toHaveBeenCalledWith('1700000000000-daily.json');
  });

  it('calls removeEntry exactly once', async () => {
    await dbDeleteSnapshot('snap.json');
    expect(mockSnapDir.removeEntry).toHaveBeenCalledTimes(1);
  });
});

// ── dbPruneOldSnapshots ───────────────────────────────────────────────────────
describe('dbPruneOldSnapshots', () => {
  beforeEach(resetLogs);

  it('returns 0 when there are no snapshots', async () => {
    const pruned = await dbPruneOldSnapshots();
    expect(pruned).toBe(0);
  });

  it('deletes snapshots older than keepDays', async () => {
    const old = Date.now() - 31 * 24 * 60 * 60 * 1000;
    mockSnapDir.entries.mockReturnValueOnce(makeAsyncIterator([`${old}-daily.json`]));
    const pruned = await dbPruneOldSnapshots(30);
    expect(pruned).toBe(1);
    expect(mockSnapDir.removeEntry).toHaveBeenCalledWith(`${old}-daily.json`);
  });

  it('keeps snapshots within keepDays', async () => {
    const recent = Date.now() - 5 * 24 * 60 * 60 * 1000;
    mockSnapDir.entries.mockReturnValueOnce(makeAsyncIterator([`${recent}-daily.json`]));
    const pruned = await dbPruneOldSnapshots(30);
    expect(pruned).toBe(0);
    expect(mockSnapDir.removeEntry).not.toHaveBeenCalled();
  });

  it('deletes only old entries, keeps recent ones', async () => {
    const old    = Date.now() - 40 * 24 * 60 * 60 * 1000;
    const recent = Date.now() - 2  * 24 * 60 * 60 * 1000;
    mockSnapDir.entries.mockReturnValueOnce(makeAsyncIterator([
      `${old}-daily.json`,
      `${recent}-before-delete.json`,
    ]));
    const pruned = await dbPruneOldSnapshots(30);
    expect(pruned).toBe(1);
    expect(mockSnapDir.removeEntry).toHaveBeenCalledWith(`${old}-daily.json`);
    expect(mockSnapDir.removeEntry).not.toHaveBeenCalledWith(`${recent}-before-delete.json`);
  });
});

// ── dbSaveMemory — current type auto-replacement ──────────────────────────────
describe('dbSaveMemory — current type', () => {
  beforeEach(resetLogs);

  it('supersedes previous current entry for the same project before inserting', async () => {
    await dbSaveMemory('cur2', 'working on UI now', [0.1], [], {
      projectId: 'proj-a', type: 'current',
    });
    const updateCall = sqlLog.find(
      s => s.sql.includes('UPDATE memories SET is_current = FALSE') && s.sql.includes("type = 'current'"),
    );
    expect(updateCall).toBeDefined();
    expect(updateCall!.params[0]).toBe('proj-a');
  });

  it('inserts the new current entry after superseding', async () => {
    await dbSaveMemory('cur3', 'working on tests', [0.1], [], {
      projectId: 'proj-a', type: 'current',
    });
    const insertCall = sqlLog.find(s => s.sql.includes('INSERT INTO memories') && s.params[0] === 'cur3');
    expect(insertCall).toBeDefined();
    expect(insertCall!.params[7]).toBe('current');
  });

  it('does NOT supersede current entries for a different project', async () => {
    await dbSaveMemory('cur4', 'working on something', [0.1], [], {
      projectId: 'proj-b', type: 'current',
    });
    const updateCall = sqlLog.find(
      s => s.sql.includes('UPDATE memories SET is_current = FALSE') && s.params[0] === 'proj-b',
    );
    expect(updateCall).toBeDefined();
    // ensure it did not accidentally target proj-a
    expect(updateCall!.params[0]).toBe('proj-b');
  });

  it('does not run supersede UPDATE for non-current types', async () => {
    await dbSaveMemory('d1', 'use PGlite', [0.1], [], {
      projectId: 'proj-a', type: 'decision',
    });
    const updateCall = sqlLog.find(
      s => s.sql.includes('UPDATE memories SET is_current = FALSE') && s.sql.includes("type = 'current'"),
    );
    expect(updateCall).toBeUndefined();
  });
});

// ── dbSoftDeleteMemory — deleted_reason ──────────────────────────────────────
describe('dbSoftDeleteMemory — deleted_reason', () => {
  beforeEach(resetLogs);

  it('stores the reason when provided', async () => {
    await dbSoftDeleteMemory('m1', 'agent', 'supervisor misclassified');
    const updateCall = sqlLog.find(s => s.sql.includes('UPDATE memories SET deleted_at'));
    expect(updateCall).toBeDefined();
    expect(updateCall!.params[2]).toBe('supervisor misclassified');
  });

  it('stores null reason when not provided', async () => {
    await dbSoftDeleteMemory('m2', 'user');
    const updateCall = sqlLog.find(s => s.sql.includes('UPDATE memories SET deleted_at'));
    expect(updateCall).toBeDefined();
    expect(updateCall!.params[2]).toBeNull();
  });
});

// ── dbCompletePlanItem ────────────────────────────────────────────────────────
describe('dbCompletePlanItem', () => {
  beforeEach(resetLogs);

  it('issues an UPDATE setting completed_at on the given id', async () => {
    await dbCompletePlanItem('plan-1');
    const call = sqlLog.find(s => s.sql.includes('UPDATE memories SET completed_at'));
    expect(call).toBeDefined();
    expect(call!.params[1]).toBe('plan-1');
  });

  it('sets completed_at to a recent timestamp', async () => {
    const before = Date.now();
    await dbCompletePlanItem('plan-2');
    const call = sqlLog.find(s => s.sql.includes('UPDATE memories SET completed_at'));
    expect(Number(call!.params[0])).toBeGreaterThanOrEqual(before);
  });

  it('does not DELETE the row', async () => {
    await dbCompletePlanItem('plan-3');
    const deleteCall = sqlLog.find(s => s.sql.startsWith('DELETE'));
    expect(deleteCall).toBeUndefined();
  });
});

// ── dbGetProjectContext ───────────────────────────────────────────────────────
describe('dbGetProjectContext — Tier 1 (no type)', () => {
  beforeEach(resetLogs);

  it('queries only memories for the given project', async () => {
    await dbGetProjectContext('proj-x');
    const call = sqlLog.find(s => s.sql.includes('SELECT') && s.sql.includes('FROM memories'));
    expect(call).toBeDefined();
    expect(call!.params[0]).toBe('proj-x');
  });

  it('returns type=null for the compact summary', async () => {
    const result = await dbGetProjectContext('proj-x');
    expect(result.type).toBeNull();
  });

  it('includes a summary string', async () => {
    const result = await dbGetProjectContext('proj-x');
    expect(typeof result.summary).toBe('string');
  });

  it('returns shortId as first 8 chars of id when rows exist', async () => {
    mockQuery.mockImplementationOnce(async () => ({
      rows: [{
        id: 'abcdef1234567890', text: 'some text', tags: 'tag1',
        created_at: 1000, type: 'decision', completed_at: null,
      }],
    }));
    const result = await dbGetProjectContext('proj-x');
    expect(result.items[0].shortId).toBe('abcdef12');
  });

  it('truncates text to 60 chars with ellipsis in compact view', async () => {
    const longText = 'a'.repeat(80);
    mockQuery.mockImplementationOnce(async () => ({
      rows: [{ id: 'id1', text: longText, tags: '', created_at: 1000, type: 'fact', completed_at: null }],
    }));
    const result = await dbGetProjectContext('proj-x');
    expect(result.items[0].text).toHaveLength(61); // 60 + '…'
    expect(result.items[0].text.endsWith('…')).toBe(true);
  });

  it('does not truncate text under 60 chars', async () => {
    const shortText = 'short text';
    mockQuery.mockImplementationOnce(async () => ({
      rows: [{ id: 'id2', text: shortText, tags: '', created_at: 1000, type: 'fact', completed_at: null }],
    }));
    const result = await dbGetProjectContext('proj-x');
    expect(result.items[0].text).toBe(shortText);
  });

  it('builds countLine with type symbols', async () => {
    mockQuery.mockImplementationOnce(async () => ({
      rows: [
        { id: 'id1', text: 'decision text', tags: '', created_at: 1000, type: 'decision', completed_at: null },
        { id: 'id2', text: 'lesson text',   tags: '', created_at: 2000, type: 'lesson',   completed_at: null },
        { id: 'id3', text: 'lesson text 2', tags: '', created_at: 3000, type: 'lesson',   completed_at: null },
      ],
    }));
    const result = await dbGetProjectContext('proj-x');
    expect(result.summary).toContain('d(1)');
    expect(result.summary).toContain('l(2)');
  });

  it('includes NOW line from current entry in summary', async () => {
    mockQuery.mockImplementationOnce(async () => ({
      rows: [
        { id: 'cur1', text: 'working on UI tab', tags: '', created_at: 1000, type: 'current', completed_at: null },
      ],
    }));
    const result = await dbGetProjectContext('proj-x');
    expect(result.summary).toContain('NOW: working on UI tab');
  });
});

describe('dbGetProjectContext — Tier 2 (with type)', () => {
  beforeEach(resetLogs);

  it('queries memories filtered by type', async () => {
    await dbGetProjectContext('proj-x', 'decision');
    const call = sqlLog.find(s => s.sql.includes('FROM memories') && s.params.includes('decision'));
    expect(call).toBeDefined();
    expect(call!.params[1]).toBe('decision');
  });

  it('returns the given type in result', async () => {
    const result = await dbGetProjectContext('proj-x', 'architecture');
    expect(result.type).toBe('architecture');
  });

  it('returns full text without truncation', async () => {
    const longText = 'a'.repeat(200);
    mockQuery.mockImplementationOnce(async () => ({
      rows: [{ id: 'id1', text: longText, tags: '', created_at: 1000, type: 'architecture', completed_at: null, parent_id: null }],
    }));
    const result = await dbGetProjectContext('proj-x', 'architecture');
    expect(result.items[0].text).toBe(longText);
  });

  it('exposes completedAt for plan items', async () => {
    mockQuery.mockImplementationOnce(async () => ({
      rows: [{ id: 'p1', text: 'build UI', tags: '', created_at: 1000, type: 'plan', completed_at: 9999, parent_id: null }],
    }));
    const result = await dbGetProjectContext('proj-x', 'plan');
    expect(result.items[0].completedAt).toBe(9999);
  });

  it('exposes parentId for versioned types', async () => {
    mockQuery.mockImplementationOnce(async () => ({
      rows: [{ id: 'a2', text: 'new arch', tags: '', created_at: 2000, type: 'architecture', completed_at: null, parent_id: 'a1' }],
    }));
    const result = await dbGetProjectContext('proj-x', 'architecture');
    expect(result.items[0].parentId).toBe('a1');
  });
});

// ── dbSaveDocument ────────────────────────────────────────────────────────────
describe('dbSaveDocument', () => {
  beforeEach(resetLogs);

  it('inserts into documents table with correct params', async () => {
    await dbSaveDocument('key1', 'test.pdf', 5, 1024, [], [], new ArrayBuffer(0));
    const q = findQuery('INSERT INTO documents');
    expect(q).toBeDefined();
    expect(q?.params).toContain('key1');
    expect(q?.params).toContain('test.pdf');
    expect(q?.params).toContain(5);
    expect(q?.params).toContain(1024);
  });

  it('uses ON CONFLICT DO UPDATE so re-uploading the same file replaces it', async () => {
    await dbSaveDocument('k', 'f.pdf', 1, 100, [], [], new ArrayBuffer(0));
    const q = findQuery('INSERT INTO documents');
    expect(q?.sql).toMatch(/ON CONFLICT.*DO UPDATE/s);
  });

  it('inserts one chunk row per chunk', async () => {
    const chunks = [{ id: 'c1', text: 'hello', page: 1 }, { id: 'c2', text: 'world', page: 2 }];
    await dbSaveDocument('k', 'f.pdf', 2, 100, chunks, [[0.1], [0.2]], new ArrayBuffer(0));
    const inserts = sqlLog.filter(q => q.sql.includes('INSERT INTO chunks'));
    expect(inserts).toHaveLength(2);
    expect(inserts[0].params).toContain('c1');
    expect(inserts[1].params).toContain('c2');
  });

  it('inserts one embedding row per chunk', async () => {
    const chunks = [{ id: 'c1', text: 'hello', page: 1 }];
    await dbSaveDocument('k', 'f.pdf', 1, 100, chunks, [[0.1, 0.2]], new ArrayBuffer(0));
    const inserts = sqlLog.filter(q => q.sql.includes('INSERT INTO embeddings'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].params[0]).toBe('c1');
  });

  it('runs everything in a transaction', async () => {
    // transaction mock calls the fn — all inserts should appear in sqlLog
    const chunks = [{ id: 'c1', text: 'txt', page: 1 }];
    await dbSaveDocument('k', 'f.pdf', 1, 100, chunks, [[0.1]], new ArrayBuffer(0));
    expect(findQuery('INSERT INTO documents')).toBeDefined();
    expect(findQuery('INSERT INTO chunks')).toBeDefined();
    expect(findQuery('INSERT INTO embeddings')).toBeDefined();
  });

  it('writes PDF bytes to OPFS', async () => {
    await dbSaveDocument('key1', 'test.pdf', 1, 100, [], [], new ArrayBuffer(8));
    expect(mockWrite).toHaveBeenCalled();
  });
});

// ── dbDeleteDocument ──────────────────────────────────────────────────────────
describe('dbDeleteDocument', () => {
  beforeEach(resetLogs);

  it('queries chunks by doc_key', async () => {
    await dbDeleteDocument('key1');
    const q = findQuery('SELECT id FROM chunks WHERE doc_key');
    expect(q).toBeDefined();
    expect(q?.params[0]).toBe('key1');
  });

  it('deletes chunks by doc_key', async () => {
    await dbDeleteDocument('key1');
    const q = findQuery('DELETE FROM chunks');
    expect(q?.params[0]).toBe('key1');
  });

  it('deletes the document record', async () => {
    await dbDeleteDocument('key1');
    const q = findQuery('DELETE FROM documents');
    expect(q?.params[0]).toBe('key1');
  });

  it('deletes embeddings when chunks exist', async () => {
    mockQuery.mockImplementationOnce(async (sql: string, params: unknown[]) => {
      sqlLog.push({ sql: sql.trim(), params });
      return { rows: [{ id: 'c1' }, { id: 'c2' }] };
    });
    await dbDeleteDocument('key1');
    const q = findQuery('DELETE FROM embeddings WHERE chunk_id IN');
    expect(q).toBeDefined();
  });

  it('skips embeddings delete when no chunks', async () => {
    // default mockQuery returns { rows: [] } — no chunks
    await dbDeleteDocument('key1');
    const q = findQuery('DELETE FROM embeddings WHERE chunk_id IN');
    expect(q).toBeUndefined();
  });

  it('removes PDF file from OPFS using encoded filename', async () => {
    mockPdfDir.removeEntry.mockClear();
    await dbDeleteDocument('key1');
    expect(mockPdfDir.removeEntry).toHaveBeenCalledWith(`${encodeURIComponent('key1')}.pdf`);
  });
});

// ── dbLoadAllDocuments ────────────────────────────────────────────────────────
describe('dbLoadAllDocuments', () => {
  beforeEach(resetLogs);

  it('queries documents ordered by created_at ASC', async () => {
    await dbLoadAllDocuments();
    const q = findQuery('SELECT * FROM documents');
    expect(q?.sql).toContain('created_at ASC');
  });

  it('returns empty array when no documents', async () => {
    const result = await dbLoadAllDocuments();
    expect(result).toEqual([]);
  });

  it('fetches chunks for each document', async () => {
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[]) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ key: 'k1', name: 'a.pdf', num_pages: 2, file_size: 500, created_at: 1000 }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[]) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ id: 'c1', text: 'hello', page: 1 }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[]) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] }; // embeddings
      });
    const result = await dbLoadAllDocuments();
    expect(result).toHaveLength(1);
    expect(result[0].name).toBe('a.pdf');
    expect(result[0].chunks).toHaveLength(1);
    expect(result[0].chunks[0].id).toBe('c1');
  });

  it('maps column names to camelCase', async () => {
    mockQuery
      .mockImplementationOnce(async (sql: string, params: unknown[]) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [{ key: 'k1', name: 'a.pdf', num_pages: 3, file_size: 2048, created_at: 5000 }] };
      })
      .mockImplementationOnce(async (sql: string, params: unknown[]) => {
        sqlLog.push({ sql: sql.trim(), params });
        return { rows: [] }; // no chunks
      });
    const result = await dbLoadAllDocuments();
    expect(result[0].numPages).toBe(3);
    expect(result[0].fileSize).toBe(2048);
    expect(result[0].createdAt).toBe(5000);
  });
});

// ── dbStorageStats ────────────────────────────────────────────────────────────
describe('dbStorageStats', () => {
  beforeEach(resetLogs);

  it('returns usedBytes and quotaBytes from navigator.storage.estimate', async () => {
    const result = await dbStorageStats();
    expect(result.usedBytes).toBe(1024);
    expect(result.quotaBytes).toBe(1_000_000);
  });

  it('defaults to 0 when estimate returns undefined values', async () => {
    (navigator.storage.estimate as ReturnType<typeof vi.fn>).mockResolvedValueOnce({});
    const result = await dbStorageStats();
    expect(result.usedBytes).toBe(0);
    expect(result.quotaBytes).toBe(0);
  });
});

// ── dbExport ──────────────────────────────────────────────────────────────────
describe('dbExport', () => {
  let mockCreateObjectURL: ReturnType<typeof vi.fn>;
  let mockRevokeObjectURL: ReturnType<typeof vi.fn>;
  let mockAnchorClick: ReturnType<typeof vi.fn>;
  let origCreate: typeof URL.createObjectURL;
  let origRevoke: typeof URL.revokeObjectURL;

  beforeEach(() => {
    resetLogs();
    origCreate = URL.createObjectURL;
    origRevoke = URL.revokeObjectURL;
    mockCreateObjectURL = vi.fn().mockReturnValue('blob:fake');
    mockRevokeObjectURL = vi.fn();
    URL.createObjectURL = mockCreateObjectURL as unknown as typeof URL.createObjectURL;
    URL.revokeObjectURL = mockRevokeObjectURL as unknown as typeof URL.revokeObjectURL;
    // stub document.createElement so the anchor click doesn't throw in Node
    mockAnchorClick = vi.fn();
    vi.stubGlobal('document', {
      createElement: vi.fn().mockReturnValue({ href: '', download: '', click: mockAnchorClick }),
    });
  });

  afterEach(() => {
    URL.createObjectURL = origCreate;
    URL.revokeObjectURL = origRevoke;
    vi.unstubAllGlobals();
  });

  it('queries all four tables', async () => {
    await dbExport();
    expect(findQuery('SELECT * FROM documents')).toBeDefined();
    expect(findQuery('SELECT id, doc_key, text, page FROM chunks')).toBeDefined();
    expect(findQuery('SELECT * FROM embeddings')).toBeDefined();
    expect(findQuery('SELECT * FROM memories')).toBeDefined();
  });

  it('creates a JSON Blob and passes it to URL.createObjectURL', async () => {
    await dbExport();
    expect(mockCreateObjectURL).toHaveBeenCalledWith(expect.any(Blob));
    const blob: Blob = mockCreateObjectURL.mock.calls[0][0];
    expect(blob.type).toBe('application/json');
  });

  it('revokes the object URL after triggering download', async () => {
    await dbExport();
    expect(mockRevokeObjectURL).toHaveBeenCalledWith('blob:fake');
  });

  it('payload contains version 1', async () => {
    await dbExport();
    const blob: Blob = mockCreateObjectURL.mock.calls[0][0];
    const text = await blob.text();
    const payload = JSON.parse(text);
    expect(payload.version).toBe(1);
    expect(typeof payload.exportedAt).toBe('number');
  });
});

// ── dbImport ──────────────────────────────────────────────────────────────────
describe('dbImport', () => {
  beforeEach(resetLogs);

  function makeFile(payload: object) {
    return new File([JSON.stringify(payload)], 'backup.json', { type: 'application/json' });
  }

  it('throws when version is not 1', async () => {
    await expect(dbImport(makeFile({ version: 2 }))).rejects.toThrow('Unsupported backup version');
  });

  it('inserts documents from payload', async () => {
    const f = makeFile({
      version: 1,
      documents: [{ key: 'k1', name: 'a.pdf', num_pages: 1, file_size: 100, created_at: 1000 }],
      chunks: [], embeddings: [], memories: [],
    });
    await dbImport(f);
    const q = findQuery('INSERT INTO documents');
    expect(q).toBeDefined();
    expect(q?.params).toContain('k1');
    expect(q?.params).toContain('a.pdf');
  });

  it('inserts chunks from payload', async () => {
    const f = makeFile({
      version: 1,
      documents: [],
      chunks: [{ id: 'c1', doc_key: 'k1', text: 'hello', page: 1 }],
      embeddings: [], memories: [],
    });
    await dbImport(f);
    const q = findQuery('INSERT INTO chunks');
    expect(q).toBeDefined();
    expect(q?.params).toContain('c1');
  });

  it('inserts memories and returns count', async () => {
    const vec = btoa(String.fromCharCode(...new Uint8Array(8)));
    const f = makeFile({
      version: 1,
      documents: [], chunks: [], embeddings: [],
      memories: [
        { id: 'm1', text: 'first',  vector: vec, tags: '', created_at: 1000 },
        { id: 'm2', text: 'second', vector: vec, tags: '', created_at: 2000 },
      ],
    });
    const count = await dbImport(f);
    expect(count).toBe(2);
    const queries = sqlLog.filter(q => q.sql.includes('INSERT INTO memories'));
    expect(queries).toHaveLength(2);
  });

  it('handles missing arrays gracefully (no crash)', async () => {
    await expect(dbImport(makeFile({ version: 1 }))).resolves.toBe(0);
  });

  it('uses ON CONFLICT DO NOTHING for idempotent re-import', async () => {
    const f = makeFile({
      version: 1,
      documents: [{ key: 'k1', name: 'a.pdf', num_pages: 1, file_size: 100, created_at: 1000 }],
      chunks: [], embeddings: [], memories: [],
    });
    await dbImport(f);
    const q = findQuery('INSERT INTO documents');
    expect(q?.sql).toContain('ON CONFLICT DO NOTHING');
  });
});
