# PageHound

**AI agents forget everything between sessions. PageHound fixes that.**

A local knowledge base for coding agents — persistent memory, searchable PDFs, typed project context. Works with Claude Code, Codex, and any MCP client. Everything stays on your machine.

**Live browser app:** https://pagehound.dev · **MCP bridge:** `npm i -g pagehound`

---

## The problem

Every new agent session starts from zero. The decisions you made last week, the architecture you agreed on, the lesson from that production bug — gone. You re-explain, the agent re-invents, and it still gets the details wrong because it defaults to industry-standard values instead of your project's specifics.

Context compaction makes it worse. When Claude compacts a long conversation, **~80% of specific project values get silently dropped** — port numbers, size limits, naming conventions, non-standard choices. The summary says "authentication was discussed" but loses the 55-minute TTL you deliberately chose.

PageHound solves this with explicit, searchable, persistent memory that agents write to and read from — across sessions, across tools, across the whole project lifecycle.

---

## Quick start

```bash
# 1. Register with Claude Code (once)
claude mcp add pagehound -- npx pagehound

# 2. That's it. Run claude — bridge starts automatically.
#    Data is stored at ~/.pagehound/ — no browser required.
```

To also get the visual UI: open **https://pagehound.dev/app** in a browser while Claude is running. The chip shows **Bridge: on** when connected.

---

## What it does

### Persistent project memory

Agents store decisions, architecture, plans, and lessons — then retrieve them in future sessions. Memory is typed so each kind has the right behaviour:

| Type | Behaviour |
|---|---|
| `decision` | Append-only. When reversed: store new + mark old as SUPERSEDED |
| `plan` | Checklist items. Close with `complete_plan_item`, never delete |
| `architecture` | Versioned. `update_memory` to revise, full history kept |
| `lesson` | Immutable. Add new lessons, never update old ones |
| `constraint` | Hard requirement. When conflicts: `relate_memories(CONTRADICTS)` |
| `current` | Single rolling "working on now" entry per project |

### Searchable PDF library

Drop in API docs, specs, internal RFCs — agents can search them mid-task. No context window waste, no hallucination from stale training data.

```
ingest_document("/path/to/stripe-api.pdf")
→ search_documents("webhook signature verification")
→ read_page("stripe-api.pdf", 12)
```

### Tiered context loading

Agents get just what they need — nothing more:

| Tier | Cost | What you get |
|---|---|---|
| **Tier 0** | 0 tool calls | CLAUDE.md block auto-written on `set_project` — project summary in every session for free |
| **Tier 1** | 1 call | `get_project_context()` — compact index: NOW line, type counts, 60-char previews |
| **Tier 2** | 1 call | `get_project_context("decision")` — full text for one type |
| **Tier 3** | 1 call | `get_memory_history(id)` — full version chain for one memory |

### Live activity feed

Open the **Activity** tab in the drawer while your agent is running. Every tool call streams in live — tool name, a one-line summary, timestamp, and which agent called it. The tab only appears when the bridge is connected.

Useful for debugging: see exactly what the agent searched, what it stored, and in what order — without reading logs.

### Works without a browser tab

```bash
# Agent ingests a PDF and searches it — no browser needed
> ingest_document("/docs/internal-api.pdf")
> search_documents("rate limit headers")
```

Data lives at `~/.pagehound/` — PGlite PostgreSQL + PDF files. Fully offline.

---

## Proof it works

### PageHound-Bench: four-dimension benchmark (Claude)

52 scenarios across four dimensions — does Claude store and retrieve project-specific knowledge correctly across sessions?

**D1 — Document pipeline** (9 scenarios): ingest PDFs, search across documents, retrieve from the right source, read specific pages, remove deprecated docs.

**D2 — Factual recall** (12 scenarios): person-keyed IDs, temporal sequences, cross-project bleed, composite retrieval.

**D3 — Memory hygiene** (25 scenarios): stale architecture, coding conventions, reviewer conflicts, config history, delete+replace, history audit, graph traversal, conflict detection, overview retrieval.

**D4 — Planning tools** (6 scenarios): feature plan creation, progress tracking with completed steps, interrupted mid-task recovery.

| Dimension | With PageHound | Without PageHound | Delta |
|---|---|---|---|
| D1 — Document pipeline | **9/9 (100%)** | 0/9 (0%) | +100pp |
| D2 — Factual recall | **12/12 (100%)** | 0/12 (0%) | +100pp |
| D3 — Memory hygiene | **23/25 (92%)** | 0/23 (0%) | +91pp |
| D4 — Planning tools | **6/6 (100%)** | 0/6 (0%) | +100pp |
| **Total** | **50/52 (96%)** | **0/52 (0%)** | **+96pp** |

Values in every scenario are deliberately unguessable from training data (synthetic slugs, opaque IDs, non-standard config values). The 0/52 baseline confirms agents cannot answer from prior knowledge alone.

### Context compaction recovery

20 specific project values (ports, limits, names, non-standard choices) are stored in PageHound, then the session is compacted. A fresh agent is asked questions requiring those exact values.

| Condition | GPT-4o-mini | Codex |
|---|---|---|
| Compacted summary only | 3/20 (15%) | 4/20 (20%) |
| Compacted summary + PageHound | 14/20 (70%) | **20/20 (100%)** |
| **Delta** | **+55pp** | **+80pp** |

### Cross-session project decisions

Session 1 (Codex + PageHound) works through 5 technical decisions using non-standard values. Session 2 (fresh, no history) is asked follow-on tasks requiring those exact values.

| Condition | Score |
|---|---|
| Session 2, no memory | 0/5 (0%) |
| Session 2 + PageHound memories | **4/5 (80%)** |

Without memory, the agent defaults to industry-standard values and is wrong every time (60 min JWT expiry, `/api/` prefix, 10 connection pool). With PageHound, it retrieves the specific decisions and aligns correctly.

### PDF search accuracy

70 hard questions across 15 academic papers (ML domain). Measured through the actual production bridge code path (`ingest_document` → `search_documents`), not a reimplementation.

| Config | Recall@5 | Recall@10 | Recall@20 |
|---|---|---|---|
| Original (128/32 chunks, pool=50) | 64.3% | 77.1% | 90.0% |
| **Tuned (192/48 chunks, pool=200)** | **78.6%** | **88.6%** | **95.7%** |

Chunk size sweep over 5 configurations × 9 query-param grids identified 192-token chunks with 48-token overlap and BM25 candidate pool of 200 as optimal.

### Cross-domain retrieval

Same pipeline tested on 4 non-ML domains: JWT spec, OAuth 2.0 spec, World Bank 2024 annual report, WHO Dengue clinical guidelines.

| Domain | Recall@10 |
|---|---|
| Technical spec — JWT (RFC 7519) | 100% |
| Technical spec — OAuth 2.0 (RFC 6749) | 87.5% |
| Finance — World Bank Annual Report 2024 | 75.0% |
| Medical — WHO Dengue Guidelines 2024 | 87.5% |
| **Combined (31 questions)** | **87.1%** |

1.5pp below ML-paper baseline — the config generalises cleanly across document styles and vocabulary.

### External benchmark: FreshStack retrieval (NeurIPS 2025)

FreshStack is a public retrieval benchmark: Stack Overflow developer questions answered by searching real GitHub code/documentation repos. It tests the search pipeline directly — no LLM involved.

PageHound's exact production pipeline (192-token chunks, 48 overlap, all-MiniLM-L6-v2, BM25+RRF) was run against the YOLO topic (57 queries, 27,207 corpus documents).

| Metric | PageHound | Best published (Voyage cloud + reranker) |
|---|---|---|
| α-nDCG@10 | 0.121 | ~0.418 |
| Coverage@20 | 0.293 | ~0.670 |
| Recall@50 | 0.240 | ~0.514 |

PageHound's score is ~29% of the best published system's score. The gap is entirely the embedding model: `all-MiniLM-L6-v2` is a 22 MB local model that runs offline with no API key; the leaderboard leaders use Voyage-large-2, a large cloud model. Swapping to a larger cloud model is not suitable for a local-first tool where cost, offline use, and privacy are constraints.

### Early Codex evals

Before PageHound-Bench, the following evals validated the core pipeline using Codex (now in `browser/archive/`):

| Eval | Result |
|---|---|
| A/B — Codex with vs without PageHound (12 pre-seeded decisions) | Explanation tasks: 3/16 → **16/16** (+81pp); hard tasks: 5/13 → **10/13** (+38pp) |
| Context compaction recovery — 20 project values, session compacted | Codex: 4/20 → **20/20** (+80pp); GPT-4o-mini: 3/20 → **14/20** (+55pp) |
| Standalone E2E — Codex ingests PDF, fresh process retrieves memory | **5/5 checks passed** |
| Tool-use correctness — 22 scenarios across all 20 tools | **38/38 checks (100%)** |
| Agent search quality — 15 hard factual questions via real bridge | **15/15 correct** |

---

## Setup

### Browser app (no install)

Open https://pagehound.dev/app. Drop PDFs, search, manage memories — everything in the browser. No bridge needed.

> **Note:** PDFs dropped in the browser are stored in your browser's local storage (OPFS). They are searchable by agents only while the browser tab is open. For agents to access docs across sessions without a tab, use `ingest_document` instead (see below).

```bash
# Or run locally:
cd browser && npm install && npm run dev   # http://localhost:5173
```

### Bridge (for agents)

The recommended workflow for agent access — docs and memories persist in `~/.pagehound/` and are available across every session with no browser tab required.

```bash
# Claude Code
claude mcp add pagehound -- npx pagehound

# Codex — add to ~/.codex/config.yaml:
#   mcp_servers:
#     pagehound:
#       command: npx
#       args: ["pagehound"]
```

Then from your agent:
```
ingest_document("/path/to/stripe-api.pdf")   ← indexes into ~/.pagehound/
search_documents("webhook verification")     ← works across all future sessions
```

**Data dir:** `~/.pagehound/` by default. Override with `PAGEHOUND_DATA_DIR=/your/path`.

**Shared sessions:** `npx pagehound` starts an always-on daemon (`~/.pagehound/bridge.sock`) so all Claude windows share one memory store. The daemon auto-starts on first use. For isolated per-session mode (used by evals): `npx pagehound-solo`.

**Socket path:** `~/.pagehound/bridge.sock` by default. Override with `PAGEHOUND_SOCKET=/your/path.sock`.

---

## How agents use it

The agent calls tools naturally — no special prompting needed beyond registering the MCP server. The CLAUDE.md block written by `set_project` primes the agent to use memory tools in every session.

**Typical session start:**
```
set_project("my-app")          → loads Tier 0 context from CLAUDE.md automatically
get_project_context("my-app")  → Tier 1: sees decision(3) · plan(2) · architecture(1)
get_project_context("my-app", "decision") → Tier 2: reads all 3 decisions in full
```

**Storing a decision:**
```
search_memory("JWT expiry")        → check for duplicates first
store_memory("JWT TTL set to 55 minutes — standard 60 was too long for our audit window",
             type="decision")
relate_memories(new_id, old_id, "SUPERSEDES")  → if replacing a previous decision
```

**Searching docs:**
```
ingest_document("/docs/api-spec.pdf")
search_documents("pagination cursor format")
read_page("api-spec.pdf", 8)   → when snippet says "see page 8 for full schema"
```

---

## 20 MCP tools

All 20 tools are exposed upfront via MCP `tools/list`. The agent sees every tool name and description immediately — the tier system is lazy-loading encoded in the tool descriptions themselves, not a capability gate.

The bridge also exposes a `pagehound-instructions` prompt via MCP `prompts/list` — a "when to store / when to search" guide any MCP-compatible client can fetch at session start. This is the zero-config alternative to a project `CLAUDE.md`: clients that auto-load MCP prompts (Claude Desktop, etc.) get correct proactive storage behaviour without any extra setup.

### Documents
| Tool | What it does |
|---|---|
| `ingest_document(path)` | Index a PDF from disk — no browser required |
| `search_documents(query, k?)` | Hybrid semantic + keyword search, returns ranked passages |
| `list_documents()` | List indexed PDFs with page and passage counts |
| `read_page(file, page)` | Full text of one page — use after search to get more context |
| `remove_document(name)` | Remove an indexed PDF and all its chunks |

### Memory
| Tool | What it does |
|---|---|
| `store_memory(text, type?, tags?)` | Persist a fact, decision, lesson, or plan item |
| `search_memory(query, k?)` | Semantic search over all memories |
| `list_memories()` | All memories with IDs, tags, timestamps |
| `update_memory(id, text, type?, tags?)` | Correct a memory — preserves full version history |
| `delete_memory(id)` | Soft-delete (snapshot taken first, row preserved) |
| `get_memory_history(id)` | Walk the full version chain |
| `get_memory_summary()` | Count by type, by project, top 10 tags |

### Relations
| Tool | What it does |
|---|---|
| `relate_memories(from, to, type)` | Declare SUPERSEDES / RELATES_TO / CONTRADICTS / PART_OF |
| `get_related_memories(id)` | Navigate the graph — what does this memory connect to? |

### Projects
| Tool | What it does |
|---|---|
| `list_projects()` | All projects with memory counts |
| `set_project(id, name?)` | Set active project — auto-writes Tier 0 CLAUDE.md block |
| `get_project_context(project_id, type?)` | Tiered loader — no type = compact index, with type = full group |
| `update_current_work(project_id, text)` | Replace "working on now" — single entry, auto-retires previous |
| `add_plan_item(project_id, text)` | Add a roadmap item |
| `complete_plan_item(id)` | Mark done — sets `completed_at`, never deletes |

---

## Architecture

**Three modes — auto-detected, no config:**

```
Mode 1 — Browser-only (no bridge)
  Browser tab → OPFS + PGlite → PDF search + memories, no agent access

Mode 2 — Standalone (bridge, no tab needed)
  Agent ──stdio──▶ bridge ──▶ ~/.pagehound/ (PGlite + PDFs)

Mode 3 — Bridge + tab
  Agent ──stdio──▶ bridge ──WebSocket──▶ browser tab
  Browser         ◀──────────────────── ws://127.0.0.1:9334
```

**Stack:**

| Layer | Browser | Bridge (standalone) |
|---|---|---|
| PDF extraction | PDF.js (browser) | pdfjs-dist legacy (Node) |
| Embedding | `all-MiniLM-L6-v2` q8, Web Workers | `all-MiniLM-L6-v2` q8, Transformers.js Node |
| BM25 | Orama (in-memory) | Orama (in-memory, rebuilt from DB) |
| Storage | PGlite + OPFS | PGlite + `~/.pagehound/pgdata/` |
| PDFs | OPFS | `~/.pagehound/docs/` |

**Search pipeline:** 192-token sliding window chunks (48 overlap) → dense cosine (all chunks) + BM25 top-200 → RRF fusion (k=60, 2:1 dense:BM25 weight).

---

## Source files

### bridge/src/
| File | Purpose |
|---|---|
| `index.mjs` | MCP protocol (JSON-RPC 2.0 over stdio), all 20 tool definitions, CLAUDE.md write, `createMcpSession` |
| `proxy.mjs` | Default entry point — stdio↔socket relay, auto-starts daemon, shared sessions |
| `daemon.mjs` | Always-on bridge daemon — Unix socket listener, one shared PGlite instance |
| `cli.mjs` | Isolated per-session entry point (used by evals) — `--port`, `--origin` |
| `ws.mjs` | Zero-dependency RFC 6455 WebSocket server |
| `nodeHandlers.mjs` | Standalone dispatcher — all 20 tools, in-memory embedding + BM25 caches |
| `nodeStore.mjs` | PGlite Node backend — memories, projects, documents, relations |
| `nodeSearch.mjs` | PDF extraction, chunking, Transformers.js embedding, Orama BM25, hybrid RRF |

### browser/src/
| File | Purpose |
|---|---|
| `main.ts` | App entry — PDF ingestion, search, UI, all MCP handler implementations |
| `storage.ts` | PGlite + OPFS — documents, memories, projects, relations, snapshots, export/import |
| `mcpBridge.ts` | WebSocket client — connects tab to bridge, dispatches tool calls |
| `embedder.worker.ts` | Web Worker — `all-MiniLM-L6-v2` off main thread via Transformers.js |
| `pdfRenderer.ts` | PDF.js wrapper — 2× DPI render, page-level text highlighting |
| `chunker.ts` | Sliding window chunker — 128 tokens, 32 overlap, page boundaries tracked |
| `rrf.ts` | Reciprocal Rank Fusion — 2:1 dense:BM25, k=60 |

### bridge/test/ and browser/tests/
| File | Purpose |
|---|---|
| `bridge/test/bridge.test.mjs` | 33 integration tests — relay, all 20 tools, security, error handling |
| `browser/tests/app.spec.ts` | 41 Playwright E2E tests — PDF upload, search, drawer, memories, snapshots |
| `browser/tests/bridge.spec.ts` | 6 Playwright E2E tests — full MCP bridge round-trip |

### Evals (browser/)
| File | Purpose |
|---|---|
| `compositeEval.ts` | PageHound-Bench — 52 scenarios across D1 (document pipeline), D2 (factual recall), D3 (memory hygiene), D4 (planning tools); three-phase harness |
| `freshstackEval.ts` | FreshStack external benchmark — 57 queries × 27K docs, α-nDCG@10 (pure retrieval, no LLM) |
| `memdevEval.ts` | SWE-bench Verified — agent solves real GitHub issues with PageHound memory across sessions |
| `compactioneval.ts` | Context compaction recovery — 20 project values survive session compaction |
| `gapeval.ts` | Cross-session decisions — 0% → 80% gap eval |
| `e2eEval.ts` | End-to-end smoke test — all 20 tools exercised in a single agent session |
| `llmeval.ts` | LLM tool-use correctness — right tool, right args, right order |
| `promptsEval.ts` | MCP prompts endpoint validation — protocol check + no-CLAUDE.md agent test (D3-B1 equivalent) |

Archived Codex-era evals are in `browser/archive/`.

---

## Memory safety

- **Soft deletes only** — `deleted_at` / `deleted_by` set, row kept forever
- **Auto-snapshot before delete** — full JSON snapshot written before every `delete_memory`
- **Daily auto-snapshot** — first use each day auto-creates a snapshot
- **30-day retention** — older snapshots pruned automatically
- **Versioning** — `update_memory` creates a new row with `parent_id` → old row marked `is_current=FALSE`
- **Trash tab** — soft-deleted memories visible in UI, one-click restore
- **Hard guards** — `lesson` and `architectural_decision` deletion is blocked at the bridge level regardless of agent behaviour

---

## Privacy

- PDFs are never uploaded — all extraction and embedding runs locally
- Memories are stored on your machine — `~/.pagehound/` or browser OPFS
- The embedding model (~22 MB) is fetched once from Hugging Face CDN, then cached
- The bridge binds to `127.0.0.1` only — no external network exposure
- Agent names are stored with memories for attribution but never leave your machine

---

## Run commands

```bash
# Browser
cd browser && npm run dev          # http://localhost:5173
npm test                           # 224 unit tests
npm run test:e2e                   # 41 Playwright E2E tests

# Bridge
cd bridge && npm install
node src/proxy.mjs                 # shared daemon mode (default)
node src/cli.mjs                   # isolated per-session mode
node --test test/bridge.test.mjs   # 33 integration tests

# Evals
cd browser
npx tsx compositeEval.ts           # PageHound-Bench D1–D4 (52 scenarios)
npx tsx freshstackEval.ts --topic=yolo  # FreshStack external benchmark (pure retrieval)
npx tsx memdevEval.ts              # SWE-bench Verified (requires OPENAI_API_KEY for Codex)
npx tsx compactioneval.ts --codex  # compaction recovery
npx tsx gapeval.ts                 # cross-session gap eval
npx tsx e2eEval.ts                 # end-to-end all-tools smoke test
```
