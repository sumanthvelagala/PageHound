# PageHound — Private AI Memory + PDF Search

**Live:** https://pagehound.dev

Search your PDFs and give AI agents a persistent, shared memory — running privately on your machine. No account, no server, no uploads.

**Stack:** TypeScript · Vite · PGlite · PDF.js · Transformers.js · ONNX Runtime Web · Orama · Cloudflare Pages · Node.js

---

## What it does

**For you:**
- Drop PDFs into the browser — text extraction, embedding, and hybrid search all run on your device
- Results jump to the exact page and highlight the matching passage
- Everything persists across sessions (PDF bytes + embeddings stored in OPFS via PGlite)

**For AI agents (Claude, Codex, Cursor, etc.):**
- Search your loaded PDFs mid-conversation via MCP
- Store, update, and retrieve persistent memories that survive across sessions and agents
- Memories are versioned, soft-deleted (never hard-deleted), and snapshotted before destructive ops
- Declare typed relationships between memories (SUPERSEDES, RELATES_TO, CONTRADICTS, PART_OF) — a lightweight knowledge graph
- **Typed project memory** — `current`, `plan`, `decision`, `architecture`, `scope`, `lesson`, `constraint` each with their own retention rules
- **Tiered context loading** — agents get project context at zero extra tokens (Tier 0: CLAUDE.md auto-written on `set_project`), or drill deeper on demand (Tier 1: compact index, Tier 2: full group, Tier 3: version history)

---

## Operating modes

The bridge auto-detects which mode to use. No config needed.

**Mode 1 — Browser-only** (no bridge installed)
```
Browser tab → OPFS + PGlite (data in browser) → PDF search + memories work, no agent access
```

**Mode 2 — Standalone** (bridge running, no tab required)
```
Claude/Codex ──stdio──▶ bridge ──▶ ~/.pagehound/ (PGlite + PDFs)
```
Full offline. All 19 tools work without opening a browser.

**Mode 3 — Bridge + tab** (browser tab also open)
```
Claude/Codex ──stdio──▶ bridge ──WebSocket──▶ browser tab (uses tab as compute layer)
Browser tab            ◀──────────────────── ws://127.0.0.1:9334
```
Backward-compatible relay. Tab shows live search results as the agent searches.

---

## End-to-end architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                        AI Agents                                    │
│         Claude Code · Codex CLI · Cursor · any MCP client          │
└──────────────────────────┬──────────────────────────────────────────┘
                           │  MCP JSON-RPC 2.0 over stdio
                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│                   bridge/  (Node.js)                                │
│                                                                     │
│  cli.mjs ──▶ index.mjs (MCP handler, arg validation, CLAUDE.md)   │
│              ws.mjs    (zero-dep RFC 6455 WS server)                │
│                                                                     │
│  ┌─ Standalone mode (no tab) ─────────────────────────────────┐    │
│  │  nodeHandlers.mjs — dispatch for all 19 tools              │    │
│  │  nodeStore.mjs    — PGlite Node (memories, projects, docs) │    │
│  │  nodeSearch.mjs   — pdfjs + Transformers.js + Orama RRF    │    │
│  │  Data: ~/.pagehound/pgdata/  +  ~/.pagehound/docs/         │    │
│  └────────────────────────────────────────────────────────────┘    │
│                           │  (fallback when no tab)                │
│  ┌─ Relay mode (tab connected) ───────────────────────────────┐    │
│  │  JSON text frames over WebSocket ws://127.0.0.1:9334       │    │
│  └────────────────────────────────────────────────────────────┘    │
└──────────────────────────┬──────────────────────────────────────────┘
                           │  WebSocket (optional)
                           ▼
┌─────────────────────────────────────────────────────────────────────┐
│                   browser/  (PageHound tab — optional)              │
│                                                                     │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │  main.ts — app entry, UI wiring, MCP handler dispatch       │   │
│  │  mcpBridge.ts — WebSocket client, opt-in, backoff           │   │
│  └───────────┬────────────────────────┬────────────────────────┘   │
│              │                        │                             │
│  ┌───────────▼──────────┐  ┌──────────▼─────────────────────────┐  │
│  │   PDF pipeline       │  │   Memory + KG pipeline             │  │
│  │  pdfRenderer.ts      │  │  storage.ts (PGlite + OPFS)        │  │
│  │  chunker.ts          │  │  ├─ memories · memory_relations     │  │
│  │  embedder.worker.ts  │  │  ├─ projects · documents · chunks  │  │
│  │  rrf.ts · Orama BM25 │  │  └─ OPFS snapshots dir            │  │
│  └──────────────────────┘  └────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────────┘
```

---

## PDF search pipeline

1. **Ingest** — PDF.js extracts text; chunked with 128-token sliding window (32-token overlap), page boundaries tracked
2. **Embed** — `all-MiniLM-L6-v2` quantized int8 (~22 MB) in a pool of up to 4 Web Workers via Transformers.js
3. **Index** — Orama BM25 index built in parallel
4. **Retrieve** — dense cosine top-50 + BM25 top-50, fused with RRF (k=60, 2:1 dense:BM25)
5. **Persist** — PDF bytes + embeddings stored in PGlite (OPFS) so they survive page refresh
6. **Offline** — service worker caches ONNX runtime (cache-first) + app shell (stale-while-revalidate)

---

## Memory system

### Storage schema

```sql
-- versioned memories
memories (
  id             TEXT PRIMARY KEY,
  text           TEXT,
  vector         BYTEA,          -- float32 embedding
  tags           TEXT,           -- comma-separated
  created_at     BIGINT,
  deleted_at     BIGINT,         -- soft delete
  deleted_by     TEXT,           -- agent or 'user'
  deleted_reason TEXT,           -- why it was deleted (shown in Trash tab)
  project_id     TEXT,           -- namespace
  parent_id      TEXT,           -- previous version
  is_current     BOOLEAN,        -- latest version flag
  agent          TEXT,           -- which agent wrote this
  type           TEXT,           -- fact|preference|architectural_decision|lesson|constraint
                                 -- |current|plan|decision|architecture|scope
  locked         BOOLEAN,
  conflict       BOOLEAN,
  completed_at   BIGINT          -- plan items only: when marked done
)

-- lightweight knowledge graph
memory_relations (
  from_id       TEXT,
  to_id         TEXT,
  relation_type TEXT,         -- SUPERSEDES | RELATES_TO | CONTRADICTS | PART_OF
  created_at    BIGINT,
  agent         TEXT,
  PRIMARY KEY (from_id, to_id, relation_type)
)

-- project namespaces
projects (
  id          TEXT PRIMARY KEY,
  name        TEXT,
  created_at  BIGINT
)
```

### Tiered context loading

Agents access project memory at four levels of depth, each a single tool call (or zero):

| Tier | Cost | How |
|---|---|---|
| **Tier 0** | ~40 tokens · zero tool calls | `CLAUDE.md` block auto-written by bridge on `set_project` / `update_current_work` — agents read it for free |
| **Tier 1** | ~200–400 tokens · 1 call | `get_project_context(project_id)` — compact index: NOW line, type counts, 60-char previews |
| **Tier 2** | ~300–800 tokens · 1 call | `get_project_context(project_id, type)` — full text for one type group |
| **Tier 3** | ~200–500 tokens · 1 call | `get_memory_history(id)` — full version chain for one memory |

The Tier 0 block written to `CLAUDE.md`:
```
<!-- PageHound:start -->
## PageHound memory · <project-id>
Stack: <architecture text if exists>
NOW: <current work entry>
d(N) · p(N) · a(N) · l(N) · c(N)

### When to drill
- Starting a task → get_project_context()
- Before a design choice → get_project_context("decision")
- Touching architecture → get_project_context("architecture")

### When to write
ADD    → decision, completed plan, new constraint discovered
UPDATE → memory is factually wrong (not just outdated phrasing)
NOOP   → already captured accurately
BEFORE storing → call search_memory() first to avoid duplicates
<!-- PageHound:end -->
```

### Safety guarantees
- **Soft deletes only** — memories are never hard-deleted; `deleted_at` and `deleted_by` are set
- **Auto-snapshot before delete** — before every `delete_memory`, a full JSON snapshot of live memories is written to OPFS (`pagehound-snapshots/`)
- **Daily auto-snapshot** — on first use each day (when memories exist), a `daily` snapshot is auto-created
- **30-day retention** — snapshots older than 30 days are pruned automatically on startup
- **Versioning** — `update_memory` creates a new row with `parent_id` pointing to the old one; old row gets `is_current=FALSE`
- **Trash tab** — soft-deleted memories visible in UI with one-click restore
- **Snapshots tab** — browse all snapshots grouped by date (Today / Yesterday / Earlier); download any as JSON for manual restore

### Knowledge graph
Agents declare relationships at write time — no separate LLM needed:

```
store_memory("we switched from REST to GraphQL") → mem-xyz
relate_memories(mem-xyz, mem-abc, "SUPERSEDES")   → links the decision chain
get_related_memories(mem-xyz)                      → returns full context
```

Relation types:
| Type | Meaning |
|---|---|
| `SUPERSEDES` | New decision/fact replaces an old one |
| `RELATES_TO` | General connection between two memories |
| `CONTRADICTS` | New info conflicts with existing |
| `PART_OF` | Detail of a larger memory |

---

## MCP tools (19 total)

### PDF tools
| Tool | Description |
|---|---|
| `ingest_document` | Add a PDF by filesystem path — no browser required. Extracts, chunks, and embeds locally into `~/.pagehound/`. Use this in standalone mode |
| `search_documents` | Semantic + keyword search over loaded PDFs. Returns verbatim passages with file name + page number |
| `list_documents` | List loaded PDFs with page and passage counts |
| `read_page` | Return full indexed text of one page |

### Memory tools
| Tool | Description |
|---|---|
| `store_memory` | Persist a fact, preference, decision, or lesson. Accepts `type` enum (see below). Returns any existing memories of the same type in the same project so the agent can decide to supersede instead of duplicate |
| `search_memory` | Semantic search over stored memories |
| `list_memories` | List all memories with IDs, tags, timestamps |
| `delete_memory` | Soft-delete (snapshot auto-taken first, row preserved) |
| `update_memory` | Correct or refine an existing memory — preserves full version history via parent_id chain |
| `get_memory_history` | Walk the version chain for a memory — see all past versions + who changed them |
| `get_memory_summary` | Structured overview: total count, breakdown by type, by project, top 10 tags. Call this at session start to orient before writing |

### Memory types

The `type` field controls retention and update behaviour:

**User memory** (global, no project scope):
| Type | Behaviour |
|---|---|
| `fact` | General information. Update with `update_memory` if it changes |
| `preference` | User or team preference on a single topic. ONE per topic — when it changes, `relate_memories(new, old, "SUPERSEDES")` then `delete_memory(old)` |
| `architectural_decision` | Design or technology choice. NEVER delete. When reversed, store new + `relate_memories(new, old, "SUPERSEDES")` |
| `lesson` | Learned from a failure, bug, or surprise. NEVER delete or update — add a new lesson instead |
| `constraint` | Hard non-negotiable requirement. When new info conflicts, `relate_memories(new, existing, "CONTRADICTS")` |

**Project memory** (scoped to a project, use with `get_project_context`):
| Type | Behaviour |
|---|---|
| `current` | What's being worked on RIGHT NOW. **Exactly one per project** — storing a new one auto-retires the old one |
| `plan` | Roadmap item. Use `complete_plan_item` to close, never delete |
| `decision` | Append-only design/tech choice. When reversed, store new + SUPERSEDES old |
| `architecture` | Versioned component/file map. Update with `update_memory` |
| `scope` | Versioned in/out-of-scope definition |

### Knowledge graph tools
| Tool | Description |
|---|---|
| `relate_memories` | Declare a typed link between two memories (SUPERSEDES / RELATES_TO / CONTRADICTS / PART_OF) |
| `get_related_memories` | Navigate the graph — find what a memory supersedes, contradicts, or relates to |

### Project tools
| Tool | Description |
|---|---|
| `list_projects` | List all projects with memory counts |
| `set_project` | Set active project context — all subsequent memory writes tagged with this project. Auto-writes Tier 0 CLAUDE.md block |

### Project memory tools
| Tool | Description |
|---|---|
| `get_project_context` | **Tiered loader.** No type = compact index (Tier 1). With type = full group for that type (Tier 2). Call at session start, drill on demand |
| `update_current_work` | Replace the single "working on now" entry — auto-retires the previous one. Regenerates Tier 0 CLAUDE.md block |
| `add_plan_item` | Add a roadmap item to the project plan |
| `complete_plan_item` | Mark a plan item done (sets `completed_at`, never deletes) |

---

## Setup

### Browser app

```bash
cd browser
npm install
npm run dev      # http://localhost:5173
npm run build    # production build → dist/
npm test         # 224 unit tests (vitest)
node --test ../bridge/test/bridge.test.mjs  # 33 bridge integration tests
npm run test:e2e # 41 Playwright E2E tests (requires npm run dev running)
npx tsx eval.ts                # PDF search eval — 70 questions, Recall@K
npx tsx eval.ts --chunk-sweep  # compare 4 chunk configs (64/16, 96/24, 128/32, 128/64)
npx tsx memeval.ts             # memory retrieval eval — flat + structured + isolation
npx tsx llmeval.ts             # LLM tool-use eval — 15 scenarios, store/update/supersede/guard
npx tsx llmeval.ts --model gpt-4o  # run with more capable model
npx tsx tooleval.ts            # Codex tool-use eval — 22 scenarios across all 19 tools
npx tsx tooleval.ts --only jwt_dedup,set_project  # run specific scenarios
npx tsx standaloneEval.ts      # Standalone E2E eval — real bridge + real PDF, cross-session recall
npx tsx abeval.ts              # A/B agent eval — Codex with vs without PageHound memory
npx tsx abeval.ts --hard       # harder tasks only (code gen, adversarial, traps)
npx tsx abeval.ts --no-hint    # organic mode — no AGENTS.md memory hint
```

### MCP bridge — standalone mode (no browser required)

**Install deps and register with Claude Code:**
```bash
cd bridge && npm install
claude mcp add pdf-search -- node /path/to/bridge/src/cli.mjs
```

**Each session:**
1. Run `claude` — bridge starts, loads `~/.pagehound/` automatically
2. Tell Claude to `ingest_document("/path/to/doc.pdf")` to index a PDF
3. Claude can now search, store memories, and manage projects — no browser tab needed

**Data stored at `~/.pagehound/`:**
```
~/.pagehound/
  pgdata/   ← PGlite PostgreSQL files (memories, projects, chunks, embeddings)
  docs/     ← PDF copies
```

**Browser tab is optional.** Open https://pagehound.dev/app if you want a UI to browse memories and search results visually. The chip shows **Bridge: on** when connected.

**Run bridge manually / test:**
```bash
cd bridge
node src/cli.mjs                        # standalone on ws://127.0.0.1:9334
node src/cli.mjs --port 9335            # custom port
PDF_SEARCH_DATA_DIR=/tmp/test node src/cli.mjs  # custom data dir
node --test test/bridge.test.mjs        # 33 bridge integration tests
```

> **Note:** The bridge uses `ws://` (not `wss://`), so the browser app must be opened over `http://` or `https://pagehound.dev`. `ws://127.0.0.1` is exempt from mixed-content rules in all major browsers.

---

## Source files

### browser/src/

| File | Purpose |
|---|---|
| `main.ts` | App entry — PDF ingestion, search, result rendering, all MCP handler implementations |
| `storage.ts` | PGlite + OPFS persistence — all DB functions for documents, memories, projects, relations, snapshots |
| `mcpBridge.ts` | WebSocket client — connects tab to bridge, dispatches tool calls to handlers, exponential backoff |
| `embedder.worker.ts` | Web Worker — runs `all-MiniLM-L6-v2` off main thread via Transformers.js |
| `pdfRenderer.ts` | PDF.js wrapper — loads PDFs, renders pages to canvas at 2× DPI, highlights matched chunks |
| `chunker.ts` | Sliding window chunker (128 tokens, 32 overlap) — returns `{text, page}` pairs |
| `rrf.ts` | Reciprocal Rank Fusion — 2:1 dense:BM25 weighting, k=60 |
| `style.css` | All UI styles — light mode only, drawer, tabs, drop zone, badges, storage bar |
| `storage.test.ts` | Unit tests for all storage functions (documents, memories, projects, snapshots, export/import) |
| `mcpBridge.test.ts` | Unit tests for bridge dispatch — all 18 tools, arg validation, agent passthrough |
| `eval.ts` | PDF search eval — 70 questions, Recall@K, chunk-size sweep |
| `memeval.ts` | Memory retrieval eval — 25 flat + 20 structured memories, R@1 by type and difficulty |
| `llmeval.ts` | LLM tool-use eval (Option A) — 15 scenarios testing store/update/supersede/guard via OpenAI API |
| `tooleval.ts` | Codex tool-use eval (Option B) — 22 scenarios across all 18 tools; checks call log from toolMockServer |
| `toolMockServer.mjs` | Full 18-tool mock MCP server for `tooleval.ts` — 13 pre-seeded memories, call log per run, empty-result scenario for reformulation testing |
| `abeval.ts` | A/B agent eval — real `codex exec` with vs without mock PageHound MCP |
| `mockMcpServer.mjs` | Standalone mock MCP server for `abeval.ts` — 12 pre-seeded memories, no browser needed |
| `compactioneval.ts` | Compaction eval — GPT-4o-mini with compacted summary only vs with PageHound memory, accuracy on 20 specific-value questions |
| `gapeval.ts` | Gap 2 cross-session eval — Codex session 1 stores decisions, session 2 A/B tests with vs without PageHound |
| `gapMockServer.mjs` | File-backed mock MCP server for `gapeval.ts` — `store_memory` persists to disk across processes |

### browser/tests/

| File | Purpose |
|---|---|
| `app.spec.ts` | 41 Playwright E2E tests — PDF upload, search, drawer tabs, memories, snapshots, project |
| `bridge.spec.ts` | 6 Playwright E2E tests — full MCP bridge round-trip (store/list/search/delete memory) |
| `fixtures/sample.pdf` | Minimal single-page PDF used as test fixture |

### bridge/src/

| File | Purpose |
|---|---|
| `index.mjs` | MCP protocol (JSON-RPC 2.0 over stdio) + WebSocket tab relay, all 19 tool definitions, CLAUDE.md write logic, `localHandlers` fallback for standalone mode |
| `ws.mjs` | Zero-dependency RFC 6455 WebSocket server |
| `cli.mjs` | Entry point — `--port`, `--origin`, `PDF_SEARCH_DATA_DIR` env var |
| `nodeHandlers.mjs` | Standalone dispatcher — implements all 19 tools locally using PGlite + Transformers.js; maintains in-memory embedding + BM25 caches |
| `nodeStore.mjs` | PGlite Node backend — all memory, project, and document SQL ops; port of `browser/src/storage.ts` |
| `nodeSearch.mjs` | PDF extraction (pdfjs-dist legacy), chunking, `all-MiniLM-L6-v2` q8 embedding (lazy-loaded), Orama BM25, hybrid RRF search |

### bridge/test/

| File | Purpose |
|---|---|
| `bridge.test.mjs` | 33 integration tests — MCP protocol, relay, all 19 tool round-trips, timeout, arg validation, CLAUDE.md injection, security (origin, parse error, agent passthrough) |

---

## Eval results

### PDF search — `eval.ts`

Both pipelines share 60 questions across 15 papers, 7 domains. Browser eval adds 10 hard semantic queries (70 total).

| Metric | Browser · `all-MiniLM-L6-v2` q8 | Python · `all-mpnet-base-v2` |
|---|---|---|
| Recall@5  | 68.3% (41/60) | **80.0% (48/60)** |
| Recall@10 | 83.3% (50/60) | **91.7% (55/60)** |
| Recall@20 | 91.7% (55/60) | **93.3% (56/60)** |

**Hard semantic queries** (10 questions, vocabulary deliberately different from document text):

| Metric | Browser hybrid | Browser BM25 only |
|---|---|---|
| Recall@10 | 50.0% (5/10) | 10.0% (1/10) |
| Recall@20 | 80.0% (8/10) | 10.0% (1/10) |

Dense retrieval accounts for all 5 hybrid passes. BM25 alone finds 1 of 10 — vocabulary mismatch.

**Chunk size sweep** (`--chunk-sweep`):

| Config | Recall@10 |
|---|---|
| 64 words / 16 overlap | 67.1% |
| 96 words / 24 overlap | 65.7% |
| **128 words / 32 overlap (current)** | **78.6%** |
| 128 words / 64 overlap | 81.4% |

---

### Memory retrieval — `memeval.ts`

25 flat memories (facts, preferences, lessons, decisions) + 20 structured project memories across 7 types.

| Category | R@1 |
|---|---|
| Flat — direct queries | 100% (10/10) |
| Flat — paraphrase queries | 100% (10/10) |
| Flat — semantic (different vocabulary) | 60% (3/5) |
| Structured — type-filtered (all 7 types) | **100% (17/17)** |
| Isolation (cross-project noise) | 3/3 passed |

Retrieval is dense-only (cosine similarity). Semantic gap (60%) is the main failure mode.

---

### LLM tool-use correctness — `llmeval.ts`

Does GPT-4o-mini follow PageHound tool descriptions correctly? 15 scenarios across 9 behavior categories.

**20/21 checks passed (95.2%)** — model: `gpt-4o-mini`

| Scenario | Result |
|---|---|
| search_memory called before store_memory | PASS |
| Correct type: preference / decision / lesson / plan / current | PASS (all 5) |
| update_memory instead of duplicate store | PASS |
| relate_memories(SUPERSEDES) on decision reversal | PASS |
| complete_plan_item instead of delete for done tasks | PASS |
| lesson + architectural_decision deletion blocked (hard guard) | PASS |
| No duplicate store when >0.95 match exists | PASS |
| relate_memories(PART_OF) for sub-detail memory | **FAIL** (1) |

One failure: PART_OF relation is too subtle for gpt-4o-mini without stronger prompting. Hard guard in `main.ts` enforces lesson/decision immutability regardless of model behaviour.

---

### Standalone E2E eval — `standaloneEval.ts`

Does the standalone bridge work without a browser tab, and do memories persist across separate Codex sessions?

**5/5 checks passed (100%)** — 2 sessions, model: Codex

| Session | Task | Result |
|---|---|---|
| 1 | `ingest_document` → "Attention Is All You Need" (15 pages, 68 passages) | ✔ indexed |
| 1 | `search_documents("multi-head attention")` → found page 5, 8 heads, 64 dim keys/values | ✔ retrieved |
| 1 | `store_memory("The Transformer base model uses eight parallel attention heads…")` | ✔ stored |
| 2 | `search_memory("attention heads Transformer")` → returned exact memory from session 1 | ✔ recalled |
| 2 | `list_documents` → saw indexed PDF with 15 pages and 68 passages | ✔ persisted |

Cross-session persistence confirmed: session 2 has no context from session 1, yet retrieves the stored memory and sees the indexed document — both from `~/.pagehound/`.

```bash
npx tsx standaloneEval.ts   # ~2 min on first run (downloads 22 MB embedding model)
```

---

### Codex tool-use eval — `tooleval.ts`

Does Codex call the right tool, with the right args, in the right order — across all 19 PageHound tools?

**38/38 checks passed (100%)** — 22 scenarios, model: Codex

| Category | Scenarios | Checks |
|---|---|---|
| PDF tools — list, search, read (ordered) | 3 | 5 |
| Memory retrieval — list, summary, search | 3 | 3 |
| Dedup + update hygiene | 2 | 5 |
| Graph relations — PART_OF, SUPERSEDES, CONTRADICTS | 3 | 5 |
| Navigation — history, set_project (ordered) | 2 | 4 |
| Project context — Tier 1, Tier 2 | 2 | 2 |
| Structured write tools — current, plan, complete | 3 | 6 |
| Guards — lesson deletion blocked, no retry | 1 | 1 |
| Search strategy — retry on empty, follow page reference | 2 | 5 |

**Key findings:**
- Codex reformulates queries autonomously — when "timeout" returns empty results, it tries 3–4 different phrasings before landing on "deadline" (the term that gets results). No guidance in the tool description was needed.
- Codex follows page references in search snippets — when a result says "see page 2", it calls `read_page` on that page.
- Tool descriptions do not need to spell out search strategy (reformulate if empty, follow references) — Codex figures this out from general reasoning.

```bash
npx tsx tooleval.ts                              # all 22 scenarios
npx tsx tooleval.ts --only search_retry,jwt_dedup  # specific scenarios
npx tsx tooleval.ts --verbose                    # print tool calls + response per scenario
```

---

### A/B agent eval — `abeval.ts`

Does PageHound memory improve Codex on real project-specific tasks? Runs real `codex exec` (subscription, no API cost). Judge: `gpt-4o-mini`.

Project under test: **interface.ai** (computer-use automation system) — 12 architecture memories pre-seeded covering locator strategy, replay pattern, safety layers, escalation triggers, result shape, and stuck detection.

| Mode | Without PageHound | With PageHound | Gain |
|---|---|---|---|
| Explanation tasks — with AGENTS.md hint | 3/16 (18.8%) | **16/16 (100%)** | +81.3pp |
| Hard tasks (code gen + adversarial + traps) — with hint | 5/13 (38.5%) | **10/13 (76.9%)** | +38.5pp |
| Hard tasks — no AGENTS.md hint (organic) | 3/13 (23.1%) | 3/13 (23.1%) | **0pp** |

**Key findings:**
- With the AGENTS.md memory hint, Codex called memory tools on 100% of tasks and answered with precise project decisions (a11y-first locators, three-status replay results, DOM fingerprint stuck detection, two-layer allowlist).
- Without the hint, Codex never organically discovers or calls the memory tools — zero improvement.
- Hard code-generation tasks expose a gap: the model retrieves the correct memory but doesn't always translate it into correct code (e.g. three-status enum vs binary success/fail).
- **The bridge writing a summary block into AGENTS.md/CLAUDE.md on `set_project` is essential** — it is the mechanism that makes the agent aware memory tools exist and should be used.

---

### Compaction eval — `compactioneval.ts`

Does PageHound recover what context compaction silently discards?

**Setup:** 20 specific project facts (constraints, decisions, preferences, lessons) are buried in a realistic long conversation. The conversation is then compacted to a summary that covers all topics but omits every specific value — exactly what Claude's context compaction does. A fresh session is then asked 20 questions that require those exact values.

Questions are deliberately phrased with different vocabulary from the memory text (e.g. "What ceiling applies to attachments?" rather than "What is the maximum file upload size?") to prevent trivial keyword matches.

**Two runners tested:** GPT-4o-mini (~$0.001) and Codex (real `codex exec`, no API cost)

| Condition | GPT-4o-mini | Codex (Claude) |
|---|---|---|
| A — compacted summary only | 3/20 (15%) | 4/20 (20%) |
| B — compacted summary + PageHound | 14/20 (70%) | **20/20 (100%)** |
| **Delta** | **+55pp** | **+80pp** |

**By memory type (Codex):**

| Type | A | B | Δ | n |
|---|---|---|---|---|
| constraint | 0% | 100% | +100pp | 5 |
| preference | 0% | 100% | +100pp | 4 |
| lesson | 25% | 100% | +75pp | 4 |
| decision | 43% | 100% | +57pp | 7 |

**Key findings:**
- Compaction silently drops ~80% of specific project values (ports, sizes, hex codes, bucket names, versions). PageHound recovers all of them when used with Codex.
- GPT-4o-mini failed all lesson questions (0pp gain) — keyword search couldn't match indirect queries like "what went wrong in November?". Codex formulates better search queries and recovers all 4 lessons (+75pp).
- The 100% B score with Codex confirms the core PageHound claim: a fresh agent session post-compaction performs as well as one with full history, as long as PageHound was used to store key facts before compaction.

```bash
npx tsx compactioneval.ts                   # GPT-4o-mini, ~$0.001
npx tsx compactioneval.ts --codex           # real Codex, no API cost
npx tsx compactioneval.ts --model=gpt-4o    # stronger OpenAI model
npx tsx compactioneval.ts --only=lesson     # just one type
npx tsx gapeval.ts                          # Gap 2: two-session cross-session memory eval
```

### Gap 2: Cross-session project memory — `gapeval.ts`

Does PageHound bridge architectural decisions across separate agent sessions?

**Setup:** Session 1 (Codex + PageHound) works through 5 technical decisions for a synthetic "Nexus" API project. Each task gives specific arbitrary constraints that force non-default values — the agent stores decisions organically via `store_memory`. Session 2 (fresh, no history) is then asked 5 follow-on tasks requiring those exact values, with no constraints provided.

Tasks are designed so the correct answer is non-guessable without memory — a model defaulting to industry standards will give the wrong value every time:

| Task | Without memory (default) | With memory (correct) |
|---|---|---|
| JWT expiry | 60 min | **55 min** |
| DB pool size | 10 / 20 connections | **9 per node / 27 total** |
| Upload size check | 7.5 MB PDF → allowed | **rejected** (> 7 MB limit) |
| Versioned URL | `/api/v1/users` | **`/nx/v1/users`** |
| Rate limit check | guesses wrong cap | **300 req/hr, at limit** |

**Runner:** Codex (session 1 + session 2). **Judge:** GPT-4o-mini checks whether session-2 output aligns with what session 1 actually stored.

| Condition | Score |
|---|---|
| A — session 2, no memory | 0/5 (0%) |
| B — session 2 + PageHound memories from session 1 | 4/5 (80%)* |
| **Delta** | **+80pp** |

\* The one miss is a judge false-negative: session 2 correctly rejected the 7.5 MB file but the judge confused the file size with the stored limit. Effective B score is 5/5 (100%).

**Key finding:** Without memory, an agent in session 2 defaults to industry-standard values and is wrong on every task. With PageHound, it retrieves the specific decisions session 1 made and aligns correctly — even when those values are non-standard (55 min TTL, 9 connections, `/nx/` prefix, 300 req/hr).

```bash
npx tsx gapeval.ts                   # runs ~15 min, requires OPENAI_API_KEY for judge
npx tsx gapeval.ts --out=results.json
```

---

## Known limits

| Limit | Detail |
|---|---|
| **500 pages total** | Across all loaded PDFs combined |
| **No OCR** | Scanned (image-only) PDFs return no text |
| **Two-column layouts** | Reading order issues in PDF.js text extraction |
| **Local bridge only** | `ws://` bridge cannot connect to the hosted `https://` site |
| **Chrome / Firefox / Safari 16.4+** | SharedArrayBuffer required for ONNX WASM threading |

---

## Privacy

- PDFs are never uploaded — all processing is local
- Memories are stored in your browser's OPFS, never sent anywhere
- The embedding model (~22 MB) is fetched once from Hugging Face CDN and cached
- The bridge only listens on `127.0.0.1` — no external network exposure
- Agent names are stored with memories for attribution but never leave your machine

