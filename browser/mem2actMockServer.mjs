#!/usr/bin/env node
/**
 * Mock MCP server for mem2acteval.ts codex mode.
 *
 * Usage: node mem2actMockServer.mjs <task_file> <with_memory> <result_file>
 *
 *   task_file   — path to JSON file containing a Mem2ActBench QA item
 *   with_memory — "true" | "false"
 *   result_file — path to write {args, searchCalled} when target tool is called
 *
 * With memory=true:  serves search_memory + store_memory + target tool stub
 * With memory=false: serves target tool stub only
 */

import readline from 'node:readline';
import fs       from 'node:fs';

// ── args ──────────────────────────────────────────────────────────────────

const [,, taskFile, withMemoryArg, resultFile] = process.argv;

if (!taskFile || !resultFile) {
  process.stderr.write('Usage: node mem2actMockServer.mjs <task_file> <with_memory> <result_file>\n');
  process.exit(1);
}

const WITH_MEMORY = withMemoryArg === 'true';
const task        = JSON.parse(fs.readFileSync(taskFile, 'utf8'));

// ── memory store ──────────────────────────────────────────────────────────

const MEMORIES = (task.evolution_chain ?? []).map((e, i) => ({
  id:   `m${String(i + 1).padStart(2, '0')}`,
  text: e.fact,
  tags: [e.attribute ?? ''],
}));

let nextId      = MEMORIES.length + 1;
let searchCalled = false;

function searchMemories(query, k = 5) {
  const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
  return MEMORIES
    .map(m => {
      const hay  = (m.text + ' ' + m.tags.join(' ')).toLowerCase();
      const hits = words.filter(w => hay.includes(w)).length;
      return { m, score: words.length > 0 ? hits / words.length : 0 };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(k, 10))
    .map(x => x.m);
}

// ── schema normalisation ──────────────────────────────────────────────────

function normalizeSchema(node) {
  if (Array.isArray(node)) return node.map(normalizeSchema);
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (k === 'type' && typeof v === 'string') {
        out[k] = v === 'dict' ? 'object' : v === 'int' ? 'integer' : v === 'float' ? 'number' : v;
      } else {
        out[k] = normalizeSchema(v);
      }
    }
    return out;
  }
  return node;
}

function sanitizeName(name) {
  return name.replace(/[^a-zA-Z0-9_]/g, '_').replace(/__+/g, '_');
}

// ── tool definitions ──────────────────────────────────────────────────────

const TARGET_SCHEMA = task.target_tool_schema ?? {};
const TARGET_NAME   = sanitizeName(TARGET_SCHEMA.name ?? 'unknown_tool');

const normalizedParams = normalizeSchema(TARGET_SCHEMA.parameters ?? { type: 'object', properties: {} });

const targetTool = {
  name:        TARGET_NAME,
  description: TARGET_SCHEMA.description ?? 'Task tool.',
  inputSchema: normalizedParams,
};

const memoryTools = [
  {
    name: 'search_memory',
    description:
      "Search the user's memory store for past preferences, history, and context. " +
      'ALWAYS call this before task tools — the user\'s request may omit details stored in memory.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for.' },
        k:     { type: 'integer', description: 'Max results (default 5).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'store_memory',
    description: 'Store a new fact or preference to memory.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['text'],
    },
  },
];

const TOOLS = WITH_MEMORY ? [...memoryTools, targetTool] : [targetTool];

// ── MCP stdio handler ─────────────────────────────────────────────────────

const write     = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const reply     = (id, result) => write({ jsonrpc: '2.0', id, result });
const replyErr  = (id, code, msg) => write({ jsonrpc: '2.0', id, error: { code, message: msg } });

function handleToolCall(id, params) {
  const name = params?.name;
  const args = params?.arguments ?? {};

  if (name === 'search_memory') {
    searchCalled = true;
    const query   = String(args.query ?? '').trim();
    const k       = Number(args.k ?? 5) | 0;
    const results = searchMemories(query, k);
    const text    = results.length > 0
      ? results.map((m, i) => `[${i + 1}] ${m.text}`).join('\n')
      : 'No matching memories found.';
    return reply(id, { content: [{ type: 'text', text }] });
  }

  if (name === 'store_memory') {
    const text = String(args.text ?? '').trim();
    if (!text) return replyErr(id, -32602, 'text is required');
    const newId = `m${String(nextId++).padStart(2, '0')}`;
    MEMORIES.push({ id: newId, text, tags: args.tags ?? [] });
    return reply(id, { content: [{ type: 'text', text: JSON.stringify({ id: newId, stored: true }) }] });
  }

  if (name === TARGET_NAME) {
    // Record the call and respond with success
    fs.writeFileSync(resultFile, JSON.stringify({ args, searchCalled }));
    return reply(id, { content: [{ type: 'text', text: JSON.stringify({ status: 'success' }) }] });
  }

  return replyErr(id, -32601, `Unknown tool: ${name}`);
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
        capabilities:    { tools: {} },
        serverInfo:      { name: 'mem2act-mock', version: '1.0.0' },
      });
    case 'ping':
      return isRequest && reply(id, {});
    case 'tools/list':
      return reply(id, { tools: TOOLS });
    case 'tools/call':
      return handleToolCall(id, params);
    default:
      if (isRequest) replyErr(id, -32601, `Method not found: ${method}`);
  }
});
