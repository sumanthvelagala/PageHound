/**
 * Connects this tab to the local pdf-search-bridge (see ../bridge) so Claude can call
 * search_documents / list_documents / read_page over MCP. Everything stays on this machine:
 * the tab opens a WebSocket to 127.0.0.1 and answers tool calls with its in-memory index.
 *
 * Opt-in: nothing connects until the user clicks the header chip.
 */
export interface BridgeHandlers {
  search(query: string, k: number): Promise<unknown>;
  list(): unknown;
  readPage(file: string, page: number): unknown;
}

export type BridgeStatus = 'off' | 'connecting' | 'connected';

const DEFAULT_URL = 'ws://127.0.0.1:9334';
const PREF_KEY = 'pdf-search:claude-bridge';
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
  let retryMs = 1000;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  async function dispatch(tool: string, args: Record<string, unknown>): Promise<unknown> {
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
      retryMs = 1000;
      socket.send(JSON.stringify({ type: 'hello', app: 'pdf-search', version: APP_VERSION }));
      onStatus('connected');
    };

    socket.onmessage = async ev => {
      let msg: { id?: string; tool?: string; args?: Record<string, unknown> };
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id === undefined || !msg.tool) return;
      try {
        const result = await dispatch(msg.tool, msg.args ?? {});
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
