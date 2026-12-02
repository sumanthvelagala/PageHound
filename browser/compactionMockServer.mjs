#!/usr/bin/env node
/**
 * Mock MCP server for compactioneval.ts --codex mode.
 *
 * Usage: node compactionMockServer.mjs <facts_file>
 *
 *   facts_file — path to JSON array of { id, type, text } memory objects
 *
 * Serves search_memory and store_memory over JSON-RPC 2.0 / stdio.
 */

import readline from 'node:readline';
import fs       from 'node:fs';

const [,, factsFile] = process.argv;
if (!factsFile) {
  process.stderr.write('Usage: node compactionMockServer.mjs <facts_file>\n');
  process.exit(1);
}

const MEMORIES = JSON.parse(fs.readFileSync(factsFile, 'utf8'));
let nextId = MEMORIES.length + 1;

// ── keyword search ────────────────────────────────────────────────────────────

function search(query, k = 5) {
  const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
  return MEMORIES
    .map(m => {
      const hay  = (m.text + ' ' + (m.type ?? '')).toLowerCase();
      const hits = words.filter(w => hay.includes(w)).length;
      return { m, score: words.length > 0 ? hits / words.length : 0 };
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(k, 10))
    .map(x => x.m);
}

// ── MCP stdio handler ─────────────────────────────────────────────────────────

const write    = obj => process.stdout.write(JSON.stringify(obj) + '\n');
const reply    = (id, result) => write({ jsonrpc: '2.0', id, result });
const replyErr = (id, code, msg) => write({ jsonrpc: '2.0', id, error: { code, message: msg } });

const TOOLS = [
  {
    name: 'search_memory',
    description:
      'Search project memory for decisions, constraints, preferences, and lessons. ' +
      'The conversation summary may omit specific values — search here to retrieve them.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        k:     { type: 'integer', description: 'Max results (default 5).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'store_memory',
    description: 'Persist a new fact or note to memory.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        type: { type: 'string' },
        tags: { type: 'array', items: { type: 'string' } },
      },
      required: ['text'],
    },
  },
];

function handleToolCall(id, params) {
  const name = params?.name;
  const args = params?.arguments ?? {};

  if (name === 'search_memory') {
    const query   = String(args.query ?? '').trim();
    const k       = Number(args.k ?? 5) | 0;
    const results = search(query, k);
    const text    = results.length > 0
      ? results.map((m, i) => `[${i + 1}] (${m.type}) ${m.text}`).join('\n')
      : 'No matching memories found.';
    return reply(id, { content: [{ type: 'text', text }] });
  }

  if (name === 'store_memory') {
    const text = String(args.text ?? '').trim();
    if (!text) return replyErr(id, -32602, 'text is required');
    const newId = `m${String(nextId++).padStart(2, '0')}`;
    MEMORIES.push({ id: newId, type: args.type ?? 'fact', text });
    return reply(id, { content: [{ type: 'text', text: JSON.stringify({ id: newId, stored: true }) }] });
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
        serverInfo:      { name: 'compaction-mock', version: '1.0.0' },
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
