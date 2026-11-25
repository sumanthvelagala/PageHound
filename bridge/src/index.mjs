/**
 * pdf-search-bridge
 *
 *   Claude ──MCP (JSON-RPC over stdio)──▶ this process ──JSON over WebSocket──▶ browser tab
 *
 * The browser tab holds the PDFs, the embeddings and the search code. This process only
 * relays tool calls to it. Nothing is stored here and no document text is logged.
 *
 * Tab protocol (JSON text frames):
 *   tab → bridge   {"type":"hello","app":"pdf-search","version":"..."}
 *   bridge → tab   {"id":"<n>","tool":"search_documents","args":{...}}
 *   tab → bridge   {"id":"<n>","result":<any JSON>}   or   {"id":"<n>","error":"message"}
 */
import http from 'node:http';
import readline from 'node:readline';
import { readFileSync } from 'node:fs';
import { attachWebSocketServer } from './ws.mjs';

const { version: VERSION } = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
);

export const DEFAULT_PORT = 9334;
export const DEFAULT_ORIGINS = [
  'https://pdf-search-79n.pages.dev',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

export const TOOLS = [
  {
    name: 'search_documents',
    description:
      'Semantic + keyword search over the PDFs the user has loaded in the PDF Search browser tab. ' +
      'Returns the most relevant verbatim passages with file name and page number.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural-language question or keywords.' },
        k: { type: 'integer', minimum: 1, maximum: 20, description: 'Number of passages (default 8).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_documents',
    description: 'List the PDFs currently loaded and indexed in the browser tab, with page and passage counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_page',
    description: 'Return the indexed text of one page of a loaded PDF (use after search_documents to see more context).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'File name exactly as returned by list_documents.' },
        page: { type: 'integer', minimum: 1, description: '1-based page number.' },
      },
      required: ['file', 'page'],
    },
  },
];

function validateArgs(tool, args) {
  const a = args ?? {};
  if (tool === 'search_documents') {
    if (typeof a.query !== 'string' || !a.query.trim()) return '`query` must be a non-empty string';
    if (a.k !== undefined && !(Number.isInteger(a.k) && a.k >= 1 && a.k <= 20)) return '`k` must be an integer 1-20';
  } else if (tool === 'read_page') {
    if (typeof a.file !== 'string' || !a.file) return '`file` must be a non-empty string';
    if (!(Number.isInteger(a.page) && a.page >= 1)) return '`page` must be an integer >= 1';
  }
  return null;
}

export function createBridge({
  port = DEFAULT_PORT,
  host = '127.0.0.1',
  origins = DEFAULT_ORIGINS,
  timeoutMs = 30_000,
  maxResultChars = 60_000,
  input = process.stdin,
  output = process.stdout,
  log = (...a) => console.error('[pdf-search-bridge]', ...a),
} = {}) {
  let tab = null;            // active Connection
  let tabInfo = null;        // from "hello"
  let nextId = 1;
  const pending = new Map(); // id -> {resolve, reject, timer}
  let listenError = null;

  // ── WebSocket side ──────────────────────────────────────────────────────────
  const server = http.createServer((_req, res) => {
    res.writeHead(404).end();   // plain HTTP is not served
  });
  const allowed = new Set(origins);
  attachWebSocketServer(server, {
    verifyOrigin: origin => origin !== undefined && allowed.has(origin),
    onConnection: ws => {
      if (tab) tab.close(4000, 'replaced by a newer tab');
      tab = ws;
      tabInfo = null;
      log('browser tab connected');

      ws.onMessage = text => {
        let msg;
        try { msg = JSON.parse(text); } catch { return; }
        if (msg?.type === 'hello') { tabInfo = { app: msg.app, version: msg.version }; return; }
        const p = pending.get(String(msg?.id));
        if (!p) return;
        pending.delete(String(msg.id));
        clearTimeout(p.timer);
        if (msg.error !== undefined) p.reject(new Error(String(msg.error)));
        else p.resolve(msg.result);
      };
      ws.onClose = () => {
        if (tab !== ws) return;
        tab = null; tabInfo = null;
        log('browser tab disconnected');
        for (const [id, p] of pending) {
          clearTimeout(p.timer);
          p.reject(new Error('The browser tab disconnected before answering.'));
          pending.delete(id);
        }
      };
    },
  });

  const listening = new Promise(resolve => {
    server.once('error', err => {
      listenError = err;
      log(err.code === 'EADDRINUSE'
        ? `port ${port} is already in use (another bridge running?). Tool calls will fail until it is free.`
        : `server error: ${err.message}`);
      resolve();
    });
    server.listen(port, host, () => {
      log(`listening on ws://${host}:${server.address().port}`);
      resolve();
    });
  });

  function callTab(tool, args) {
    if (listenError) {
      return Promise.reject(new Error(
        `The bridge could not open its local port (${listenError.code ?? listenError.message}). ` +
        'Close other Claude windows that started a bridge, or use a different --port.'));
    }
    if (!tab) {
      return Promise.reject(new Error(
        'No browser tab is connected. Ask the user to open the PDF Search app in their browser ' +
        'and keep that tab open (it shows "Claude connected" when ready).'));
    }
    const id = String(nextId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`The browser tab did not answer within ${timeoutMs / 1000}s (is the tab asleep or still indexing?).`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      tab.send(JSON.stringify({ id, tool, args: args ?? {} }));
    });
  }

  // ── MCP side (stdio, newline-delimited JSON-RPC 2.0) ────────────────────────
  const write = obj => output.write(JSON.stringify(obj) + '\n');
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

  async function handleToolCall(id, params) {
    const name = params?.name;
    if (!TOOLS.some(t => t.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
    const bad = validateArgs(name, params.arguments);
    if (bad) return reply(id, { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${bad}` }] });
    try {
      const result = await callTab(name, params.arguments);
      let text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      if (text.length > maxResultChars) {
        text = text.slice(0, maxResultChars) + '\n…[truncated by bridge; ask for fewer results]';
      }
      reply(id, { content: [{ type: 'text', text }] });
    } catch (err) {
      reply(id, { isError: true, content: [{ type: 'text', text: err.message }] });
    }
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;
    switch (method) {
      case 'initialize':
        return reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'pdf-search-bridge', version: VERSION },
        });
      case 'ping':       return isRequest && reply(id, {});
      case 'tools/list': return reply(id, { tools: TOOLS });
      case 'tools/call': return handleToolCall(id, params);
      default:
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);   // notifications are ignored
    }
  });

  return {
    ready: listening,
    get port() { return server.address()?.port; },
    get tabConnected() { return tab !== null; },
    get tabInfo() { return tabInfo; },
    closed: new Promise(resolve => rl.once('close', resolve)),
    close() {
      rl.close();
      tab?.close(1001, 'bridge shutting down');
      for (const p of pending.values()) clearTimeout(p.timer);
      server.close();
      server.closeAllConnections?.();
    },
  };
}
