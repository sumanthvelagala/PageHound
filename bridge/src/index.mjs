/**
 * pagehound bridge
 *
 *   Agent ──MCP (JSON-RPC over stdio)──▶ this process
 *                                              ├──JSON over WebSocket──▶ browser tab  (Mode 1: tab connected)
 *                                              └──local Node handlers──▶ ~/.pagehound/ (Mode 2: standalone)
 *
 * Mode detection is automatic: if a browser tab connects, it is used as the compute layer.
 * If no tab is connected, tool calls are handled locally using PGlite + Transformers.js.
 *
 * Tab protocol (JSON text frames):
 *   tab → bridge   {"type":"hello","app":"pagehound","version":"..."}
 *   bridge → tab   {"id":"<n>","tool":"search_documents","args":{...}}
 *   tab → bridge   {"id":"<n>","result":<any JSON>}   or   {"id":"<n>","error":"message"}
 */
import http from 'node:http';
import readline from 'node:readline';
import { appendFileSync, createReadStream, readFileSync, writeFileSync, statSync } from 'node:fs';
import { extname, join, resolve as resolvePath } from 'node:path';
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
  const filePath = resolvePath(join(serveDir, pathname));
  const root     = resolvePath(serveDir);
  if (filePath !== root && !filePath.startsWith(root + '/')) {
    res.writeHead(403).end('Forbidden');
    return;
  }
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

let VERSION = '0.3.0';
try {
  ({ version: VERSION } = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ));
} catch { /* running as compiled binary — use hardcoded version */ }

export const DEFAULT_PORT = 9334;
export const DEFAULT_ORIGINS = [
  'https://pagehound.dev',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

export const TOOLS = [
  {
    name: 'search_documents',
    description:
      'Semantic + keyword search over the user\'s indexed PDFs. ' +
      'Returns the most relevant verbatim passages with file name and page number. ' +
      'Try this early in any task — the user may have indexed relevant API docs, specs, or references. Call list_documents first to see what is available.',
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
    description: 'List all indexed PDFs with page and passage counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_page',
    description: 'Return the full text of one page from an indexed PDF (use after search_documents to read more context).',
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
      'Persist a memory across sessions. Shared with all connected agents.\n\n' +
      'ALWAYS call search_memory(query) first — if >0.92 similarity exists, call update_memory instead.\n\n' +
      'Store GENERALIZABLE insights, not task-specific summaries. Good memories:\n' +
      '• Architectural patterns: "Module X uses Y as the base class for Z"\n' +
      '• Key files/entry points: "Bugs in feature A always trace to file B"\n' +
      '• Invariants: "This shared list is mutated in place — all handlers see changes"\n' +
      '• Pitfalls: "Never use builtin_str here — use to_native_string for Py2/3 compat"\n' +
      'Bad memories (too specific, not reusable): "Fixed issue #123 by changing line 45"\n\n' +
      'Scope:\n' +
      '• No project set → global (facts, preferences, cross-project lessons)\n' +
      '• After set_project → project-scoped (decisions, plans, architecture, scope, lessons, constraints)\n\n' +
      'Pick `type` — controls retention and update rules (see enum description).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Complete, self-contained sentence.' },
        type: {
          type: 'string',
          enum: ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint',
                 'architecture', 'scope', 'current', 'plan', 'decision'],
          description:
            'Defaults to "fact". Controls retention:\n' +
            '• fact — general info, update when outdated\n' +
            '• preference — one per topic; when changed: SUPERSEDES old + delete old\n' +
            '• architectural_decision — append-only, deletion blocked; reversed: store new + SUPERSEDES old\n' +
            '• lesson — immutable record, deletion blocked; add new lessons instead\n' +
            '• constraint — hard requirement; when conflicts: relate_memories(new, old, CONTRADICTS)\n' +
            '• decision — project-scoped append-only choice\n' +
            '• architecture — versioned; use update_memory to revise\n' +
            '• scope — versioned in/out-of-scope; use update_memory\n' +
            '• current — one per project, auto-replaces previous; prefer update_current_work\n' +
            '• plan — roadmap task; close with complete_plan_item, never delete',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional labels for filtering.',
        },
      },
      required: ['text'],
    },
  },
  {
    name: 'search_memory',
    description:
      'Semantic search over global memories + current project memories.\n\n' +
      'Call this:\n' +
      '• Before store_memory — dedup guard (>0.92 similarity → update_memory instead)\n' +
      '• To recall a fact, preference, or lesson mid-task\n' +
      '• As a fallback when get_project_context returns no results — it covers global and unscoped memories\n\n' +
      'For structured project memory (decisions, plans, architecture) use get_project_context — not this.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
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
      'Delete a memory by its ID. Use list_memories to find the ID first.\n\n' +
      'Use delete_memory when an entry is fully abandoned or replaced and keeping it would mislead future retrievals — ' +
      'for example, a library or service that has been removed from the codebase, or a practice that is now forbidden. ' +
      'After deleting, store a new memory for the replacement.\n\n' +
      'Restrictions: "lesson" and "architectural_decision" memories cannot be deleted (system-enforced) — ' +
      'use relate_memories(SUPERSEDES) to record that a decision was reversed, and add a new lesson instead of removing old ones. ' +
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
      'Call this after storing a memory that logically connects to an existing one.\n\n' +
      'Relation types:\n' +
      '• SUPERSEDES — the newer memory replaces the older one (a decision reversed, a value updated, a preference changed)\n' +
      '• CONTRADICTS — two memories are in direct conflict: incompatible constraints, opposing team preferences on the same topic, or a new fact that contradicts an existing one. Use this when both memories must be kept but readers need to know they disagree.\n' +
      '• PART_OF — the new memory is a detail or sub-item of a broader existing memory (a config value that belongs to an architecture memory, a step that belongs to a plan)\n' +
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
    description: 'List all projects with memory counts. Call before set_project if you need to find an existing project ID.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_project',
    description:
      'Set the active project. Call at session start when working on a known project.\n\n' +
      'Effect: all subsequent store_memory calls are tagged with this project. ' +
      'Auto-writes a compact project context block (read for free on next session). ' +
      'Creates project if it does not exist. Pass empty id to clear.',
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
      'Structured overview: total count, breakdown by type and project, top 10 tags. ' +
      'Call at session start to orient before writing, or when you want a quick count without loading all content.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_memory',
    description:
      'Revise an existing memory in place — preserves the full version history via a parent_id chain.\n\n' +
      'Use update_memory in two situations:\n' +
      '• Correction: the current text is wrong or misleading and needs to be fixed\n' +
      '• Evolution: a value or decision changes over time (e.g. a config limit goes from 60 → 400 → 150). ' +
      'Each update_memory call records the previous value in history; call get_memory_history to replay the full sequence.\n\n' +
      'Prefer update_memory over delete + store — the history is preserved and the memory ID family stays connected. ' +
      'Note: updating a "lesson" memory is blocked — add a new lesson instead. ' +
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
      'Primary way to read structured project memory — decisions, architecture, scope, plans, lessons, constraints.\n\n' +
      'No type → compact index (~200-400 tokens): one-line preview per memory + type counts. Call at session start.\n' +
      'With type → full text for that type only. Drill in when Tier 1 counts show >0 for a type you need.\n\n' +
      'Types: decision · architecture · scope · plan · lesson · constraint · current\n\n' +
      'Use this for project knowledge. Use search_memory for ad-hoc recall or cross-project queries.',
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
      'Replace the "current work" entry for the project — always exactly one, auto-retires the previous. ' +
      'Call when switching tasks, starting a subtask, or at session end to record where you left off. ' +
      'Also rewrites the project context block.',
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
  {
    name: 'ingest_document',
    description:
      'Index a PDF from the local filesystem into the standalone knowledge base (~/.pagehound/). ' +
      'No browser tab required. After ingestion the PDF is searchable via search_documents. ' +
      'Accepts an absolute or relative path. Use this when running in standalone mode.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or relative path to the PDF file.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'remove_document',
    description:
      'Remove an indexed PDF and all its chunks from the standalone knowledge base. ' +
      'Use list_documents to find the exact file name. ' +
      'This frees index capacity — the index holds up to 50,000 chunks (~30-40 average PDFs).',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'File name exactly as returned by list_documents.' },
      },
      required: ['name'],
    },
  },
];

// ── MCP Prompts ───────────────────────────────────────────────────────────────
// Exposes usage instructions so agents work correctly without a CLAUDE.md file.
// Clients that support prompts/list (Claude Desktop, etc.) can auto-inject these.

export const PROMPTS = [
  {
    name:        'pagehound-instructions',
    description: 'When and how to use PageHound memory and document tools — include at session start for best results',
  },
];

const PROMPT_CONTENT = {
  'pagehound-instructions': `# PageHound Memory — Usage Instructions

You have access to PageHound memory and document tools via MCP. Use them proactively — do not wait to be asked.

## Session start (once per conversation, in order)
1. Call set_project(id) with the current repo/project slug (e.g. "my-app"). This scopes all memories to the right project for the rest of the session. Skip only if you have no project context.
2. Call get_project_context() to load what was last worked on and any active plans.

## When to READ (before answering)
- Any question about past decisions, architecture, config, or project context → search_memory(query) first
- Looking up API docs, specs, or reference material → list_documents(), then search_documents(query)
- A search result says "see page N for details" → read_page(file, page_num)
- Memory has relations (conflicts, superseded decisions) → get_related_memories(id)
- Need a value at a specific point in time → get_memory_history(id)

## When to WRITE (without being asked)
- Technical decision made → store_memory(text) — always search first to avoid duplicates
- New constraint or non-obvious fact discovered → store_memory(text)
- Starting work on a feature → add_plan_item(project_id, text) for each step
- Completing a step → complete_plan_item(id)
- Switching tasks or pausing work → update_current_work(text) with current state
- A stored memory is now wrong → update_memory(id, new_text) — do not create a duplicate
- Two memories are related → relate_memories(from_id, type, to_id)

## Discipline rules
- BEFORE storing → call search_memory() first; if it already exists, update instead
- NEVER store the same fact twice
- Keep memories factual and specific — include IDs, values, names, not vague descriptions
- Memories survive context compaction and session restarts — they are the user's long-term knowledge base`,
};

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
  } else if (tool === 'ingest_document') {
    if (typeof a.path !== 'string' || !a.path.trim()) return '`path` must be a non-empty string';
  } else if (tool === 'remove_document') {
    if (typeof a.name !== 'string' || !a.name.trim()) return '`name` must be a non-empty string';
  }
  return null;
}

/** Write (or replace) the PageHound block in a config file at `dir`. */
function writeConfigBlock(block, filePath) {
  const startMarker = '<!-- PageHound:start -->';
  const endMarker   = '<!-- PageHound:end -->';
  const full        = `${startMarker}\n${block.trimEnd()}\n${endMarker}`;

  let existing = '';
  try { existing = readFileSync(filePath, 'utf8'); } catch { /* new file */ }

  const si = existing.indexOf(startMarker);
  const ei = existing.indexOf(endMarker);

  if (si !== -1 && ei !== -1) {
    writeFileSync(filePath, existing.slice(0, si) + full + existing.slice(ei + endMarker.length), 'utf8');
  } else if (existing.trim()) {
    writeFileSync(filePath, existing.trimEnd() + '\n\n' + full + '\n', 'utf8');
  } else {
    writeFileSync(filePath, full + '\n', 'utf8');
  }
}

/** Write (or replace) the PageHound block in CLAUDE.md and AGENTS.md at `dir`. */
function writeClaudeMdBlock(block, dir) {
  writeConfigBlock(block, join(dir, 'CLAUDE.md'));
  writeConfigBlock(block, join(dir, 'AGENTS.md'));
}

function summarise(tool, args) {
  const a = args ?? {};
  switch (tool) {
    case 'search_documents':     return `"${String(a.query ?? '').slice(0, 60)}"`;
    case 'list_documents':       return 'listed documents';
    case 'read_page':            return `${a.file} p.${a.page}`;
    case 'store_memory':         return `"${String(a.text ?? '').slice(0, 60)}"`;
    case 'search_memory':        return `"${String(a.query ?? '').slice(0, 60)}"`;
    case 'list_memories':        return 'listed memories';
    case 'delete_memory':        return `id ${a.id}`;
    case 'update_memory':        return `"${String(a.text ?? '').slice(0, 60)}"`;
    case 'get_memory_history':   return `id ${a.id}`;
    case 'get_memory_summary':   return 'memory summary';
    case 'relate_memories':      return `${a.from_id} ${a.relation_type} ${a.to_id}`;
    case 'get_related_memories': return `id ${a.id}`;
    case 'list_projects':        return 'listed projects';
    case 'set_project':          return `project "${a.id}"`;
    case 'get_project_context':  return `${a.project_id}${a.type ? ` / ${a.type}` : ''}`;
    case 'update_current_work':  return `"${String(a.text ?? '').slice(0, 60)}"`;
    case 'add_plan_item':        return `"${String(a.text ?? '').slice(0, 60)}"`;
    case 'complete_plan_item':   return `id ${a.id}`;
    case 'ingest_document':      return String(a.path ?? '').split('/').pop() ?? String(a.path ?? '');
    case 'remove_document':      return String(a.name ?? '');
    default:                     return '';
  }
}

/**
 * createMcpSession — handle one MCP connection over arbitrary input/output streams.
 *
 * Used by daemon.mjs to handle each socket connection independently.
 * `callTool(name, args, agent)` is called for every tools/call request.
 */
export function createMcpSession(input, output, {
  callTool,
  claudeMdDir  = process.cwd(),
  toolCallLog  = null,
  maxResultChars = 60_000,
  log          = (...a) => console.error('[pagehound]', ...a),
} = {}) {
  let agentName = 'agent';

  const write = obj => output.write(JSON.stringify(obj) + '\n');
  const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
  const fail  = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

  function handlePromptGetInner(id, params) {
    const name = params?.name;
    const p = PROMPTS.find(p => p.name === name);
    if (!p) return fail(id, -32602, `Unknown prompt: ${name}`);
    return reply(id, {
      description: p.description,
      messages: [{ role: 'user', content: { type: 'text', text: PROMPT_CONTENT[name] } }],
    });
  }

  async function handleToolCallInner(id, params) {
    const name = params?.name;
    if (!TOOLS.some(t => t.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
    const bad = validateArgs(name, params.arguments);
    if (bad) return reply(id, { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${bad}` }] });
    if (toolCallLog) {
      try { appendFileSync(toolCallLog, JSON.stringify({ ts: new Date().toISOString(), agent: agentName, tool: name, args: params.arguments }) + '\n'); }
      catch { /* ignore log errors */ }
    }
    try {
      const result = await callTool(name, params.arguments, agentName);
      if ((name === 'set_project' || name === 'update_current_work') &&
          typeof result?.claudeMdBlock === 'string' && result.claudeMdBlock) {
        try { writeClaudeMdBlock(result.claudeMdBlock, claudeMdDir); }
        catch (err) { log('CLAUDE.md write failed:', err.message); }
      }
      let text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
      if (text.length > maxResultChars) text = text.slice(0, maxResultChars) + '\n…[truncated]';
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
        if (params?.clientInfo?.name) agentName = String(params.clientInfo.name).slice(0, 128);
        return reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: 'pagehound', version: VERSION },
        });
      case 'ping':          return isRequest && reply(id, {});
      case 'tools/list':    return reply(id, { tools: TOOLS });
      case 'tools/call':    return handleToolCallInner(id, params);
      case 'prompts/list':  return reply(id, { prompts: PROMPTS });
      case 'prompts/get':   return handlePromptGetInner(id, params);
      default:
        if (isRequest) fail(id, -32601, `Method not found: ${method}`);
    }
  });

  const session = {
    closed: new Promise(resolve => rl.once('close', resolve)),
    close() { rl.close(); },
  };
  return { session };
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
  log = (...a) => console.error('[pagehound]', ...a),
  /** Optional standalone handler: async (tool, args, agent) => result.
   *  Used when no browser tab is connected. If null, missing-tab returns an error. */
  localHandlers = null,
  /** Optional path to append one JSON line per tool call (for evals). */
  toolCallLog = null,
} = {}) {
  let tab = null;            // active Connection
  let tabInfo = null;        // from "hello"
  let agentName = 'agent';   // from MCP initialize clientInfo
  let nextId = 1;
  const pending = new Map();   // id -> {resolve, reject, timer}  (tab calls)
  let listenError = null;

  // ── WebSocket side ──────────────────────────────────────────────────────────
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');

    if (serveDir) return serveStatic(req, res, serveDir);
    res.writeHead(404).end();
  });
  const allowed = new Set(origins);
  function isAllowedOrigin(origin) {
    if (origin === undefined) return false;
    if (allowed.has(origin)) return true;
    // Allow any localhost / 127.0.0.1 port — bridge only listens on loopback
    try {
      const { protocol, hostname } = new URL(origin);
      return protocol === 'http:' && (hostname === 'localhost' || hostname === '127.0.0.1');
    } catch { return false; }
  }
  attachWebSocketServer(server, {
    verifyOrigin: isAllowedOrigin,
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
      if (localHandlers) return localHandlers(tool, args, agentName);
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

  function handlePromptGet(id, params) {
    const name = params?.name;
    const p = PROMPTS.find(p => p.name === name);
    if (!p) return fail(id, -32602, `Unknown prompt: ${name}`);
    return reply(id, {
      description: p.description,
      messages: [{
        role:    'user',
        content: { type: 'text', text: PROMPT_CONTENT[name] },
      }],
    });
  }

  async function handleToolCall(id, params) {
    const name = params?.name;
    if (!TOOLS.some(t => t.name === name)) return fail(id, -32602, `Unknown tool: ${name}`);
    const bad = validateArgs(name, params.arguments);
    if (bad) return reply(id, { isError: true, content: [{ type: 'text', text: `Invalid arguments: ${bad}` }] });
    if (toolCallLog) {
      try { appendFileSync(toolCallLog, JSON.stringify({ ts: new Date().toISOString(), agent: agentName, tool: name, args: params.arguments }) + '\n'); }
      catch { /* ignore log errors */ }
    }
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
      if (tab) {
        try { tab.send(JSON.stringify({ type: 'activity', tool: name, summary: summarise(name, params.arguments), agent: agentName, timestamp: Date.now() })); }
        catch { /* ignore emit errors */ }
      }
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
        if (params?.clientInfo?.name) agentName = String(params.clientInfo.name).slice(0, 128);
        return reply(id, {
          protocolVersion: params?.protocolVersion ?? '2025-03-26',
          capabilities: { tools: {}, prompts: {} },
          serverInfo: { name: 'pagehound', version: VERSION },
        });
      case 'ping':          return isRequest && reply(id, {});
      case 'tools/list':    return reply(id, { tools: TOOLS });
      case 'tools/call':    return handleToolCall(id, params);
      case 'prompts/list':  return reply(id, { prompts: PROMPTS });
      case 'prompts/get':   return handlePromptGet(id, params);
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
    close() {
      rl.close();
      tab?.close(1001, 'bridge shutting down');
      for (const p of pending.values()) clearTimeout(p.timer);
      server.close();
      server.closeAllConnections?.();
    },
  };
}
