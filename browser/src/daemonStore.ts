/**
 * HTTP client for the PageHound daemon at localhost:47473.
 *
 * isDaemonActive() — single cached check on first call, re-polls every 30s.
 * onDaemonStatus() — subscribe to live/dead status changes.
 * daemon*() fns    — same operations as storage.ts but via HTTP (no browser embedding).
 */

export const DAEMON_API = 'http://127.0.0.1:47473';

type StatusCb = (available: boolean) => void;

let _status: boolean | null = null;
let _checking: Promise<boolean> | null = null;
const _listeners: StatusCb[] = [];

export function onDaemonStatus(cb: StatusCb): void {
  _listeners.push(cb);
  if (_status !== null) cb(_status);
}

export function getDaemonStatus(): boolean | null { return _status; }

async function probe(): Promise<boolean> {
  try {
    const ctrl  = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    const res   = await fetch(`${DAEMON_API}/api/health`, { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch { return false; }
}

export function resetDaemonCache(): void { _status = null; _checking = null; }

export async function isDaemonActive(): Promise<boolean> {
  if (_status !== null) return _status;
  if (_checking)        return _checking;
  _checking = probe().then(ok => {
    _status   = ok;
    _checking = null;
    _listeners.forEach(cb => cb(ok));
    return ok;
  });
  return _checking;
}

// Re-check every 30 s and notify on changes.
setInterval(async () => {
  const prev = _status;
  resetDaemonCache();
  const next = await isDaemonActive();
  if (prev !== null && prev !== next) _listeners.forEach(cb => cb(next));
}, 30_000);

// ── HTTP helpers ──────────────────────────────────────────────────────────────
async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${DAEMON_API}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((err as { error?: string }).error ?? res.statusText);
  }
  return res.json() as Promise<T>;
}

// ── memory operations — daemon handles embedding ───────────────────────────────

export async function daemonStoreMemory(
  text: string, tags: string[], type: string, projectId?: string | null,
) {
  return api<{ id: string; text: string; tags: string[]; type: string; projectId: string | null }>(
    '/api/memories',
    { method: 'POST', body: JSON.stringify({ text, tags, type, project_id: projectId ?? null }) },
  );
}

export async function daemonSearchMemory(query: string, k: number) {
  return api<Array<{ rank: number; id: string; text: string; tags: string[] }>>(
    '/api/memories/search',
    { method: 'POST', body: JSON.stringify({ query, k }) },
  );
}

export async function daemonListMemories() {
  return api<Array<{ id: string; text: string; tags: string[]; createdAt: string; projectId: string | null }>>(
    '/api/memories',
  );
}

export async function daemonDeleteMemory(id: string) {
  return api<{ deleted: string }>(
    `/api/memories/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}

export async function daemonUpdateMemory(id: string, text: string, tags: string[], type?: string) {
  return api<{ oldId: string; newId: string; text: string; tags: string[]; type: string }>(
    `/api/memories/${encodeURIComponent(id)}`,
    { method: 'PUT', body: JSON.stringify({ text, tags, type }) },
  );
}

export async function daemonGetMemoryHistory(id: string) {
  return api<Array<{
    version: number; id: string; text: string; tags: string[];
    agent: string; isCurrent: boolean; createdAt: string;
  }>>(`/api/memories/${encodeURIComponent(id)}/history`);
}

export async function daemonRelateMemories(fromId: string, toId: string, relationType: string) {
  return api<{ from: string; to: string; relation: string }>(
    `/api/memories/${encodeURIComponent(fromId)}/relate`,
    { method: 'POST', body: JSON.stringify({ to_id: toId, relation_type: relationType }) },
  );
}

export async function daemonGetRelatedMemories(id: string) {
  return api<Array<{
    id: string; text: string; tags: string[]; relation: string;
    direction: string; agent: string; createdAt: string;
  }>>(`/api/memories/${encodeURIComponent(id)}/related`);
}

export async function daemonGetMemorySummary() {
  return api<{
    total: number;
    byType: Record<string, number>;
    byProject: Record<string, number>;
    topTags: Array<{ tag: string; count: number }>;
  }>('/api/summary');
}

export async function daemonGetProjectContext(projectId: string, type?: string) {
  const qs = type ? `?type=${encodeURIComponent(type)}` : '';
  return api<{
    project: string; type: string | null; count: number;
    items: unknown[]; summary?: string;
  }>(`/api/projects/${encodeURIComponent(projectId)}/context${qs}`);
}

export async function daemonListProjects() {
  return api<Array<{ id: string; name: string; memoryCount: number; active: boolean }>>(
    '/api/projects',
  );
}

export async function daemonCompletePlanItem(id: string) {
  return api<{ id: string; completed: boolean }>(
    `/api/memories/${encodeURIComponent(id)}/complete`,
    { method: 'POST' },
  );
}

export async function daemonListTrash() {
  return api<Array<{
    id: string; text: string; tags: string[]; type: string;
    projectId: string | null; createdAt: string; deletedAt: string; deletedBy: string | null;
  }>>('/api/trash');
}

export async function daemonRestoreMemory(id: string) {
  return api<{ restored: string }>(
    `/api/memories/${encodeURIComponent(id)}/restore`,
    { method: 'POST' },
  );
}

export async function daemonListSnapshots() {
  return api<Array<{ id: string; label: string; savedAt: number; memoryCount: number; size: number }>>('/api/snapshots');
}

export async function daemonCreateSnapshot(label = 'manual') {
  return api<{ id: string; label: string; savedAt: number; memoryCount: number; size: number }>(
    '/api/snapshots',
    { method: 'POST', body: JSON.stringify({ label }) },
  );
}

export async function daemonDeleteSnapshot(id: string) {
  return api<{ deleted: string }>(`/api/snapshots/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export function daemonSnapshotDownloadUrl(id: string): string {
  return `${DAEMON_API}/api/snapshots/${encodeURIComponent(id)}/download`;
}
