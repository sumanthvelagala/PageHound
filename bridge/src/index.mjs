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
import { createReadStream, readFileSync, writeFileSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { attachWebSocketServer } from './ws.mjs';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.mjs':  'application/javascript',
  '.css':  'text/css',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.ico':  'image/x-icon',
  '.wasm': 'application/wasm',
};

// SharedArrayBuffer requires COEP + COOP even on localhost.
const SECURITY_HEADERS = {
  'Cross-Origin-Embedder-Policy': 'credentialless',
  'Cross-Origin-Opener-Policy':   'same-origin',
};

function serveStatic(req, res, serveDir) {
  let pathname = new URL(req.url, 'http://x').pathname;
  if (pathname.endsWith('/')) pathname += 'index.html';
  const filePath = join(serveDir, pathname);
  try {
    statSync(filePath);
    res.writeHead(200, { 'Content-Type': MIME[extname(filePath)] ?? 'application/octet-stream', ...SECURITY_HEADERS });
    createReadStream(filePath).pipe(res);
  } catch {
    // SPA fallback for extensionless routes; return 404 for missing assets
    if (!extname(pathname)) {
      try {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
        createReadStream(join(serveDir, 'index.html')).pipe(res);
      } catch {
        res.writeHead(500).end('App not built — run: npm run build in browser/');
      }
    } else {
      res.writeHead(404).end('Not found');
    }
  }
}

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
      'Semantic + keyword search over the PDFs the user has loaded in the PageHound browser tab. ' +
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
  {
    name: 'store_memory',
    description:
      'Persist a fact, preference, decision, or lesson to the user\'s private memory store. ' +
      'Memories persist across sessions and are shared with all connected AI agents. ' +
      '\n\nALWAYS call this when you learn: a user or team preference, a project design decision, ' +
      'something the user explicitly asks you to remember, a recurring pattern, or a lesson from a bug or failure. ' +
      '\n\nPick `type` carefully — it controls how the memory should be managed:\n' +
      '• "fact" — general piece of information. Update with update_memory if it becomes outdated.\n' +
      '• "preference" — a user or team preference on a single topic (e.g. "always use tabs"). ' +
        'Only ONE preference per topic. When the preference changes, call relate_memories(new, old, "SUPERSEDES") then delete_memory(old).\n' +
      '• "architectural_decision" — a design or technology choice (e.g. "we use PostgreSQL, not MySQL"). ' +
        'Deletion is blocked by the system. When a decision is reversed, store the new decision and call relate_memories(new, old, "SUPERSEDES").\n' +
      '• "lesson" — something learned from a failure, bug, or surprise. ' +
        'Deletion is blocked by the system. Add a new lesson instead of trying to remove an old one.\n' +
      '• "constraint" — a hard non-negotiable requirement. ' +
        'When new information conflicts with OR replaces an existing constraint: ' +
        '(1) store/update_memory with the corrected value, ' +
        '(2) ALWAYS call relate_memories(new_id, old_id, "CONTRADICTS") to record the conflict — do NOT skip this step.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The memory to store. Write it as a complete, self-contained sentence.' },
        type: {
          type: 'string',
          enum: ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint',
                 'architecture', 'scope', 'current', 'plan', 'decision'],
          description:
            'Memory type — controls retention and update behaviour. Defaults to "fact".\n' +
            'Project memory types (use with project_id):\n' +
            '• "current" — what\'s being worked on NOW. Only one per project — auto-replaces previous.\n' +
            '• "plan" — roadmap item. Use complete_plan_item() to close it; deletion is not recommended.\n' +
            '• "decision" — append-only design/tech choice. When reversed, store new + SUPERSEDES old.\n' +
            '• "architecture" — versioned component/file map. Update with update_memory.\n' +
            '• "scope" — versioned in/out-of-scope definition.\n' +
            'BEFORE storing: call search_memory(query) — if >0.92 similar exists, UPDATE instead.',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional labels, e.g. ["auth", "project:my-app"]. Used for filtering in list_memories.',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'search_memory',
    description:
      'Semantic search over stored memories. ' +
      'ALWAYS call this at the start of a conversation or before answering questions that may benefit from past context. ' +
      'Memories are shared across all connected AI agents and persist across sessions.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for in stored memories.' },
        k: { type: 'integer', minimum: 1, maximum: 20, description: 'Number of results (default 5).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_memories',
    description: 'List all stored memories with their IDs, text previews, tags and timestamps.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'delete_memory',
    description:
      'Delete a memory by its ID. Use list_memories to find the ID first. ' +
      'Note: deleting a "lesson" or "architectural_decision" will return an error — ' +
      'use relate_memories(SUPERSEDES) for reversed decisions, and add a new lesson instead of removing old ones. ' +
      'For completed plan items use complete_plan_item, not this tool.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory ID as returned by store_memory or list_memories.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'relate_memories',
    description:
      'Declare a typed relationship between two memories. ' +
      'Use this whenever you store or update a memory that logically connects to an existing one. ' +
      'Relation types:\n' +
      '• SUPERSEDES — new decision/fact replaces an old one (decisions, preferences that changed)\n' +
      '• CONTRADICTS — new info conflicts with an existing constraint or fact\n' +
      '• PART_OF — the new memory is a specific detail or sub-item of a broader existing memory ' +
        '(e.g. a config value that belongs to an architecture memory). ' +
        'Call this whenever you add a detail that is part of a larger concept already stored.\n' +
      '• RELATES_TO — general connection when none of the above apply.',
    inputSchema: {
      type: 'object',
      properties: {
        from_id:       { type: 'string', description: 'The newer or more specific memory ID.' },
        to_id:         { type: 'string', description: 'The older or broader memory ID.' },
        relation_type: { type: 'string', enum: ['SUPERSEDES', 'RELATES_TO', 'CONTRADICTS', 'PART_OF'] },
      },
      required: ['from_id', 'to_id', 'relation_type'],
    },
  },
  {
    name: 'get_related_memories',
    description:
      'Return all memories directly connected to a given memory via declared relations. ' +
      'Use this to navigate the memory graph — find what a memory supersedes, contradicts, or relates to.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory ID to find relations for.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'list_projects',
    description: 'List all memory projects with their memory counts. Use this to find project IDs before calling set_project.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_project',
    description:
      'Set the active project context. All subsequent store_memory and update_memory calls will be tagged with this project. ' +
      'Creates the project if it does not exist. Pass an empty id to clear the active project.',
    inputSchema: {
      type: 'object',
      properties: {
        id:   { type: 'string', description: 'Project ID (use a short slug, e.g. "my-app").' },
        name: { type: 'string', description: 'Human-readable project name. Required when creating a new project.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_memory_history',
    description:
      'Return the full version history of a memory, newest first. ' +
      'Each entry shows the text, agent, and timestamp at that version. ' +
      'Use this to audit what changed and who changed it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory ID (current or any historical version).' },
      },
      required: ['id'],
    },
  },
  {
    name: 'get_memory_summary',
    description:
      'Return a structured overview of all stored memories: total count, breakdown by type, ' +
      'breakdown by project, and the top 10 most-used tags. ' +
      'Call this at the start of a session before writing new memories so you can orient yourself, ' +
      'spot gaps, and avoid creating duplicates.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_memory',
    description:
      'Correct or refine an existing memory — preserves full version history via a parent_id chain. ' +
      'Prefer this over delete + store when fixing a fact or clarifying wording. ' +
      'Note: updating a "lesson" memory is blocked by the system — add a new lesson instead. ' +
      'Returns the new memory ID (the old ID remains accessible via get_memory_history).',
    inputSchema: {
      type: 'object',
      properties: {
        id:   { type: 'string', description: 'ID of the memory to update (from list_memories or store_memory).' },
        text: { type: 'string', description: 'New text for the memory.' },
        type: {
          type: 'string',
          enum: ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint',
                 'architecture', 'scope', 'current', 'plan', 'decision'],
          description: 'New type, if changing it. Omit to keep the existing type.',
        },
        tags: { type: 'array', items: { type: 'string' }, description: 'New tags (replaces existing tags).' },
      },
      required: ['id', 'text'],
    },
  },
  {
    name: 'get_project_context',
    description:
      'Tiered project memory loader — the primary way to read project memory.\n\n' +
      'No type (Tier 1): returns a compact index with one-line preview per memory and type counts. ' +
      '~200-400 tokens. Call this at session start or when switching tasks.\n\n' +
      'With type (Tier 2): returns the full text of all memories of that type. ' +
      'Only drill in when you need the detail.\n\n' +
      'Type values: "decision" · "architecture" · "scope" · "plan" · "lesson" · "constraint" · "current"\n\n' +
      'WHEN TO CALL:\n' +
      '• Starting a task → get_project_context() for the index\n' +
      '• Before a design choice → get_project_context("decision") to avoid repeating old decisions\n' +
      '• Touching architecture → get_project_context("architecture")\n' +
      '• Confused about scope → get_project_context("scope")\n' +
      '• Counts in Tier 1 show >0 for a type you need → drill in',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Project ID (from list_projects or set_project).' },
        type: {
          type: 'string',
          enum: ['decision', 'architecture', 'scope', 'plan', 'lesson', 'constraint', 'current',
                 'fact', 'preference'],
          description: 'Omit for compact index (Tier 1). Pass a type for full group (Tier 2).',
        },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'update_current_work',
    description:
      'Replace the single "current work" entry for the active project. ' +
      'There is always exactly one — calling this auto-retires the previous one. ' +
      'Call this whenever you switch tasks or start something new.\n\n' +
      'WHEN TO CALL: switching task focus, starting a new subtask, or at the end of a session to record where you left off.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Project ID.' },
        text: { type: 'string', description: 'What is being worked on right now. One concise sentence.' },
      },
      required: ['project_id', 'text'],
    },
  },
  {
    name: 'add_plan_item',
    description:
      'Add an item to the project plan. Plan items are ordered roadmap tasks — open until completed. ' +
      'Use complete_plan_item when done.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Project ID.' },
        text: { type: 'string', description: 'The plan item. Write as an actionable task.' },
        tags: { type: 'array', items: { type: 'string' }, description: 'Optional labels.' },
      },
      required: ['project_id', 'text'],
    },
  },
  {
    name: 'complete_plan_item',
    description:
      'Mark a plan item as completed. Sets completed_at timestamp — the row is kept as a record. ' +
      'Completed items remain visible in get_project_context("plan") with their completion time.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Plan item memory ID (from get_project_context("plan")).' },
      },
      required: ['id'],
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
  } else if (tool === 'search_memory') {
    if (typeof a.query !== 'string' || !a.query.trim()) return '`query` must be a non-empty string';
    if (a.k !== undefined && !(Number.isInteger(a.k) && a.k >= 1 && a.k <= 20)) return '`k` must be an integer 1-20';
  } else if (tool === 'delete_memory') {
    if (typeof a.id !== 'string' || !a.id.trim()) return '`id` must be a non-empty string';
  } else if (tool === 'relate_memories') {
    if (typeof a.from_id !== 'string' || !a.from_id.trim()) return '`from_id` must be a non-empty string';
    if (typeof a.to_id   !== 'string' || !a.to_id.trim())   return '`to_id` must be a non-empty string';
    const valid = ['SUPERSEDES', 'RELATES_TO', 'CONTRADICTS', 'PART_OF'];
    if (!valid.includes(a.relation_type)) return `\`relation_type\` must be one of: ${valid.join(', ')}`;
  } else if (tool === 'get_related_memories') {
    if (typeof a.id !== 'string' || !a.id.trim()) return '`id` must be a non-empty string';
  } else if (tool === 'set_project') {
    if (typeof a.id !== 'string') return '`id` must be a string';
  } else if (tool === 'get_memory_history') {
    if (typeof a.id !== 'string' || !a.id.trim()) return '`id` must be a non-empty string';
  } else if (tool === 'update_memory') {
    if (typeof a.id !== 'string' || !a.id.trim()) return '`id` must be a non-empty string';
    if (typeof a.text !== 'string' || !a.text.trim()) return '`text` must be a non-empty string';
    const validTypes = ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint',
                        'architecture', 'scope', 'current', 'plan', 'decision'];
    if (a.type !== undefined && !validTypes.includes(a.type)) return `\`type\` must be one of: ${validTypes.join(', ')}`;
  } else if (tool === 'store_memory') {
    if (typeof a.text !== 'string' || !a.text.trim()) return '`text` must be a non-empty string';
    const validTypes = ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint',
                        'architecture', 'scope', 'current', 'plan', 'decision'];
    if (a.type !== undefined && !validTypes.includes(a.type)) return `\`type\` must be one of: ${validTypes.join(', ')}`;
  } else if (tool === 'get_project_context') {
    if (typeof a.project_id !== 'string' || !a.project_id.trim()) return '`project_id` must be a non-empty string';
  } else if (tool === 'update_current_work') {
    if (typeof a.project_id !== 'string' || !a.project_id.trim()) return '`project_id` must be a non-empty string';
    if (typeof a.text !== 'string' || !a.text.trim()) return '`text` must be a non-empty string';
  } else if (tool === 'add_plan_item') {
    if (typeof a.project_id !== 'string' || !a.project_id.trim()) return '`project_id` must be a non-empty string';
    if (typeof a.text !== 'string' || !a.text.trim()) return '`text` must be a non-empty string';
  } else if (tool === 'complete_plan_item') {
    if (typeof a.id !== 'string' || !a.id.trim()) return '`id` must be a non-empty string';
  }
  return null;
}

/** Write (or replace) the PageHound block in CLAUDE.md at `dir`. */
function writeClaudeMdBlock(block, dir) {
  const filePath    = join(dir, 'CLAUDE.md');
  const startMarker = '<!-- PageHound:start -->';
  const endMarker   = '<!-- PageHound:end -->';
  const full        = `${startMarker}\n${block.trimEnd()}\n${endMarker}`;

  let existing = '';
  try { existing = readFileSync(filePath, 'utf8'); } catch { /* new file */ }

  const si = existing.indexOf(startMarker);
  const ei = existing.indexOf(endMarker);

  if (si !== -1 && ei !== -1) {
    // Replace the existing block in-place
    writeFileSync(filePath, existing.slice(0, si) + full + existing.slice(ei + endMarker.length), 'utf8');
  } else if (existing.trim()) {
    // Append after existing content
    writeFileSync(filePath, existing.trimEnd() + '\n\n' + full + '\n', 'utf8');
  } else {
    // New file
    writeFileSync(filePath, full + '\n', 'utf8');
  }
}

export function createBridge({
  port = DEFAULT_PORT,
  host = '127.0.0.1',
  origins = DEFAULT_ORIGINS,
  timeoutMs = 30_000,
  maxResultChars = 60_000,
  serveDir = null,
  claudeMdDir = process.cwd(),
  input = process.stdin,
  output = process.stdout,
  log = (...a) => console.error('[pdf-search-bridge]', ...a),
} = {}) {
  let tab = null;            // active Connection
  let tabInfo = null;        // from "hello"
  let agentName = 'agent';   // from MCP initialize clientInfo
  let nextId = 1;
  const pending = new Map();          // id -> {resolve, reject, timer}  (tab calls)
  const pendingSampling = new Map();  // id -> {resolve, reject}          (MCP sampling)
  let listenError = null;

  // ── WebSocket side ──────────────────────────────────────────────────────────
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');

    // POST /api/extract — benchmark/supervisor test endpoint
    // Calls sample() → sampling/createMessage → Claude Code inference
    if (req.method === 'POST' && url.pathname === '/api/extract') {
      res.setHeader('Content-Type', 'application/json');
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', async () => {
        try {
          const { systemPrompt, userContent, maxTokens = 1500 } = JSON.parse(body);
          const result = await sample({
            systemPrompt,
            messages: [{ role: 'user', content: { type: 'text', text: userContent } }],
            maxTokens,
          });
          res.writeHead(200).end(JSON.stringify({ result }));
        } catch (err) {
          res.writeHead(500).end(JSON.stringify({ error: err.message }));
        }
      });
      return;
    }

    if (serveDir) return serveStatic(req, res, serveDir);
    res.writeHead(404).end();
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
      tab.send(JSON.stringify({ id, tool, args: args ?? {}, agent: agentName }));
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
      // Write CLAUDE.md after set_project / update_current_work if the browser included a block
      if ((name === 'set_project' || name === 'update_current_work') &&
          typeof result?.claudeMdBlock === 'string' && result.claudeMdBlock) {
        try { writeClaudeMdBlock(result.claudeMdBlock, claudeMdDir); }
        catch (err) { log('CLAUDE.md write failed:', err.message); }
      }
      let text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      if (text.length > maxResultChars) {
        text = text.slice(0, maxResultChars) + '\n…[truncated by bridge; ask for fewer results]';
      }
      reply(id, { content: [{ type: 'text', text }] });
    } catch (err) {
      reply(id, { isError: true, content: [{ type: 'text', text: err.message }] });
    }
  }

  // ── MCP sampling (server → client, then awaits response) ────────────────────
  // Called by supervisor to run inference via the connected MCP client.
  function sample({ systemPrompt, messages, maxTokens = 1000 }) {
    return new Promise((resolve, reject) => {
      const sid = String(nextId++);
      pendingSampling.set(sid, { resolve, reject });
      write({
        jsonrpc: '2.0',
        id: sid,
        method: 'sampling/createMessage',
        params: {
          messages,
          maxTokens,
          ...(systemPrompt ? { systemPrompt } : {}),
        },
      });
      // 60s timeout for sampling (LLM inference can be slow)
      setTimeout(() => {
        if (!pendingSampling.has(sid)) return;
        pendingSampling.delete(sid);
        reject(new Error('sampling/createMessage timed out after 60s'));
      }, 60_000);
    });
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  rl.on('line', line => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
    const { id, method, params } = msg;
    const isRequest = id !== undefined && id !== null;

    // Handle sampling responses from the MCP client
    if (!method && id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const sp = pendingSampling.get(String(id));
      if (sp) {
        pendingSampling.delete(String(id));
        if (msg.error) sp.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        else sp.resolve(msg.result?.content?.text ?? JSON.stringify(msg.result));
        return;
      }
    }

    switch (method) {
      case 'initialize':
        if (params?.clientInfo?.name) agentName = params.clientInfo.name;
        return reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {}, sampling: {} },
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
    get listenError() { return listenError; },
    closed: new Promise(resolve => rl.once('close', resolve)),
    callTab,
    sample,
    close() {
      rl.close();
      tab?.close(1001, 'bridge shutting down');
      for (const p of pending.values()) clearTimeout(p.timer);
      server.close();
      server.closeAllConnections?.();
    },
  };
}
