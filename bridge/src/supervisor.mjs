/**
 * PageHound Supervisor
 *
 * Watches ~/.claude/projects/**\/*.jsonl for new conversation turns.
 * After a 10-second debounce, sends new turns to Claude via MCP sampling,
 * parses the structured response, and applies store_memory / update_memory.
 *
 * Flow:
 *   JSONL change → debounce → read new turns → search existing memories →
 *   sampling/createMessage → parse JSON ops → callTab(store/update)
 */

import fs           from 'node:fs';
import { join }     from 'node:path';
import { homedir }  from 'node:os';

const PROJECTS_DIR  = join(homedir(), '.claude', 'projects');
const DEBOUNCE_MS   = 10_000;   // wait 10s of silence before processing
const MAX_NEW_CHARS = 6_000;    // cap on conversation text sent to Claude
const MAX_TURN_LEN  = 400;      // chars per turn before truncating

// ── classify prompt ───────────────────────────────────────────────────────────
const CLASSIFY_SYSTEM = `\
You are a memory extraction agent running in the background of an AI coding assistant.
You observe recent conversation turns and extract ONLY durable facts worth remembering long-term.

Output ONLY valid JSON — no explanation, no markdown, just the JSON object:
{
  "store": [
    {"text": "<self-contained sentence>", "type": "<type>", "tags": ["<tag>"]}
  ],
  "update": [
    {"id": "<existing-memory-id>", "text": "<updated sentence>", "tags": ["<tag>"]}
  ],
  "skip": "<reason if nothing to extract>"
}

Memory types:
  "fact"                  — a general piece of information
  "preference"            — user/team preference on a single topic (one per topic)
  "architectural_decision"— design or technology choice (never delete)
  "lesson"                — something learned from a failure or surprise (never delete)
  "constraint"            — a hard non-negotiable requirement

EXTRACT: explicit user preferences, project design decisions, lessons from bugs,
         team conventions, tool choices, repeated patterns, things user asks to remember.

SKIP: task descriptions, what was just done, greetings, ephemeral file contents,
      command outputs, questions without answers, things already in existing memories.

Rules:
- Each memory must be a complete self-contained sentence (no pronouns like "it" or "this").
- One preference per topic — use "update" if the topic already exists in existing memories.
- If nothing is worth storing, return {"store":[],"update":[],"skip":"reason"}.`;

// ── helpers ───────────────────────────────────────────────────────────────────
function extractText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter(b => b.type === 'text')
      .map(b => b.text ?? '')
      .join(' ');
  }
  return String(content ?? '');
}

function formatTurns(entries) {
  return entries
    .map(e => {
      const role = e.message?.role ?? e.type;
      const text = extractText(e.message?.content ?? e.content ?? '').trim();
      if (!text) return null;
      const preview = text.length > MAX_TURN_LEN
        ? text.slice(0, MAX_TURN_LEN) + '…'
        : text;
      return `[${role}]: ${preview}`;
    })
    .filter(Boolean)
    .join('\n');
}

// ── file processing ───────────────────────────────────────────────────────────
async function processFile(filePath, filePositions, { callTab, sample, log }) {
  let stat;
  try { stat = fs.statSync(filePath); } catch { return; }

  const prevPos = filePositions.get(filePath) ?? 0;
  if (stat.size <= prevPos) return;

  // Read only new bytes
  const newBytes = Buffer.alloc(stat.size - prevPos);
  const fd = fs.openSync(filePath, 'r');
  fs.readSync(fd, newBytes, 0, newBytes.length, prevPos);
  fs.closeSync(fd);
  filePositions.set(filePath, stat.size);

  // Parse new JSONL lines — keep only user/assistant turns
  const turns = newBytes.toString('utf8')
    .split('\n')
    .filter(Boolean)
    .flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
    .filter(e => e.type === 'user' || e.type === 'assistant');

  if (turns.length === 0) return;

  const turnText = formatTurns(turns).slice(0, MAX_NEW_CHARS);
  if (!turnText.trim()) return;

  const name = filePath.split('/').slice(-2).join('/');
  log(`supervisor: ${turns.length} new turns in ${name}`);

  // Search existing memories for dedup context
  let existingSection = '';
  try {
    const res = await callTab('search_memory', { query: turnText.slice(0, 300), k: 10 });
    const memories = typeof res === 'string'
      ? res
      : Array.isArray(res)
        ? res.map(m => `  [${m.id}] "${m.text}" (${m.type})`).join('\n')
        : JSON.stringify(res);
    if (memories.trim()) existingSection = `\nExisting memories (do NOT duplicate):\n${memories}`;
  } catch { /* search unavailable — proceed without context */ }

  const userContent = `Recent conversation turns:\n${turnText}${existingSection}`;

  // Ask Claude to classify via MCP sampling
  let raw;
  try {
    raw = await sample({
      systemPrompt: CLASSIFY_SYSTEM,
      messages: [{ role: 'user', content: { type: 'text', text: userContent } }],
      maxTokens: 1000,
    });
  } catch (err) {
    log('supervisor: sampling failed —', err.message);
    return;
  }

  // Parse JSON — be lenient (Claude sometimes wraps in markdown)
  let ops;
  try {
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    ops = JSON.parse(jsonMatch?.[0] ?? raw);
  } catch {
    log('supervisor: could not parse response as JSON');
    return;
  }

  // Apply store operations
  for (const item of ops.store ?? []) {
    if (!item?.text?.trim()) continue;
    try {
      await callTab('store_memory', {
        text: item.text,
        type: item.type ?? 'fact',
        tags: Array.isArray(item.tags) ? item.tags : [],
      });
      log(`supervisor: stored — "${item.text.slice(0, 70)}"`);
    } catch (err) {
      log('supervisor: store_memory failed —', err.message);
    }
  }

  // Apply update operations
  for (const item of ops.update ?? []) {
    if (!item?.id || !item?.text?.trim()) continue;
    try {
      await callTab('update_memory', {
        id:   item.id,
        text: item.text,
        ...(Array.isArray(item.tags) ? { tags: item.tags } : {}),
      });
      log(`supervisor: updated ${item.id} — "${item.text.slice(0, 70)}"`);
    } catch (err) {
      log('supervisor: update_memory failed —', err.message);
    }
  }

  if (ops.skip && !ops.store?.length && !ops.update?.length) {
    log(`supervisor: nothing to store — ${ops.skip}`);
  }
}

// ── main export ───────────────────────────────────────────────────────────────
export function startSupervisor({ callTab, sample, log }) {
  const filePositions = new Map();   // filePath → bytesRead
  const debounceTimers = new Map();  // filePath → NodeJS.Timeout

  let watcher;
  try {
    fs.mkdirSync(PROJECTS_DIR, { recursive: true });
    watcher = fs.watch(PROJECTS_DIR, { recursive: true }, (event, filename) => {
      if (!filename?.endsWith('.jsonl')) return;
      const filePath = join(PROJECTS_DIR, filename);

      clearTimeout(debounceTimers.get(filePath));
      const t = setTimeout(async () => {
        debounceTimers.delete(filePath);
        try {
          await processFile(filePath, filePositions, { callTab, sample, log });
        } catch (err) {
          log('supervisor: unhandled error —', err.message);
        }
      }, DEBOUNCE_MS);
      debounceTimers.set(filePath, t);
    });
    log('supervisor: watching', PROJECTS_DIR);
  } catch (err) {
    log('supervisor: cannot watch', PROJECTS_DIR, '—', err.message);
  }

  return {
    close() {
      watcher?.close();
      for (const t of debounceTimers.values()) clearTimeout(t);
      log('supervisor: stopped');
    },
  };
}
