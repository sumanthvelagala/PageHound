/**
 * Connects this tab to the local pagehound bridge (see ../bridge) so AI agents can call
 * search_documents / list_documents / read_page over MCP. Everything stays on this machine:
 * the tab opens a WebSocket to 127.0.0.1 and answers tool calls with its in-memory index.
 *
 * Auto-connect: probes on load. Connects silently if bridge is running, stays off if not.
 * Retries only after a successful connection drops (bridge restarted mid-session).
 */
export interface ActivityEvent {
  type: 'activity';
  tool: string;
  summary: string;
  agent: string;
  timestamp: number;
}

export interface BridgeHandlers {
  search(query: string, k: number): Promise<unknown>;
  list(): unknown;
  readPage(file: string, page: number): unknown;
  storeMemory(text: string, tags: string[], agent: string, type?: string): Promise<unknown>;
  searchMemory(query: string, k: number): Promise<unknown>;
  listMemories(): unknown;
  deleteMemory(id: string, agent: string): Promise<unknown>;
  updateMemory(id: string, text: string, tags: string[], agent: string, type?: string): Promise<unknown>;
  getMemoryHistory(id: string): Promise<unknown>;
  listProjects(): Promise<unknown>;
  setProject(id: string, name: string | undefined): Promise<unknown>;
  relateMemories(fromId: string, toId: string, relationType: string, agent: string): Promise<unknown>;
  getRelatedMemories(id: string): Promise<unknown>;
  getMemorySummary(): Promise<unknown>;
  getProjectContext(projectId: string, type?: string): Promise<unknown>;
  updateCurrentWork(projectId: string, text: string, agent: string): Promise<unknown>;
  addPlanItem(projectId: string, text: string, agent: string): Promise<unknown>;
  completePlanItem(id: string): Promise<unknown>;
  onActivity?(event: ActivityEvent): void;
}

export type BridgeStatus = 'off' | 'connecting' | 'connected';

const DEFAULT_URL = 'ws://127.0.0.1:9334';
const PREF_KEY = 'pagehound:bridge';
const APP_VERSION = '0.1.0';

export function loadPref(): boolean {
  try { return localStorage.getItem(PREF_KEY) === 'on'; } catch { return false; }
}
function savePref(on: boolean) {
  try { localStorage.setItem(PREF_KEY, on ? 'on' : 'off'); } catch { /* storage unavailable */ }
}

export function createMcpBridge(handlers: BridgeHandlers, onStatus: (s: BridgeStatus) => void, url = DEFAULT_URL) {
  let ws: WebSocket | null = null;
  let wanted = false;
  let hasConnected = false;   // true once a connection succeeds
  let retryMs = 1000;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  async function dispatch(tool: string, args: Record<string, unknown>, agent: string): Promise<unknown> {
    switch (tool) {
      case 'search_documents': {
        const query = String(args['query'] ?? '').trim();
        if (!query) throw new Error('query is required');
        const k = Math.min(20, Math.max(1, Number(args['k'] ?? 8) | 0));
        return handlers.search(query, k);
      }
      case 'list_documents':
        return handlers.list();
      case 'read_page':
        return handlers.readPage(String(args['file'] ?? ''), Number(args['page']));
      case 'store_memory': {
        const text = String(args['text'] ?? '').trim();
        if (!text) throw new Error('text is required');
        const tags = Array.isArray(args['tags']) ? args['tags'].map(String) : [];
        const type = args['type'] !== undefined ? String(args['type']) : undefined;
        return handlers.storeMemory(text, tags, agent, type);
      }
      case 'search_memory': {
        const query = String(args['query'] ?? '').trim();
        if (!query) throw new Error('query is required');
        const k = Math.min(20, Math.max(1, Number(args['k'] ?? 5) | 0));
        return handlers.searchMemory(query, k);
      }
      case 'list_memories':
        return handlers.listMemories();
      case 'delete_memory': {
        const id = String(args['id'] ?? '').trim();
        if (!id) throw new Error('id is required');
        return handlers.deleteMemory(id, agent);
      }
      case 'relate_memories': {
        const fromId = String(args['from_id'] ?? '').trim();
        const toId   = String(args['to_id']   ?? '').trim();
        const type   = String(args['relation_type'] ?? '').trim();
        if (!fromId) throw new Error('from_id is required');
        if (!toId)   throw new Error('to_id is required');
        if (!type)   throw new Error('relation_type is required');
        return handlers.relateMemories(fromId, toId, type, agent);
      }
      case 'get_related_memories': {
        const id = String(args['id'] ?? '').trim();
        if (!id) throw new Error('id is required');
        return handlers.getRelatedMemories(id);
      }
      case 'list_projects':
        return handlers.listProjects();
      case 'set_project': {
        const id   = String(args['id'] ?? '').trim();
        const name = args['name'] !== undefined ? String(args['name']).trim() : undefined;
        return handlers.setProject(id, name);
      }
      case 'get_memory_history': {
        const id = String(args['id'] ?? '').trim();
        if (!id) throw new Error('id is required');
        return handlers.getMemoryHistory(id);
      }
      case 'update_memory': {
        const id   = String(args['id']   ?? '').trim();
        const text = String(args['text'] ?? '').trim();
        if (!id)   throw new Error('id is required');
        if (!text) throw new Error('text is required');
        const tags  = Array.isArray(args['tags']) ? args['tags'].map(String) : [];
        const type  = args['type'] !== undefined ? String(args['type']) : undefined;
        return handlers.updateMemory(id, text, tags, agent, type);
      }
      case 'get_memory_summary':
        return handlers.getMemorySummary();
      case 'get_project_context': {
        const projectId = String(args['project_id'] ?? '').trim();
        if (!projectId) throw new Error('project_id is required');
        const type = args['type'] !== undefined ? String(args['type']) : undefined;
        return handlers.getProjectContext(projectId, type);
      }
      case 'update_current_work': {
        const projectId = String(args['project_id'] ?? '').trim();
        const text      = String(args['text']       ?? '').trim();
        if (!projectId) throw new Error('project_id is required');
        if (!text)      throw new Error('text is required');
        return handlers.updateCurrentWork(projectId, text, agent);
      }
      case 'add_plan_item': {
        const projectId = String(args['project_id'] ?? '').trim();
        const text      = String(args['text']       ?? '').trim();
        if (!projectId) throw new Error('project_id is required');
        if (!text)      throw new Error('text is required');
        return handlers.addPlanItem(projectId, text, agent);
      }
      case 'complete_plan_item': {
        const id = String(args['id'] ?? '').trim();
        if (!id) throw new Error('id is required');
        return handlers.completePlanItem(id);
      }
      default:
        throw new Error(`Unknown tool: ${tool}`);
    }
  }

  function connect() {
    if (!wanted) return;
    onStatus('connecting');
    const socket = new WebSocket(url);
    ws = socket;

    socket.onopen = () => {
      hasConnected = true;
      retryMs = 1000;
      socket.send(JSON.stringify({ type: 'hello', app: 'pagehound', version: APP_VERSION }));
      onStatus('connected');
    };

    socket.onmessage = async ev => {
      let msg: { id?: string; type?: string; tool?: string; args?: Record<string, unknown>; agent?: string; summary?: string; timestamp?: number };
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.type === 'activity') {
        handlers.onActivity?.({ type: 'activity', tool: msg.tool ?? '', summary: msg.summary ?? '', agent: msg.agent ?? 'agent', timestamp: msg.timestamp ?? Date.now() });
        return;
      }
      if (msg.id === undefined || !msg.tool) return;
      try {
        const result = await dispatch(msg.tool, msg.args ?? {}, msg.agent ?? 'agent');
        socket.send(JSON.stringify({ id: msg.id, result }));
      } catch (err) {
        socket.send(JSON.stringify({ id: msg.id, error: err instanceof Error ? err.message : String(err) }));
      }
    };

    socket.onclose = ev => {
      if (ws === socket) ws = null;
      if (!wanted) return;
      if (ev.code === 4000) {          // a newer tab took over: stop fighting for the connection
        wanted = false;
        savePref(false);
        onStatus('off');
        return;
      }
      if (!hasConnected) {
        // First probe failed — bridge not running. Drop silently, don't retry.
        wanted = false;
        onStatus('off');
        return;
      }
      // Had a live connection — bridge may have restarted. Retry with backoff.
      onStatus('connecting');
      retryTimer = setTimeout(connect, retryMs);
      retryMs = Math.min(retryMs * 2, 10_000);
    };
    socket.onerror = () => { /* onclose follows and schedules the retry */ };
  }

  return {
    enable() {
      if (wanted) return;
      wanted = true;
      savePref(true);
      connect();
    },
    disable() {
      wanted = false;
      savePref(false);
      clearTimeout(retryTimer);
      ws?.close(1000);
      ws = null;
      onStatus('off');
    },
    get enabled() { return wanted; },
  };
}
