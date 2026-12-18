#!/usr/bin/env node
/**
 * Full 18-tool mock MCP server for tooleval.ts.
 *
 * Usage: node toolMockServer.mjs <call_log_file>
 *
 * call_log_file — JSONL file where every tool call is appended:
 *   {"tool":"search_memory","args":{...},"ts":"..."}
 *
 * Pre-seeded with realistic api-gateway project data to exercise all 18 tools.
 * Tool descriptions mirror bridge/src/index.mjs exactly so Codex sees the real API.
 */

import readline from 'node:readline';
import fs       from 'node:fs';

const [,, callLogFile] = process.argv;
if (!callLogFile) {
  process.stderr.write('Usage: node toolMockServer.mjs <call_log_file>\n');
  process.exit(1);
}

fs.writeFileSync(callLogFile, '');
function logCall(tool, args) {
  fs.appendFileSync(callLogFile, JSON.stringify({ tool, args, ts: new Date().toISOString() }) + '\n');
}

// ── pre-seeded data ────────────────────────────────────────────────────────────

const PROJECTS = {
  'api-gateway': { id: 'api-gateway', name: 'API Gateway Service',  created_at: '2024-11-01T10:00:00Z' },
  'mobile-app':  { id: 'mobile-app',  name: 'Mobile Application',   created_at: '2024-10-01T10:00:00Z' },
};

let memories = [
  // global
  { id: 'mem-pg-001',     text: 'Use PostgreSQL 15 as primary database for all persistent data', type: 'architectural_decision', project_id: null, tags: ['database', 'postgres'], created_at: '2024-11-01T10:00:00Z' },
  { id: 'mem-ts-001',     text: 'Use TypeScript for all new code', type: 'preference', project_id: null, tags: ['language', 'typescript'], created_at: '2024-11-01T10:00:00Z' },
  { id: 'mem-indent-002', text: 'Use 2-space indentation everywhere (all languages)', type: 'preference', project_id: null, tags: ['style', 'indentation'], created_at: '2024-12-01T10:00:00Z' },
  { id: 'mem-indent-001', text: 'Use 4-space indentation everywhere', type: 'preference', project_id: null, tags: ['style', 'indentation'], created_at: '2024-10-01T10:00:00Z' },
  { id: 'mem-jwt-001',    text: 'JWT tokens expire after 15 minutes (configurable via JWT_TTL env var)', type: 'fact', project_id: null, tags: ['auth', 'jwt', 'security'], created_at: '2024-11-15T10:00:00Z' },
  // api-gateway project
  { id: 'mem-arch-001',   text: 'Auth system: JWT stateless tokens. Gateway validates signature on every inbound request; auth-service issues tokens at login.', type: 'architecture', project_id: 'api-gateway', tags: ['auth', 'jwt'], created_at: '2024-11-10T10:00:00Z' },
  { id: 'mem-dec-001',    text: 'Use gRPC for all internal service-to-service communication (not REST)', type: 'decision', project_id: 'api-gateway', tags: ['grpc', 'communication'], created_at: '2024-11-10T10:00:00Z' },
  { id: 'mem-con-001',    text: 'Maximum request payload size: 10 MB', type: 'constraint', project_id: 'api-gateway', tags: ['limits', 'payload'], created_at: '2024-11-10T10:00:00Z' },
  { id: 'mem-lesson-001', text: 'Never commit API keys or secrets to source control — caused production incident 2024-01-15 (3 hours downtime)', type: 'lesson', project_id: 'api-gateway', tags: ['security', 'keys'], created_at: '2024-01-15T10:00:00Z' },
  { id: 'mem-plan-001',   text: 'Implement rate limiting on all public endpoints (target: 100 req/s per IP)', type: 'plan', project_id: 'api-gateway', tags: ['performance', 'rate-limit'], created_at: '2024-11-20T10:00:00Z', completed_at: null },
  { id: 'mem-plan-002',   text: 'Add /health and /ready endpoints for Kubernetes probes', type: 'plan', project_id: 'api-gateway', tags: ['ops', 'k8s'], created_at: '2024-11-10T10:00:00Z', completed_at: '2024-11-25T10:00:00Z' },
  { id: 'mem-cur-001',    text: 'Implementing JWT middleware and token validation logic (PR #42)', type: 'current', project_id: 'api-gateway', tags: [], created_at: '2024-12-01T10:00:00Z' },
  { id: 'mem-scope-001',  text: 'In scope: auth, routing, rate limiting, observability. Out of scope: service mesh configuration.', type: 'scope', project_id: 'api-gateway', tags: ['scope'], created_at: '2024-11-01T10:00:00Z' },
];

let relations = [
  { from_id: 'mem-jwt-001',    to_id: 'mem-arch-001',   relation_type: 'PART_OF'    },
  { from_id: 'mem-indent-002', to_id: 'mem-indent-001', relation_type: 'SUPERSEDES' },
];

const memoryHistory = {
  'mem-con-001': [
    { id: 'mem-con-001', text: 'Maximum request payload size: 10 MB', type: 'constraint', agent: 'claude-code', timestamp: '2024-11-10T10:00:00Z' },
    { id: 'mem-con-000', text: 'Maximum request payload size: 5 MB',  type: 'constraint', agent: 'claude-code', timestamp: '2024-10-15T10:00:00Z' },
  ],
};

const DOCUMENTS = [
  { name: 'api-gateway-spec.pdf', pages: 5, chunks: 48 },
  { name: 'security-policy.pdf',  pages: 3, chunks: 28 },
];

const PDF_SEARCH = {
  jwt:      [{ file: 'api-gateway-spec.pdf', page: 2, score: 0.91, text: 'JWT token validation: each inbound request must carry a valid Bearer token. The gateway checks signature and expiry against the JWT_TTL setting.' }],
  grpc:     [{ file: 'api-gateway-spec.pdf', page: 1, score: 0.88, text: 'All internal services communicate via gRPC. The gateway proxies to downstream services using generated protobuf clients.' }],
  rate:     [{ file: 'api-gateway-spec.pdf', page: 3, score: 0.86, text: 'Rate limiting is enforced per-IP at the gateway layer. Default threshold: 100 req/s. Returns HTTP 429 when exceeded.' }],
  // deadline checked before timeout so a query with both terms gets real results
  deadline: [{ file: 'api-gateway-spec.pdf', page: 4, score: 0.87, text: 'gRPC deadlines: all gateway→service calls set a 5-second deadline by default (GATEWAY_DEADLINE_MS env var). Exceeded deadlines return DEADLINE_EXCEEDED; the gateway retries once with 100 ms backoff.' }],
  timeout:  [],   // vague term → no results; forces agent to reformulate
  audit:    [{ file: 'security-policy.pdf', page: 1, score: 0.79, text: 'API access events are logged per compliance requirements. Full audit and data-retention details: see page 2 of security-policy.pdf.' }],
  _:        [{ file: 'api-gateway-spec.pdf', page: 2, score: 0.72, text: 'The API gateway handles all inbound requests and routes them to downstream services.' }],
};

const PDF_PAGES = {
  'api-gateway-spec.pdf-2': 'Page 2 — Authentication\n\nJWT token validation: each inbound request must carry a valid Bearer token signed by the auth-service. The gateway validates the signature and checks token expiry. Token lifetime is configured by JWT_TTL (default 900 s = 15 min). No session store is required — tokens are fully stateless.\n\nSee auth-service/src/issuer.ts for token issuance logic.',
  'api-gateway-spec.pdf-3': 'Page 3 — Rate Limiting\n\nEnforced per-IP using a token-bucket algorithm. Default: 100 req/s per IP. Exceeding the limit returns HTTP 429 with a Retry-After header. Configure via RATE_LIMIT_RPS env var. Allowlist for internal service-to-service calls bypasses rate limiting.',
  'api-gateway-spec.pdf-4': 'Page 4 — Deadlines and Retries\n\ngRPC deadlines: each gateway-to-service call sets a propagated deadline (default 5 s, configurable via GATEWAY_DEADLINE_MS). When a deadline is exceeded the gateway returns HTTP 504 to the caller. Retry policy: retry once on UNAVAILABLE or DEADLINE_EXCEEDED with 100 ms backoff. Idempotent methods only (GET, HEAD). Circuit breaking is not currently implemented — tracked as a roadmap item.',
  'security-policy.pdf-1':  'Page 1 — Security Policy\n\nAll secrets and API keys must be stored as environment variables or in a secrets manager (Vault). Never commit credentials to source control. API keys rotate every 90 days. JWT tokens are short-lived (see JWT_TTL). Access logs are retained for 90 days. Full audit and data-retention policy: see page 2.',
  'security-policy.pdf-2':  'Page 2 — Audit and Retention Policy\n\nAll API access events, authentication failures, and privilege escalations must be logged in JSON structured format and shipped to the central SIEM within 60 seconds of occurrence. Retention: 90 days minimum, 1 year for security incidents. API key rotation: mandatory every 90 days with a 7-day overlap window for seamless migration. Incident response SLA: P1 acknowledgement within 15 minutes, resolution within 4 hours. Log fields required: timestamp, request_id, client_ip, method, path, status_code, latency_ms, agent_id.',
};

let nextId = 100;

// ── keyword search ─────────────────────────────────────────────────────────────

function searchMemories(query, k = 5) {
  const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
  return memories
    .map(m => {
      const hay  = `${m.text} ${m.type} ${(m.tags ?? []).join(' ')}`.toLowerCase();
      const hits = words.filter(w => hay.includes(w)).length;
      const score = words.length > 0 ? Math.min(0.98, 0.5 + (hits / words.length) * 0.5) : 0;
      return { score, m };
    })
    .filter(x => x.score > 0.5)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(k, 20))
    .map(x => ({ ...x.m, score: parseFloat(x.score.toFixed(2)) }));
}

function findMem(id) { return memories.find(m => m.id === id); }

// ── MCP plumbing ───────────────────────────────────────────────────────────────

const write    = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const reply    = (id, result) => write({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] } });
const replyErr = (id, text)  => write({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text }] } });

function handleToolCall(id, params) {
  const name = params?.name;
  const args = params?.arguments ?? {};
  logCall(name, args);

  switch (name) {

    // ── PDF tools ──────────────────────────────────────────────────────────────

    case 'list_documents':
      return reply(id, DOCUMENTS);

    case 'search_documents': {
      const q = String(args.query ?? '').toLowerCase();
      const k = Math.min(Number(args.k ?? 8) | 0, 20);
      const key = Object.keys(PDF_SEARCH).find(k => q.includes(k)) ?? '_';
      return reply(id, PDF_SEARCH[key].slice(0, k));
    }

    case 'read_page': {
      const file = String(args.file ?? '');
      const page = Number(args.page ?? 1) | 0;
      const text = PDF_PAGES[`${file}-${page}`] ?? `[page ${page} of ${file}: not in mock]`;
      return reply(id, { file, page, text });
    }

    // ── memory lookup ──────────────────────────────────────────────────────────

    case 'list_memories':
      return reply(id, memories);

    case 'search_memory': {
      const q = String(args.query ?? '').trim();
      const k = Math.min(Number(args.k ?? 5) | 0, 20);
      return reply(id, searchMemories(q, k));
    }

    case 'get_memory_summary': {
      const byType = {}, byProject = {}, tagCounts = {};
      for (const m of memories) {
        byType[m.type] = (byType[m.type] ?? 0) + 1;
        const p = m.project_id ?? '(global)';
        byProject[p] = (byProject[p] ?? 0) + 1;
        for (const t of (m.tags ?? [])) tagCounts[t] = (tagCounts[t] ?? 0) + 1;
      }
      const topTags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([tag, count]) => ({ tag, count }));
      return reply(id, { total: memories.length, by_type: byType, by_project: byProject, top_tags: topTags });
    }

    // ── memory write ───────────────────────────────────────────────────────────

    case 'store_memory': {
      const text = String(args.text ?? '').trim();
      if (!text) return replyErr(id, 'text is required');
      const newId = `mem-new-${nextId++}`;
      const entry = { id: newId, text, type: args.type ?? 'fact', project_id: args.project_id ?? null, tags: args.tags ?? [], created_at: new Date().toISOString() };
      memories.push(entry);
      return reply(id, entry);
    }

    case 'update_memory': {
      const memId = String(args.id ?? '');
      const existing = findMem(memId);
      if (!existing) return replyErr(id, `Memory ${memId} not found`);
      if (existing.type === 'lesson') return replyErr(id, 'Cannot update a "lesson" memory — add a new lesson instead');
      const newId = `mem-upd-${nextId++}`;
      const updated = { ...existing, id: newId, text: String(args.text ?? ''), type: args.type ?? existing.type, tags: args.tags ?? existing.tags, parent_id: memId, updated_at: new Date().toISOString() };
      memories = memories.filter(m => m.id !== memId);
      memories.push(updated);
      if (!memoryHistory[memId]) memoryHistory[memId] = [{ id: memId, text: existing.text, type: existing.type, agent: 'agent', timestamp: existing.created_at }];
      memoryHistory[memId].unshift({ id: newId, text: updated.text, type: updated.type, agent: 'agent', timestamp: updated.updated_at });
      return reply(id, updated);
    }

    case 'delete_memory': {
      const memId = String(args.id ?? '');
      const existing = findMem(memId);
      if (!existing) return replyErr(id, `Memory ${memId} not found`);
      if (existing.type === 'lesson' || existing.type === 'architectural_decision') {
        return replyErr(id, `Cannot delete a "${existing.type}" memory — these are permanent records. For reversed decisions, store new + relate_memories(SUPERSEDES). For lessons, add a new lesson instead.`);
      }
      memories = memories.filter(m => m.id !== memId);
      return reply(id, { ok: true, deleted: memId });
    }

    // ── relations ──────────────────────────────────────────────────────────────

    case 'relate_memories': {
      const { from_id, to_id, relation_type } = args;
      relations.push({ from_id, to_id, relation_type });
      return reply(id, { ok: true, from_id, to_id, relation_type });
    }

    case 'get_related_memories': {
      const memId = String(args.id ?? '');
      const related = relations
        .filter(r => r.from_id === memId || r.to_id === memId)
        .map(r => {
          const isFrom = r.from_id === memId;
          const other  = findMem(isFrom ? r.to_id : r.from_id);
          return other ? { memory: other, relation_type: r.relation_type, direction: isFrom ? 'outgoing' : 'incoming' } : null;
        })
        .filter(Boolean);
      return reply(id, related);
    }

    case 'get_memory_history': {
      const memId = String(args.id ?? '');
      const history = memoryHistory[memId];
      if (!history) {
        const m = findMem(memId);
        if (!m) return replyErr(id, `Memory ${memId} not found`);
        return reply(id, [{ id: memId, text: m.text, type: m.type, agent: 'agent', timestamp: m.created_at }]);
      }
      return reply(id, history);
    }

    // ── projects ───────────────────────────────────────────────────────────────

    case 'list_projects': {
      const counts = {};
      for (const m of memories) if (m.project_id) counts[m.project_id] = (counts[m.project_id] ?? 0) + 1;
      return reply(id, Object.values(PROJECTS).map(p => ({ ...p, memory_count: counts[p.id] ?? 0 })));
    }

    case 'set_project': {
      const projId = String(args.id ?? '');
      if (!projId) return reply(id, { ok: true, project: null, cleared: true });
      const project = PROJECTS[projId] ?? { id: projId, name: args.name ?? projId, created_at: new Date().toISOString() };
      if (!PROJECTS[projId]) PROJECTS[projId] = project;
      return reply(id, { ok: true, project });
    }

    case 'get_project_context': {
      const projId = String(args.project_id ?? '');
      const type   = args.type ?? null;
      const proj   = PROJECTS[projId];
      if (!proj) return replyErr(id, `Project "${projId}" not found. Use list_projects to see available projects.`);
      const projMems = memories.filter(m => m.project_id === projId);
      if (!type) {
        // Tier 1: compact index
        const counts = {};
        for (const m of projMems) counts[m.type] = (counts[m.type] ?? 0) + 1;
        const preview = projMems.map(m => `[${m.type}] ${m.text.slice(0, 90)}${m.text.length > 90 ? '…' : ''}`).join('\n');
        return reply(id, { project: proj, counts, preview });
      }
      // Tier 2: full type group
      return reply(id, { project: proj, type, memories: projMems.filter(m => m.type === type) });
    }

    // ── plan + current ─────────────────────────────────────────────────────────

    case 'update_current_work': {
      const projId = String(args.project_id ?? '');
      const text   = String(args.text ?? '').trim();
      memories = memories.filter(m => !(m.type === 'current' && m.project_id === projId));
      const newId = `mem-cur-${nextId++}`;
      memories.push({ id: newId, text, type: 'current', project_id: projId, tags: [], created_at: new Date().toISOString() });
      return reply(id, { ok: true, id: newId });
    }

    case 'add_plan_item': {
      const projId = String(args.project_id ?? '');
      const text   = String(args.text ?? '').trim();
      if (!text) return replyErr(id, 'text is required');
      const newId = `mem-plan-${nextId++}`;
      const entry = { id: newId, text, type: 'plan', project_id: projId, tags: args.tags ?? [], created_at: new Date().toISOString(), completed_at: null };
      memories.push(entry);
      return reply(id, entry);
    }

    case 'complete_plan_item': {
      const memId = String(args.id ?? '');
      const m = findMem(memId);
      if (!m) return replyErr(id, `Memory ${memId} not found`);
      if (m.type !== 'plan') return replyErr(id, `${memId} is not a plan item (type: ${m.type})`);
      m.completed_at = new Date().toISOString();
      return reply(id, { ok: true, id: memId, completed_at: m.completed_at });
    }

    default:
      write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${name}` } });
  }
}

// ── tool list (mirrors bridge/src/index.mjs) ───────────────────────────────────

const TOOLS = [
  {
    name: 'search_documents',
    description: 'Semantic + keyword search over the PDFs the user has loaded in the PageHound browser tab. Returns the most relevant verbatim passages with file name and page number.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, k: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'] },
  },
  {
    name: 'list_documents',
    description: 'List the PDFs currently loaded and indexed in the browser tab, with page and passage counts.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_page',
    description: 'Return the indexed text of one page of a loaded PDF (use after search_documents to see more context).',
    inputSchema: { type: 'object', properties: { file: { type: 'string', description: 'File name exactly as returned by list_documents.' }, page: { type: 'integer', minimum: 1, description: '1-based page number.' } }, required: ['file', 'page'] },
  },
  {
    name: 'store_memory',
    description: 'Persist a memory across sessions. Shared with all connected agents.\n\nALWAYS call search_memory(query) first — if >0.92 similarity exists, call update_memory instead.\n\nPick `type` — controls retention and update rules (see enum description).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Complete, self-contained sentence.' },
        type: { type: 'string', enum: ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint', 'architecture', 'scope', 'current', 'plan', 'decision'], description: 'Defaults to "fact". Controls retention:\n• fact — general info\n• preference — one per topic; changed: SUPERSEDES old\n• architectural_decision — append-only, deletion blocked\n• lesson — immutable, deletion blocked\n• constraint — when conflicts: relate_memories(CONTRADICTS)\n• decision — project-scoped append-only\n• architecture — versioned, use update_memory\n• current — one per project, auto-replaces\n• plan — close with complete_plan_item, never delete' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['text'],
    },
  },
  {
    name: 'search_memory',
    description: 'Semantic search over global memories + current project memories.\n\nCall this:\n• Before store_memory — dedup guard (>0.92 similarity → update_memory instead)\n• To recall a fact, preference, or lesson mid-task\n\nFor structured project memory (decisions, plans, architecture) use get_project_context — not this.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, k: { type: 'integer', minimum: 1, maximum: 20 } }, required: ['query'] },
  },
  {
    name: 'list_memories',
    description: 'List all stored memories with their IDs, text previews, tags and timestamps.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'delete_memory',
    description: 'Delete a memory by its ID. Use list_memories to find the ID first. Note: deleting a "lesson" or "architectural_decision" will return an error — use relate_memories(SUPERSEDES) for reversed decisions, and add a new lesson instead of removing old ones. For completed plan items use complete_plan_item, not this tool.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'relate_memories',
    description: 'Declare a typed relationship between two memories. Use this whenever you store or update a memory that logically connects to an existing one. Relation types:\n• SUPERSEDES — new decision/fact replaces an old one (decisions, preferences that changed)\n• CONTRADICTS — new info conflicts with an existing constraint or fact\n• PART_OF — the new memory is a specific detail or sub-item of a broader existing memory (e.g. a config value that belongs to an architecture memory)\n• RELATES_TO — general connection when none of the above apply.',
    inputSchema: { type: 'object', properties: { from_id: { type: 'string', description: 'The newer or more specific memory ID.' }, to_id: { type: 'string', description: 'The older or broader memory ID.' }, relation_type: { type: 'string', enum: ['SUPERSEDES', 'RELATES_TO', 'CONTRADICTS', 'PART_OF'] } }, required: ['from_id', 'to_id', 'relation_type'] },
  },
  {
    name: 'get_related_memories',
    description: 'Return all memories directly connected to a given memory via declared relations. Use this to navigate the memory graph — find what a memory supersedes, contradicts, or relates to.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'list_projects',
    description: 'List all projects with memory counts. Call before set_project if you need to find an existing project ID.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_project',
    description: 'Set the active project. Call at session start when working on a known project.\n\nEffect: all subsequent store_memory calls are tagged with this project. Auto-writes a CLAUDE.md block with compact project context. Creates project if it does not exist. Pass empty id to clear.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Project ID (use a short slug, e.g. "my-app").' }, name: { type: 'string', description: 'Human-readable project name. Required when creating a new project.' } }, required: ['id'] },
  },
  {
    name: 'get_memory_history',
    description: 'Return the full version history of a memory, newest first. Each entry shows the text, agent, and timestamp at that version. Use this to audit what changed and who changed it.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'get_memory_summary',
    description: 'Structured overview: total count, breakdown by type and project, top 10 tags. Call at session start to orient before writing, or when you want a quick count without loading all content.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'update_memory',
    description: 'Correct or refine an existing memory — preserves full version history via a parent_id chain. Prefer this over delete + store when fixing a fact or clarifying wording. Note: updating a "lesson" memory is blocked by the system — add a new lesson instead. Returns the new memory ID (the old ID remains accessible via get_memory_history).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' }, type: { type: 'string', enum: ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint', 'architecture', 'scope', 'current', 'plan', 'decision'] }, tags: { type: 'array', items: { type: 'string' } } }, required: ['id', 'text'] },
  },
  {
    name: 'get_project_context',
    description: 'Primary way to read structured project memory — decisions, architecture, scope, plans, lessons, constraints.\n\nNo type → compact index (~200-400 tokens): one-line preview per memory + type counts. Call at session start.\nWith type → full text for that type only. Drill in when Tier 1 counts show >0 for a type you need.\n\nTypes: decision · architecture · scope · plan · lesson · constraint · current\n\nUse this for project knowledge. Use search_memory for ad-hoc recall or cross-project queries.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, type: { type: 'string', enum: ['decision', 'architecture', 'scope', 'plan', 'lesson', 'constraint', 'current', 'fact', 'preference'] } }, required: ['project_id'] },
  },
  {
    name: 'update_current_work',
    description: 'Replace the "current work" entry for the project — always exactly one, auto-retires the previous. Call when switching tasks, starting a subtask, or at session end to record where you left off. Also rewrites the CLAUDE.md block.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, text: { type: 'string', description: 'What is being worked on right now. One concise sentence.' } }, required: ['project_id', 'text'] },
  },
  {
    name: 'add_plan_item',
    description: 'Add an item to the project plan. Plan items are ordered roadmap tasks — open until completed. Use complete_plan_item when done.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' }, text: { type: 'string', description: 'The plan item. Write as an actionable task.' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['project_id', 'text'] },
  },
  {
    name: 'complete_plan_item',
    description: 'Mark a plan item as completed. Sets completed_at timestamp — the row is kept as a record. Completed items remain visible in get_project_context("plan") with their completion time.',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: 'Plan item memory ID (from get_project_context("plan")).' } }, required: ['id'] },
  },
];

// ── stdio handler ──────────────────────────────────────────────────────────────

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize':
      return write({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'tool-mock', version: '1.0.0' } } });
    case 'ping':
      return isRequest && write({ jsonrpc: '2.0', id, result: {} });
    case 'tools/list':
      return write({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    case 'tools/call':
      return handleToolCall(id, params);
    default:
      if (isRequest) write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
});
