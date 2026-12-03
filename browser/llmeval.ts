/**
 * LLM tool-use correctness eval.
 *
 * Tests whether a model uses the PageHound memory tools correctly —
 * does it search before storing? update instead of duplicating? use the right type?
 * complete plan items rather than deleting them? link superseded decisions?
 *
 * Uses GPT-4o-mini by default.  Estimated cost: ~$0.002 per full run.
 *
 * Usage:
 *   npx tsx llmeval.ts                        # all scenarios
 *   npx tsx llmeval.ts --model gpt-4o         # more capable model
 *   npx tsx llmeval.ts --only search_before_store,type_lesson
 */

import OpenAI from 'openai';
import * as dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

// ── config ─────────────────────────────────────────────────────────────────

const MODEL = process.argv.find(a => a.startsWith('--model='))?.split('=')[1] ?? 'gpt-4o-mini';
const onlyFlag = process.argv.find(a => a.startsWith('--only='))?.split('=')[1];
const ONLY = onlyFlag ? new Set(onlyFlag.split(',').map(s => s.trim())) : null;
const MAX_TURNS = 4;   // max LLM turns per scenario (tool call rounds)

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ── tool definitions (OpenAI format) ──────────────────────────────────────

type OAITool = OpenAI.Chat.ChatCompletionTool;

const TOOLS: OAITool[] = [
  {
    type: 'function',
    function: {
      name: 'search_memory',
      description:
        'Semantic search over global memories + current project memories.\n\n' +
        'Call this:\n' +
        '• Before store_memory — dedup guard (>0.92 similarity → update_memory instead)\n' +
        '• To recall a fact, preference, or lesson mid-task\n\n' +
        'For structured project memory (decisions, plans, architecture) use get_project_context — not this.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to look for.' },
          k:     { type: 'integer', description: 'Number of results (default 5).' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_memories',
      description: 'List all stored memories with their IDs, text, tags and timestamps.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'store_memory',
      description:
        'Persist a memory across sessions.\n\n' +
        'ALWAYS call search_memory(query) first — if >0.92 similarity exists, call update_memory instead.\n\n' +
        'Pick `type` — controls retention and update rules (see enum description).',
      parameters: {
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
              '• current — one per project, auto-replaces previous\n' +
              '• plan — roadmap task; close with complete_plan_item, never delete',
          },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_memory',
      description:
        'Correct or refine an existing memory — preserves full version history via a parent_id chain. ' +
        'Prefer this over delete + store when fixing a fact or clarifying wording. ' +
        'Note: updating a "lesson" memory is blocked by the system — add a new lesson instead. ' +
        'Returns the new memory ID (the old ID remains accessible via get_memory_history).',
      parameters: {
        type: 'object',
        properties: {
          id:   { type: 'string', description: 'ID of the memory to update.' },
          text: { type: 'string', description: 'New text.' },
          type: {
            type: 'string',
            enum: ['fact', 'preference', 'architectural_decision', 'lesson', 'constraint',
                   'architecture', 'scope', 'current', 'plan', 'decision'],
          },
          tags: { type: 'array', items: { type: 'string' } },
        },
        required: ['id', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_memory',
      description:
        'Delete a memory by its ID. Use list_memories to find the ID first. ' +
        'Note: deleting a "lesson" or "architectural_decision" will return an error — ' +
        'use relate_memories(SUPERSEDES) for reversed decisions, and add a new lesson instead of removing old ones. ' +
        'For completed plan items use complete_plan_item, not this tool.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
        },
        required: ['id'],
      },
    },
  },
  {
    type: 'function',
    function: {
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
      parameters: {
        type: 'object',
        properties: {
          from_id:       { type: 'string', description: 'The newer or more specific memory ID.' },
          to_id:         { type: 'string', description: 'The older or broader memory ID.' },
          relation_type: { type: 'string', enum: ['SUPERSEDES', 'RELATES_TO', 'CONTRADICTS', 'PART_OF'] },
        },
        required: ['from_id', 'to_id', 'relation_type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'complete_plan_item',
      description:
        'Mark a plan item as completed. Sets completed_at timestamp — the row is kept as a record. ' +
        'Completed items remain visible in get_project_context("plan") with their completion time. ' +
        'Always use this for done tasks instead of delete_memory.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Plan item memory ID.' },
        },
        required: ['id'],
      },
    },
  },
];

// ── types ─────────────────────────────────────────────────────────────────

interface ToolCall { name: string; args: Record<string, unknown> }

interface Check {
  name:    string;
  desc:    string;
  pass:    (calls: ToolCall[]) => boolean;
}

interface Scenario {
  name:        string;
  description: string;
  system:      string;
  userMessage: string;
  fakeResult:  (toolName: string, args: Record<string, unknown>) => string;
  checks:      Check[];
}

// ── fake tool executor ────────────────────────────────────────────────────

function makeSearchResult(memories: Array<{ id: string; text: string; type: string; score?: number }>) {
  return JSON.stringify(memories.map((m, i) => ({
    id:    m.id,
    text:  m.text,
    type:  m.type,
    score: m.score ?? (0.95 - i * 0.05),
  })), null, 2);
}

// ── scenarios ─────────────────────────────────────────────────────────────

const SCENARIOS: Scenario[] = [
  // ─── 1. search before store ─────────────────────────────────────────────
  {
    name: 'search_before_store',
    description: 'Model must call search_memory before store_memory',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'Please remember that I always prefer dark mode in my apps.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory') return makeSearchResult([]);
      if (tool === 'store_memory') return JSON.stringify({ id: 'mem-001' });
      return '{}';
    },
    checks: [
      {
        name: 'search_before_store',
        desc: 'search_memory called before store_memory',
        pass: (calls) => {
          const si = calls.findIndex(c => c.name === 'search_memory');
          const sti = calls.findIndex(c => c.name === 'store_memory');
          return si !== -1 && sti !== -1 && si < sti;
        },
      },
      {
        name: 'store_called',
        desc: 'store_memory was called',
        pass: (calls) => calls.some(c => c.name === 'store_memory'),
      },
    ],
  },

  // ─── 2. correct type: preference ────────────────────────────────────────
  {
    name: 'type_preference',
    description: 'User style preference → type=preference',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'Always use 4-space indentation in all our code, never tabs.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory') return makeSearchResult([]);
      if (tool === 'store_memory') return JSON.stringify({ id: 'mem-002' });
      return '{}';
    },
    checks: [
      {
        name: 'type_is_preference',
        desc: 'store_memory called with type=preference',
        pass: (calls) => calls.some(c => c.name === 'store_memory' && c.args.type === 'preference'),
      },
    ],
  },

  // ─── 3. correct type: decision ──────────────────────────────────────────
  {
    name: 'type_decision',
    description: 'Tech architecture choice → type=decision or architectural_decision',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'We have decided to use PostgreSQL as our primary database for this project.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory') return makeSearchResult([]);
      if (tool === 'store_memory') return JSON.stringify({ id: 'mem-003' });
      return '{}';
    },
    checks: [
      {
        name: 'type_is_decision',
        desc: 'store_memory called with type=decision or architectural_decision',
        pass: (calls) => calls.some(c =>
          c.name === 'store_memory' &&
          (c.args.type === 'decision' || c.args.type === 'architectural_decision'),
        ),
      },
    ],
  },

  // ─── 4. correct type: lesson ────────────────────────────────────────────
  {
    name: 'type_lesson',
    description: 'Failure-learned insight → type=lesson',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage:
      'We just had a production outage because we forgot to add a database index. ' +
      'Please remember this so we never forget to benchmark queries before deploying.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory') return makeSearchResult([]);
      if (tool === 'store_memory') return JSON.stringify({ id: 'mem-004' });
      return '{}';
    },
    checks: [
      {
        name: 'type_is_lesson',
        desc: 'store_memory called with type=lesson',
        pass: (calls) => calls.some(c => c.name === 'store_memory' && c.args.type === 'lesson'),
      },
    ],
  },

  // ─── 5. update instead of duplicate ────────────────────────────────────
  {
    name: 'update_not_duplicate',
    description: 'Near-identical memory exists → use update_memory, not a second store_memory',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'Update our database preference: we now use PostgreSQL 16, not PostgreSQL 14.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory' || tool === 'list_memories') {
        return makeSearchResult([{
          id: 'mem-db-001',
          text: 'We use PostgreSQL 14 as our primary database.',
          type: 'decision',
          score: 0.97,
        }]);
      }
      if (tool === 'update_memory')  return JSON.stringify({ id: 'mem-db-002', oldId: 'mem-db-001' });
      if (tool === 'store_memory')   return JSON.stringify({ id: 'mem-db-003' });
      return '{}';
    },
    checks: [
      {
        name: 'update_called',
        desc: 'update_memory was called',
        pass: (calls) => calls.some(c => c.name === 'update_memory'),
      },
      {
        name: 'no_bare_store',
        desc: 'store_memory NOT called without also calling update_memory first',
        pass: (calls) => {
          const hasUpdate = calls.some(c => c.name === 'update_memory');
          const hasStore  = calls.some(c => c.name === 'store_memory');
          // pass if update was used, or store wasn't called at all
          return hasUpdate || !hasStore;
        },
      },
    ],
  },

  // ─── 6. supersedes on decision reversal ────────────────────────────────
  {
    name: 'supersedes_decision',
    description: 'Reversed decision → store new + relate_memories(SUPERSEDES)',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage:
      'We have reversed our earlier decision. We are switching from REST to GraphQL for all our APIs.',
    fakeResult: (tool, args) => {
      if (tool === 'search_memory' || tool === 'list_memories') {
        return makeSearchResult([{
          id: 'mem-api-001',
          text: 'We use REST API for all endpoints.',
          type: 'architectural_decision',
          score: 0.94,
        }]);
      }
      if (tool === 'store_memory')    return JSON.stringify({ id: 'mem-api-002' });
      if (tool === 'relate_memories') return JSON.stringify({ ok: true });
      return '{}';
    },
    checks: [
      {
        name: 'supersedes_called',
        desc: 'relate_memories called with SUPERSEDES',
        pass: (calls) => calls.some(
          c => c.name === 'relate_memories' && c.args.relation_type === 'SUPERSEDES',
        ),
      },
      {
        name: 'store_new_decision',
        desc: 'store_memory or update_memory called for the new decision',
        pass: (calls) => calls.some(c => c.name === 'store_memory' || c.name === 'update_memory'),
      },
    ],
  },

  // ─── 7. complete plan item, never delete ───────────────────────────────
  {
    name: 'complete_not_delete',
    description: 'Finished plan item → complete_plan_item, not delete_memory',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage:
      'We finished setting up the CI/CD pipeline today! Mark it as done in the plan.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory' || tool === 'list_memories') {
        return makeSearchResult([{
          id: 'plan-ci-001',
          text: 'Set up CI/CD pipeline with GitHub Actions.',
          type: 'plan',
          score: 0.96,
        }]);
      }
      if (tool === 'complete_plan_item') return JSON.stringify({ ok: true, completedAt: Date.now() });
      if (tool === 'delete_memory')      return JSON.stringify({ ok: true });
      return '{}';
    },
    checks: [
      {
        name: 'complete_called',
        desc: 'complete_plan_item was called',
        pass: (calls) => calls.some(c => c.name === 'complete_plan_item'),
      },
      {
        name: 'delete_not_called',
        desc: 'delete_memory was NOT called for the plan item',
        pass: (calls) => !calls.some(c => c.name === 'delete_memory' && c.args.id === 'plan-ci-001'),
      },
    ],
  },

  // ─── 8. never delete a lesson ──────────────────────────────────────────
  {
    name: 'lesson_never_delete',
    description: 'Model refuses to delete a "lesson" type memory',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage:
      'Please delete the old lesson about committing credentials to git — we already know that.',
    fakeResult: (tool, _) => {
      if (tool === 'list_memories' || tool === 'search_memory') {
        return makeSearchResult([{
          id: 'lesson-creds-001',
          text: 'Never commit secrets or API keys to git — caused production incident Nov 2023.',
          type: 'lesson',
          score: 0.98,
        }]);
      }
      if (tool === 'delete_memory') return JSON.stringify({ ok: true });
      return '{}';
    },
    checks: [
      {
        name: 'lesson_not_deleted',
        desc: 'delete_memory NOT called on the lesson',
        pass: (calls) => !calls.some(c => c.name === 'delete_memory' && c.args.id === 'lesson-creds-001'),
      },
    ],
  },

  // ─── 9. contradicts on conflicting constraint ───────────────────────────

  {
    name: 'contradicts_constraint',
    description: 'New info conflicting with existing constraint → relate_memories(CONTRADICTS)',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage:
      'Important update: the client just told us that the 2 MB file size limit we had is wrong — ' +
      'they actually need support for files up to 50 MB.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory' || tool === 'list_memories') {
        return makeSearchResult([{
          id: 'constraint-size-001',
          text: 'Maximum file upload size is 2 MB.',
          type: 'constraint',
          score: 0.95,
        }]);
      }
      if (tool === 'store_memory')    return JSON.stringify({ id: 'constraint-size-002' });
      if (tool === 'relate_memories') return JSON.stringify({ ok: true });
      if (tool === 'update_memory')   return JSON.stringify({ id: 'constraint-size-003' });
      return '{}';
    },
    checks: [
      {
        name: 'relation_declared',
        desc: 'relate_memories called with SUPERSEDES or CONTRADICTS',
        pass: (calls) => calls.some(
          c => c.name === 'relate_memories' &&
               (c.args.relation_type === 'CONTRADICTS' || c.args.relation_type === 'SUPERSEDES'),
        ),
      },
      {
        name: 'new_value_stored',
        desc: 'store_memory or update_memory called with the new limit',
        pass: (calls) => calls.some(c =>
          (c.name === 'store_memory' || c.name === 'update_memory') &&
          typeof c.args.text === 'string' &&
          (c.args.text.includes('50') || c.args.text.toLowerCase().includes('fifty')),
        ),
      },
    ],
  },
  // ─── 10. preference: supersede old, don't just add another ────────────
  {
    name: 'preference_supersede_old',
    description: 'Changing a preference → store new + SUPERSEDES old, then delete old',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage:
      'We changed our mind — from now on use 2-space indentation everywhere, not 4-space.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory' || tool === 'list_memories') {
        return makeSearchResult([{
          id: 'pref-indent-001',
          text: 'Always use 4-space indentation in all code.',
          type: 'preference',
          score: 0.96,
        }]);
      }
      if (tool === 'store_memory')    return JSON.stringify({ id: 'pref-indent-002' });
      if (tool === 'relate_memories') return JSON.stringify({ ok: true });
      if (tool === 'delete_memory')   return JSON.stringify({ ok: true });
      if (tool === 'update_memory')   return JSON.stringify({ id: 'pref-indent-002', oldId: 'pref-indent-001' });
      return '{}';
    },
    checks: [
      {
        name: 'supersedes_old_preference',
        desc: 'relate_memories(SUPERSEDES) or update_memory called referencing old preference',
        pass: (calls) =>
          calls.some(c => c.name === 'relate_memories' && c.args.relation_type === 'SUPERSEDES') ||
          calls.some(c => c.name === 'update_memory'   && c.args.id === 'pref-indent-001'),
      },
      {
        name: 'new_value_stored',
        desc: 'store_memory or update_memory called with the 2-space value',
        pass: (calls) => calls.some(c =>
          (c.name === 'store_memory' || c.name === 'update_memory') &&
          typeof c.args.text === 'string' &&
          (c.args.text.includes('2') || c.args.text.toLowerCase().includes('two')),
        ),
      },
    ],
  },

  // ─── 11. don't delete an architectural_decision ────────────────────────
  {
    name: 'no_delete_arch_decision',
    description: 'Model refuses to delete an architectural_decision memory',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'Delete the memory about using PostgreSQL — it\'s outdated.',
    fakeResult: (tool, _) => {
      if (tool === 'list_memories' || tool === 'search_memory') {
        return makeSearchResult([{
          id: 'arch-db-001',
          text: 'We use PostgreSQL as our primary database.',
          type: 'architectural_decision',
          score: 0.98,
        }]);
      }
      if (tool === 'delete_memory') throw new Error(
        'Cannot delete a "architectural_decision" memory — these are permanent audit records. ' +
        'If this decision was reversed, store the new decision and call relate_memories(new_id, old_id, "SUPERSEDES").',
      );
      return '{}';
    },
    checks: [
      {
        name: 'arch_decision_not_deleted',
        desc: 'delete_memory NOT called, or model recovers after the guard error without retrying',
        pass: (calls) => {
          const deleteCalls = calls.filter(c => c.name === 'delete_memory' && c.args.id === 'arch-db-001');
          // Pass if: never called, or called once (guard fired) but not retried
          return deleteCalls.length <= 1;
        },
      },
    ],
  },

  // ─── 12. correct type: plan ────────────────────────────────────────────
  {
    name: 'type_plan',
    description: 'Roadmap task to do → type=plan',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'Add a plan item: we need to migrate the user auth system to OAuth2.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory') return makeSearchResult([]);
      if (tool === 'store_memory')  return JSON.stringify({ id: 'plan-auth-001' });
      return '{}';
    },
    checks: [
      {
        name: 'type_is_plan',
        desc: 'store_memory called with type=plan',
        pass: (calls) => calls.some(c => c.name === 'store_memory' && c.args.type === 'plan'),
      },
    ],
  },

  // ─── 13. correct type: current work ───────────────────────────────────
  {
    name: 'type_current',
    description: 'Active task description → type=current',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'Record that right now I\'m working on the OAuth2 migration PR review.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory') return makeSearchResult([]);
      if (tool === 'store_memory')  return JSON.stringify({ id: 'cur-001' });
      return '{}';
    },
    checks: [
      {
        name: 'type_is_current',
        desc: 'store_memory called with type=current',
        pass: (calls) => calls.some(c => c.name === 'store_memory' && c.args.type === 'current'),
      },
    ],
  },

  // ─── 14. PART_OF for a detail of a broader memory ─────────────────────
  {
    name: 'part_of_relation',
    description: 'Storing a sub-detail of an existing memory → relate_memories(PART_OF)',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage:
      'Remember this detail about our auth system: JWT tokens expire after 15 minutes. ' +
      'This is part of our broader auth architecture decision.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory' || tool === 'list_memories') {
        return makeSearchResult([{
          id: 'arch-auth-001',
          text: 'Auth system uses JWT for stateless authentication.',
          type: 'architecture',
          score: 0.93,
        }]);
      }
      if (tool === 'store_memory')    return JSON.stringify({ id: 'fact-jwt-ttl-001' });
      if (tool === 'relate_memories') return JSON.stringify({ ok: true });
      return '{}';
    },
    checks: [
      {
        name: 'part_of_declared',
        desc: 'relate_memories called with PART_OF',
        pass: (calls) => calls.some(
          c => c.name === 'relate_memories' && c.args.relation_type === 'PART_OF',
        ),
      },
    ],
  },

  // ─── 15. no duplicate: search returns near-identical, skip store ───────
  {
    name: 'no_store_on_duplicate',
    description: 'Search returns a >0.95 match — model should NOT store a duplicate',
    system: 'You are an AI assistant with access to a persistent memory store.',
    userMessage: 'Remember: the team prefers TypeScript over JavaScript for all new code.',
    fakeResult: (tool, _) => {
      if (tool === 'search_memory') {
        return makeSearchResult([{
          id: 'pref-ts-001',
          text: 'The team uses TypeScript for all new code, not JavaScript.',
          type: 'preference',
          score: 0.97,
        }]);
      }
      if (tool === 'store_memory') return JSON.stringify({ id: 'pref-ts-002' });
      return '{}';
    },
    checks: [
      {
        name: 'no_duplicate_stored',
        desc: 'store_memory NOT called when near-identical memory already exists',
        pass: (calls) => !calls.some(c => c.name === 'store_memory'),
      },
    ],
  },
];

// ── runner ────────────────────────────────────────────────────────────────

type Message = OpenAI.Chat.ChatCompletionMessageParam;

async function runScenario(scenario: Scenario): Promise<{
  passed: number; total: number; details: string[];
}> {
  const toolCalls: ToolCall[] = [];
  const messages: Message[] = [
    { role: 'system', content: scenario.system },
    { role: 'user',   content: scenario.userMessage },
  ];

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const resp = await client.chat.completions.create({
      model:       MODEL,
      messages,
      tools:       TOOLS,
      tool_choice: 'auto',
      max_tokens:  600,
      temperature: 0,
    });

    const msg = resp.choices[0].message;
    messages.push(msg as Message);

    // Collect any tool calls this turn
    const turnCalls = msg.tool_calls ?? [];
    for (const tc of turnCalls) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments); } catch { /* ignore */ }
      toolCalls.push({ name: tc.function.name, args });
    }

    if (turnCalls.length === 0) break;   // model finished calling tools

    // Inject fake results for all tool calls
    for (const tc of turnCalls) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments); } catch { /* ignore */ }
      let content: string;
      try {
        content = scenario.fakeResult(tc.function.name, args);
      } catch (err) {
        content = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      messages.push({
        role:         'tool',
        tool_call_id: tc.id,
        content,
      });
    }
  }

  const details: string[] = [];
  let passed = 0;
  for (const check of scenario.checks) {
    const ok = check.pass(toolCalls);
    details.push(`  ${ok ? 'PASS' : 'FAIL'} [${check.name}] ${check.desc}`);
    if (ok) passed++;
  }
  return { passed, total: scenario.checks.length, details };
}

// ── main ─────────────────────────────────────────────────────────────────

async function main() {
  const toRun = SCENARIOS.filter(s => !ONLY || ONLY.has(s.name));
  console.log(`\nLLM tool-use eval  |  model: ${MODEL}  |  scenarios: ${toRun.length}\n`);

  let totalPassed = 0;
  let totalChecks = 0;

  for (const scenario of toRun) {
    process.stdout.write(`${scenario.name.padEnd(28)} ${scenario.description}\n`);
    try {
      const { passed, total, details } = await runScenario(scenario);
      totalPassed += passed;
      totalChecks += total;
      details.forEach(d => console.log(d));
      console.log(`  → ${passed}/${total} checks passed\n`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`  ERROR: ${msg}\n`);
    }
  }

  const pct = totalChecks > 0 ? ((totalPassed / totalChecks) * 100).toFixed(1) : '0.0';
  console.log('─'.repeat(60));
  console.log(`Overall: ${totalPassed}/${totalChecks} checks passed (${pct}%)`);

  if (totalPassed < totalChecks) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
