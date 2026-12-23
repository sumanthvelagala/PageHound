#!/usr/bin/env node
/**
 * Mock PageHound MCP server for the A/B eval.
 *
 * Pre-seeded with real architecture memories from interface.ai.
 * Speaks JSON-RPC 2.0 over stdio (line-delimited) — same protocol as the real bridge.
 * No browser tab needed.
 *
 * Usage (via codex -c override):
 *   codex exec -c 'mcp_servers.pagehound.command="node"' \
 *              -c 'mcp_servers.pagehound.args=["/path/to/mockMcpServer.mjs"]' \
 *              "your task"
 */

import readline from 'node:readline';

// ── pre-seeded memories from interface.ai real architecture ────────────────

const MEMORIES = [
  {
    id: 'm01', type: 'architecture', tags: ['locator', 'replay', 'a11y'],
    text: 'Locator resolution priority: a11y role+name (primary) → text content match (fallback) → CSS selector (last resort). Never use CSS selectors as the primary strategy — legacy DOMs make them brittle and unstable across deployments.',
  },
  {
    id: 'm02', type: 'decision', tags: ['replay', 'llm', 'architecture'],
    text: 'The system uses a discover-once / replay-deterministically pattern. Discovery runs the full LLM observe-decide-act loop once. Replay executes the saved artifact with zero LLM calls — purely deterministic code execution.',
  },
  {
    id: 'm03', type: 'architecture', tags: ['plan', 'intent', 'discover'],
    text: 'The PLAN phase (planner.py) outputs semantic intent_steps only — no URLs, no CSS selectors, no form field names, no expected page headers. Pure intent (e.g. "find a way to search for a member"). The execute loop discovers all specifics at runtime from what is on screen.',
  },
  {
    id: 'm04', type: 'constraint', tags: ['security', 'credentials', 'auth'],
    text: 'Credentials (username, password, tokens, secrets) must come from environment variables only. They must never appear in the goal text, params dict, artifact files, or logs. The agent discovers field names from the screen — it never needs to know them in advance.',
  },
  {
    id: 'm05', type: 'architecture', tags: ['preflight', 'loop', 'safety'],
    text: 'Pre-flight checks (step budget remaining, DOM fingerprint unchanged, repeated action detected, URL still in allowlist) are all code-only — no LLM call. Any failing check immediately triggers escalation to the caller, not a silent retry.',
  },
  {
    id: 'm06', type: 'lesson', tags: ['stuck', 'loop', 'dom', 'fingerprint'],
    text: 'DOM fingerprint hash (hash of the full a11y tree text content) is the stuck-detection mechanism. Two consecutive identical fingerprints mean the agent is looping on a dead-end page — escalate immediately without consuming more step budget.',
  },
  {
    id: 'm07', type: 'decision', tags: ['result', 'replay', 'classification'],
    text: 'Replay results use three status categories: "business_outcome" (expected non-success, e.g. member_not_found — the app worked correctly but the entity does not exist), "recoverable" (transient failure, can retry with same artifact), "hard_failure" (stop, do not retry, needs human review). Two booleans (success/failure) are not sufficient.',
  },
  {
    id: 'm08', type: 'constraint', tags: ['confidence', 'llm', 'escalation'],
    text: 'Two consecutive low-confidence DECIDE responses trigger escalation before acting. Do not retry the same action — a second low-confidence response means the agent is guessing and acting would likely cause harm or waste steps.',
  },
  {
    id: 'm09', type: 'architecture', tags: ['observe', 'screenshot', 'a11y', 'llm'],
    text: 'Each DECIDE call receives both a screenshot (PNG) and the full a11y tree as inputs — both are required. The LLM uses the screenshot to understand layout and visual context, and the a11y tree to find actionable elements precisely. Sending only one degrades accuracy significantly.',
  },
  {
    id: 'm10', type: 'decision', tags: ['safety', 'allowlist', 'policy'],
    text: 'Safety policy is enforced at two layers: (1) before the browser opens — allowlist check; if the base_url is not permitted, no browser session starts at all. (2) mid-execution — before each ACT, verify the current URL is still in the allowlist and the action type is permitted. Hard stop (not escalation) on allowlist violation.',
  },
  {
    id: 'm11', type: 'architecture', tags: ['escalation', '2fa', 'mfa', 'unknown'],
    text: 'Escalation handles: 2FA/MFA detected on screen, unrecognised login form layout, repeated DOM fingerprint (stuck), two consecutive low-confidence decisions, URL outside allowlist mid-execution, risky action type. Escalated steps are paused and returned to the caller — never retried silently inside the loop.',
  },
  {
    id: 'm12', type: 'lesson', tags: ['hardcode', 'url', 'selector', 'brittle'],
    text: 'Never hardcode expected page titles, URL paths, or form field names anywhere in the agent loop. Legacy enterprise apps change these without notice. The agent must discover them from what is on screen at the time of execution — that is the entire point of the discover phase.',
  },
];

// ── tool definitions ───────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'search_memory',
    description:
      'Semantic search over stored project memories. ' +
      'Call this at the start of any task to retrieve relevant decisions, lessons, and architecture notes. ' +
      'Returns the most relevant memories for your query.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
        k:     { type: 'integer', description: 'Number of results (default 5).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_memories',
    description: 'List all stored project memories with their IDs, types, and text.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_project_context',
    description:
      'Get all project memories of a specific type. ' +
      'Types: decision, architecture, lesson, constraint. ' +
      'Call with no type for a compact overview.',
    inputSchema: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['decision', 'architecture', 'lesson', 'constraint'],
          description: 'Omit for overview.',
        },
      },
    },
  },
  {
    name: 'store_memory',
    description: 'Store a new memory. Returns the new memory ID.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        type: { type: 'string', enum: ['fact', 'decision', 'architecture', 'lesson', 'constraint'] },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['text'],
    },
  },
];

// ── keyword search ─────────────────────────────────────────────────────────

function searchMemories(query, k = 5) {
  const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
  const scored = MEMORIES.map(m => {
    const hay = (m.text + ' ' + m.tags.join(' ')).toLowerCase();
    const hits = words.filter(w => hay.includes(w)).length;
    return { ...m, score: words.length > 0 ? hits / words.length : 0 };
  });
  return scored
    .filter(m => m.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

// ── MCP stdio handler ──────────────────────────────────────────────────────

const write = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const reply = (id, result) => write({ jsonrpc: '2.0', id, result });
const replyError = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });

function handleToolCall(id, params) {
  const name = params?.name;
  const args = params?.arguments ?? {};

  if (name === 'search_memory') {
    const query = String(args.query ?? '').trim();
    if (!query) return replyError(id, -32602, 'query is required');
    const k = Math.min(10, Math.max(1, Number(args.k ?? 5) | 0));
    const results = searchMemories(query, k);
    const text = results.length > 0
      ? results.map((m, i) =>
          `[${i + 1}] (${m.type}) ${m.text}\ntags: ${m.tags.join(', ')}`
        ).join('\n\n')
      : 'No matching memories found.';
    return reply(id, { content: [{ type: 'text', text }] });
  }

  if (name === 'list_memories') {
    const text = MEMORIES.map((m, i) =>
      `[${i + 1}] id=${m.id} type=${m.type}\n${m.text}`
    ).join('\n\n');
    return reply(id, { content: [{ type: 'text', text }] });
  }

  if (name === 'get_project_context') {
    const type = args.type;
    const filtered = type ? MEMORIES.filter(m => m.type === type) : MEMORIES;
    if (filtered.length === 0) {
      return reply(id, { content: [{ type: 'text', text: `No memories of type "${type}".` }] });
    }
    const text = filtered.map((m, i) =>
      `[${i + 1}] (${m.type}) ${m.text}`
    ).join('\n\n');
    return reply(id, { content: [{ type: 'text', text }] });
  }

  if (name === 'store_memory') {
    const text = String(args.text ?? '').trim();
    if (!text) return replyError(id, -32602, 'text is required');
    const newId = `m${String(MEMORIES.length + 1).padStart(2, '0')}`;
    MEMORIES.push({ id: newId, type: args.type ?? 'fact', tags: args.tags ?? [], text });
    return reply(id, { content: [{ type: 'text', text: JSON.stringify({ id: newId, stored: true }) }] });
  }

  return replyError(id, -32601, `Unknown tool: ${name}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;

  switch (method) {
    case 'initialize':
      return reply(id, {
        protocolVersion: params?.protocolVersion ?? '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'pagehound-mock', version: '1.0.0' },
      });
    case 'ping':
      return isRequest && reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call':
      return handleToolCall(id, params);
    default:
      if (isRequest) replyError(id, -32601, `Method not found: ${method}`);
  }
});
