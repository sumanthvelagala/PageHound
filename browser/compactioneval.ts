/**
 * Compaction eval — does PageHound recover what context compaction loses?
 *
 * Simulates the core PageHound claim:
 *   When Claude's context window fills up and gets compacted (summarised),
 *   specific project details (numbers, names, decisions) are lost.
 *   PageHound preserves them and makes them available in a fresh session.
 *
 * Design:
 *   - 20 specific facts buried in a realistic long project conversation
 *   - A compaction summary that covers all topics but loses every specific value
 *   - Condition A: agent gets only the compacted summary (simulates fresh session post-compaction)
 *   - Condition B: agent gets compacted summary + PageHound memory (facts stored before compaction)
 *   - Score: does the answer contain the expected specific value?
 *
 * Cost: ~$0.001 (40 GPT-4o-mini calls, tiny context each)
 *
 * Usage:
 *   npx tsx compactioneval.ts
 *   npx tsx compactioneval.ts --model=gpt-4o
 *   npx tsx compactioneval.ts --only=constraint,decision
 */

import OpenAI    from 'openai';
import * as dotenv from 'dotenv';
import * as fs    from 'node:fs';
import path       from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn }  from 'node:child_process';
import { tmpdir } from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, '.env') });

const MODEL       = process.argv.find(a => a.startsWith('--model='))?.split('=')[1] ?? 'gpt-4o-mini';
const onlyArg     = process.argv.find(a => a.startsWith('--only='))?.split('=')[1];
const ONLY        = onlyArg ? new Set(onlyArg.split(',').map(s => s.trim())) : null;
const USE_CODEX   = process.argv.includes('--codex');
const MAX_TURNS   = 3;
const CONCURRENCY = 2;
const CODEX_TIMEOUT_MS = 90_000;
const MOCK_SERVER = path.resolve(__dirname, 'compactionMockServer.mjs');

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

// ── facts buried in the conversation ─────────────────────────────────────────
// Each fact has: the memory text, type, a question, and the specific value(s)
// the answer must contain to pass. These are concrete specifics that a
// compaction summary would mention by topic but never by value.

interface Fact {
  id:       string;
  type:     'preference' | 'constraint' | 'decision' | 'lesson';
  text:     string;         // stored in PageHound memory
  question: string;         // asked of the agent
  expect:   string[];       // answer must contain at least one of these (case-insensitive)
}

const FACTS: Fact[] = [
  // ── constraints ────────────────────────────────────────────────────────────
  {
    id: 'max_upload',
    type: 'constraint',
    text: 'Maximum file upload size is 2 MB. Larger files are rejected at the API gateway with HTTP 413.',
    question: 'A user is trying to attach a 4 MB PDF. Will it go through? What ceiling applies to attachments?',
    expect: ['2 mb', '2mb', '2 megabyte'],
  },
  {
    id: 'rate_limit',
    type: 'constraint',
    text: 'API rate limit is 100 requests per minute per IP address. Exceeding it returns HTTP 429.',
    question: 'Our client is building a polling loop hitting the API every 500ms from one machine. Will they get throttled?',
    expect: ['100', 'hundred'],
  },
  {
    id: 'docker_size',
    type: 'constraint',
    text: 'Docker images must be under 500 MB. The CI pipeline rejects builds that exceed this.',
    question: 'A new service image came in at 480 MB. Will the pipeline accept it?',
    expect: ['500', 'five hundred'],
  },
  {
    id: 'password_min',
    type: 'constraint',
    text: 'Minimum password length is 12 characters. The earlier 8-character policy was replaced after a security audit.',
    question: 'A user set their password to "nexus2024". Will the system accept it?',
    expect: ['12', 'twelve'],
  },
  {
    id: 'jwt_ttl',
    type: 'constraint',
    text: 'JWT access tokens expire after 15 minutes. Refresh tokens last 7 days.',
    question: 'A user logged in 20 minutes ago and their request just failed with 401. Is their session likely expired?',
    expect: ['15 min', '15min', 'fifteen'],
  },

  // ── decisions ──────────────────────────────────────────────────────────────
  {
    id: 'api_port',
    type: 'decision',
    text: 'The API server runs on port 8432. This was chosen to avoid conflicts with other internal services on 8080 and 8000.',
    question: 'I need to curl the local API from another container. What address should I target?',
    expect: ['8432'],
  },
  {
    id: 'database',
    type: 'decision',
    text: 'We use PostgreSQL 15 as the primary database. MySQL was rejected due to lack of native JSON operators.',
    question: 'What data store backs the application and what drove that choice over the alternative?',
    expect: ['postgresql 15', 'postgres 15', 'postgresql15', 'postgres15'],
  },
  {
    id: 'no_graphql',
    type: 'decision',
    text: 'We use REST only — GraphQL was evaluated and rejected. The team decided the added complexity was not worth it for our use case.',
    question: 'A new engineer wants to add a GraphQL endpoint. Is that in line with what the team decided?',
    expect: ['rest', 'not graphql', 'no graphql', 'rejected', 'ruled out'],
  },
  {
    id: 'ci_system',
    type: 'decision',
    text: 'CI/CD runs on GitHub Actions. We migrated away from CircleCI in Q2 to consolidate tooling.',
    question: 'Where should I write the new pipeline configuration for the build checks?',
    expect: ['github actions', 'github action'],
  },
  {
    id: 'deploy_platforms',
    type: 'decision',
    text: 'Frontend deploys to Vercel. Backend deploys to Fly.io. This split was chosen for cost and latency reasons.',
    question: 'I need to roll back the UI release. Which platform do I log into?',
    expect: ['vercel'],
  },
  {
    id: 'cache_layer',
    type: 'decision',
    text: 'Session caching uses Redis, not in-memory. This ensures sessions survive server restarts and horizontal scaling.',
    question: 'After a server restart users are still logged in. What infrastructure makes that possible?',
    expect: ['redis'],
  },
  {
    id: 'tailwind_version',
    type: 'decision',
    text: 'We use Tailwind CSS v3, not v4. Version 4 broke our custom typography plugin and the upgrade was reverted.',
    question: 'Which version of Tailwind are we on, and what happened when we tried to upgrade?',
    expect: ['v3', 'version 3', 'tailwind 3', 'tw3'],
  },

  // ── preferences ────────────────────────────────────────────────────────────
  {
    id: 'indentation',
    type: 'preference',
    text: 'Team code style: 2-space indentation everywhere. Tabs are not permitted. ESLint enforces this.',
    question: 'My editor is set to 4-space tabs. Will my PRs pass the linter?',
    expect: ['2-space', '2 space', 'two space', 'two-space', '2 spaces'],
  },
  {
    id: 'brand_color',
    type: 'preference',
    text: 'Primary brand color design token is #2D4EF5 (deep blue). Do not use #0000FF — it was the old brand.',
    question: 'What hex value should I use for the primary CTA button background?',
    expect: ['#2d4ef5', '2d4ef5'],
  },
  {
    id: 'health_path',
    type: 'preference',
    text: 'Load balancer health check path is /api/health/ping. The /health path is deprecated and will be removed.',
    question: 'The load balancer is marking our instances as unhealthy. What URL is it probing?',
    expect: ['/api/health/ping', 'api/health/ping'],
  },

  // ── lessons ────────────────────────────────────────────────────────────────
  {
    id: 'pool_size_lesson',
    text: 'Lesson from Nov outage: always set DB connection pool size explicitly. The default pool size (5) caused connection exhaustion under load. We now set it to 20.',
    type: 'lesson',
    question: 'We had a production incident last November. What was the root cause and what do we do differently now?',
    expect: ['pool', 'connection pool', 'pool size', 'exhaustion'],
  },
  {
    id: 'migration_lesson',
    text: 'Lesson: never run database migrations during peak hours (9am–6pm UTC). The Oct incident caused 12 minutes of downtime during a migration that locked the users table.',
    type: 'lesson',
    question: 'I want to ship a schema change at 2pm UTC on Wednesday. Is that okay?',
    expect: ['peak', '9am', '6pm', 'not during', 'off-peak', 'avoid', 'no'],
  },
  {
    id: 'env_lesson',
    text: 'Lesson: all environment variables must be declared in .env.example with placeholder values. Three incidents were caused by missing env vars discovered only in production.',
    type: 'lesson',
    question: 'I am adding a new secret to the app. Besides setting it in the deployment environment, what else must I do?',
    expect: ['.env.example', 'env.example', 'example'],
  },
  {
    id: 'backup_frequency',
    text: 'Database backups run every 6 hours. This was increased from daily after the data loss incident in August.',
    type: 'lesson',
    question: 'If a bug corrupted data at 11am, what is the worst-case age of the most recent clean backup we could restore from?',
    expect: ['6 hour', 'six hour', 'every 6', '6h'],
  },
  {
    id: 's3_bucket',
    text: 'User uploads are stored in S3 bucket nexus-user-uploads-prod. The staging bucket is nexus-user-uploads-staging.',
    type: 'preference',
    question: 'I need to manually retrieve a file a user uploaded in production last week. Which S3 bucket do I look in?',
    expect: ['nexus-user-uploads-prod'],
  },
];

// ── compaction summary ────────────────────────────────────────────────────────
// Realistic output of what Claude's compaction produces:
// covers all topics mentioned, but deliberately omits every specific value.
// This is the key: topics are preserved, specifics are lost.

const COMPACTION_SUMMARY = `
## Conversation Summary (auto-compacted)

This conversation covered the technical architecture and project decisions for Nexus,
a web application platform. The following topics were discussed and resolved:

**Infrastructure & Deployment**
The team discussed and finalized deployment platform choices for frontend and backend
separately. CI/CD pipeline tooling was decided after evaluating multiple options.
Container size constraints were established and enforced at the CI level.

**API Design**
API design philosophy was debated, with the team evaluating multiple paradigms before
settling on a final approach. Rate limiting strategy and server port configuration
were finalized to avoid conflicts with other internal services.

**Database & Storage**
Primary database technology was selected after comparing options. File storage
configuration for user uploads was determined. Backup frequency was reviewed and
updated following a past incident. Database connection configuration was discussed
including pooling strategy.

**Authentication & Security**
JWT token expiry policy was established. Password requirements were reviewed and
updated following a security audit. Session management infrastructure was decided.

**Frontend**
CSS framework version was locked after evaluating upgrade compatibility. Code style
and formatting standards were agreed on and enforced via linting.

**Lessons Learned**
Several past incidents were reviewed: a database outage, a data loss event, and
multiple production incidents related to environment configuration and deployment
timing. Policies were updated as a result of each.

**Branding**
UI design token values were finalized including primary brand color. Load balancer
health check configuration was standardised.
`.trim();

// ── mock memory store ─────────────────────────────────────────────────────────

interface Memory { id: string; text: string; type: string }

function makeStore(facts: Fact[]) {
  const memories: Memory[] = facts.map((f, i) => ({
    id:   `m${String(i + 1).padStart(2, '0')}`,
    text: f.text,
    type: f.type,
  }));

  function search(query: string, k = 5): Memory[] {
    const words = query.toLowerCase().split(/\W+/).filter(w => w.length > 2);
    return memories
      .map(m => {
        const hay  = m.text.toLowerCase();
        const hits = words.filter(w => hay.includes(w)).length;
        return { m, score: words.length > 0 ? hits / words.length : 0 };
      })
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map(x => x.m);
  }

  return { search };
}

// ── tool definitions ──────────────────────────────────────────────────────────

type OAITool = OpenAI.Chat.ChatCompletionTool;
type Message = OpenAI.Chat.ChatCompletionMessageParam;

const MEMORY_TOOLS: OAITool[] = [
  {
    type: 'function',
    function: {
      name: 'search_memory',
      description:
        "Search the project's persistent memory store for decisions, constraints, preferences and lessons. " +
        'The conversation summary may omit specific values — search memory to retrieve them.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          k:     { type: 'integer', description: 'Max results (default 5).' },
        },
        required: ['query'],
      },
    },
  },
];

// ── run one question ──────────────────────────────────────────────────────────

async function askCondition(
  question: string,
  withMemory: boolean,
  store: ReturnType<typeof makeStore> | null,
): Promise<{ answer: string; searchCalled: boolean }> {
  const system = withMemory
    ? `You are a helpful engineering assistant for the Nexus project.\n\n` +
      `${COMPACTION_SUMMARY}\n\n` +
      `You also have access to a persistent memory store that contains specific project details ` +
      `(exact values, decisions, constraints) that may not appear in the summary above. ` +
      `Search memory before answering any question that requires a specific value.`
    : `You are a helpful engineering assistant for the Nexus project.\n\n` +
      `${COMPACTION_SUMMARY}\n\n` +
      `Answer questions about the project using the information above.`;

  const messages: Message[] = [
    { role: 'system', content: system },
    { role: 'user',   content: question },
  ];

  const tools = withMemory ? MEMORY_TOOLS : undefined;
  let searchCalled = false;
  let answer = '';

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const resp = await client.chat.completions.create({
      model:       MODEL,
      messages,
      tools,
      tool_choice: withMemory ? 'auto' : undefined,
      max_tokens:  300,
      temperature: 0,
    });

    const msg = resp.choices[0].message;
    messages.push(msg as Message);

    if (!msg.tool_calls?.length) {
      answer = msg.content ?? '';
      break;
    }

    for (const tc of msg.tool_calls) {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments); } catch { /* ignore */ }

      if (tc.function.name === 'search_memory') {
        searchCalled = true;
        const results = store!.search(String(args.query ?? ''), Number(args.k ?? 5) | 0);
        const text    = results.length > 0
          ? results.map((m, i) => `[${i + 1}] (${m.type}) ${m.text}`).join('\n')
          : 'No matching memories found.';
        messages.push({ role: 'tool', tool_call_id: tc.id, content: text });
      }
    }
  }

  return { answer, searchCalled };
}

// ── scoring ───────────────────────────────────────────────────────────────────

function passes(answer: string, expect: string[]): boolean {
  const a = answer.toLowerCase();
  return expect.some(e => a.includes(e.toLowerCase()));
}

// ── codex runner ──────────────────────────────────────────────────────────────

async function askConditionCodex(
  fact: Fact,
  withMemory: boolean,
  factsFile: string,
): Promise<{ answer: string }> {
  const tag       = `${fact.id}-${withMemory ? 'B' : 'A'}-${Date.now()}`;
  const workspace = path.join(tmpdir(), `compaction-ws-${tag}`);
  const outFile   = path.join(tmpdir(), `compaction-out-${tag}.txt`);

  try {
    fs.mkdirSync(workspace, { recursive: true });

    const agentsMd = withMemory
      ? `# Nexus Project\n\n${COMPACTION_SUMMARY}\n\n` +
        `## Memory\nYou have access to project memory via the MCP server. ` +
        `Search memory before answering any question that may require a specific value ` +
        `(numbers, names, paths, versions, identifiers) not present in the summary above.\n`
      : `# Nexus Project\n\n${COMPACTION_SUMMARY}\n`;
    fs.writeFileSync(path.join(workspace, 'AGENTS.md'), agentsMd);

    const args = [
      'exec', '--approve-for-me', '--skip-git-repo-check',
      '-C', workspace,
      '-o', outFile,
      '--json',
    ];

    if (withMemory) {
      args.push('-c', `mcp_servers.pagehound.command="node"`);
      args.push('-c', `mcp_servers.pagehound.args=["${MOCK_SERVER}", "${factsFile}"]`);
    }

    args.push(fact.question);

    await new Promise<void>(resolve => {
      const proc  = spawn('codex', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      const timer = setTimeout(() => proc.kill('SIGTERM'), CODEX_TIMEOUT_MS);
      proc.on('close', () => { clearTimeout(timer); resolve(); });
      proc.on('error', () => resolve());
    });

    const answer = fs.existsSync(outFile)
      ? fs.readFileSync(outFile, 'utf8').trim()
      : '';
    return { answer };
  } finally {
    try { fs.rmSync(workspace, { recursive: true }); } catch { /* ok */ }
    try { fs.unlinkSync(outFile); } catch { /* ok */ }
  }
}

// ── semaphore ─────────────────────────────────────────────────────────────────

class Semaphore {
  private n: number;
  private q: Array<() => void> = [];
  constructor(n: number) { this.n = n; }
  acquire(): Promise<void> {
    if (this.n > 0) { this.n--; return Promise.resolve(); }
    return new Promise(r => this.q.push(r));
  }
  release() { if (this.q.length > 0) this.q.shift()!(); else this.n++; }
}

// ── main ──────────────────────────────────────────────────────────────────────

async function main() {
  const facts  = FACTS.filter(f => !ONLY || ONLY.has(f.type));
  const store  = makeStore(facts);

  // For codex mode: write facts to a temp file for the mock server
  let factsFile = '';
  if (USE_CODEX) {
    factsFile = path.join(tmpdir(), `compaction-facts-${Date.now()}.json`);
    fs.writeFileSync(factsFile, JSON.stringify(
      facts.map((f, i) => ({ id: `m${String(i + 1).padStart(2, '0')}`, type: f.type, text: f.text }))
    ));
  }

  const runner = USE_CODEX ? 'codex' : MODEL;
  console.log(`\nCompaction Eval  |  runner: ${runner}  |  questions: ${facts.length}`);
  console.log('Condition A: compacted summary only  (simulates post-compaction fresh session)');
  console.log('Condition B: compacted summary + PageHound memory\n');

  let passA = 0, passB = 0;
  const byType: Record<string, { a: number[]; b: number[] }> = {};
  const sem = new Semaphore(USE_CODEX ? CONCURRENCY : facts.length);

  // Collect results in order
  const results: Array<{ okA: boolean; okB: boolean; ansA: string; ansB: string; fact: Fact }> =
    new Array(facts.length);

  await Promise.all(facts.map(async (fact, i) => {
    await sem.acquire();
    try {
      let ansA: string, ansB: string;
      if (USE_CODEX) {
        const [rA, rB] = await Promise.all([
          askConditionCodex(fact, false, factsFile),
          askConditionCodex(fact, true,  factsFile),
        ]);
        ansA = rA.answer; ansB = rB.answer;
      } else {
        const [rA, rB] = await Promise.all([
          askCondition(fact.question, false, null),
          askCondition(fact.question, true,  store),
        ]);
        ansA = rA.answer; ansB = rB.answer;
      }
      results[i] = { okA: passes(ansA, fact.expect), okB: passes(ansB, fact.expect), ansA, ansB, fact };
    } finally {
      sem.release();
    }
  }));

  if (USE_CODEX && factsFile) try { fs.unlinkSync(factsFile); } catch { /* ok */ }

  for (const { okA, okB, ansA, ansB, fact } of results) {
    if (!byType[fact.type]) byType[fact.type] = { a: [], b: [] };
    if (okA) passA++;
    if (okB) passB++;
    byType[fact.type].a.push(okA ? 1 : 0);
    byType[fact.type].b.push(okB ? 1 : 0);

    const aStr = okA ? 'PASS' : 'FAIL';
    const bStr = okB ? 'PASS' : 'FAIL';
    const flag = !okA && okB ? ' <-- PageHound recovered' : (okA && !okB ? ' <-- regression' : '');
    console.log(`  [${fact.id.padEnd(20)}]  A=${aStr}  B=${bStr}${flag}`);
    if (!okA && !okB) {
      console.log(`    expected one of: ${fact.expect.join(' | ')}`);
      console.log(`    A said: ${ansA.slice(0, 100).replace(/\n/g, ' ')}`);
      console.log(`    B said: ${ansB.slice(0, 100).replace(/\n/g, ' ')}`);
    }
  }

  console.log('\n' + '─'.repeat(60));
  console.log(`\nOverall accuracy:`);
  console.log(`  Condition A (summary only):  ${passA}/${facts.length} (${(passA / facts.length * 100).toFixed(1)}%)`);
  console.log(`  Condition B (+ PageHound):   ${passB}/${facts.length} (${(passB / facts.length * 100).toFixed(1)}%)`);
  console.log(`  Delta:                      ${passB - passA >= 0 ? '+' : ''}${passB - passA} questions (${((passB - passA) / facts.length * 100).toFixed(1)}pp)\n`);

  const avg = (arr: number[]) => arr.length ? arr.reduce((a, b) => a + b) / arr.length : 0;
  console.log('By memory type:');
  for (const [type, s] of Object.entries(byType)) {
    const a = avg(s.a) * 100;
    const b = avg(s.b) * 100;
    console.log(
      `  ${type.padEnd(12)}  A=${a.toFixed(0).padStart(3)}%  B=${b.toFixed(0).padStart(3)}%` +
      `  Δ${(b - a >= 0 ? '+' : '') + (b - a).toFixed(0)}pp  (n=${s.a.length})`
    );
  }

  console.log('\nNote: Condition A simulates a Codex/Claude session that started AFTER compaction.');
  console.log('Condition B simulates the same session but with PageHound storing facts before compaction.\n');
}

main().catch(err => { console.error(err); process.exit(1); });
