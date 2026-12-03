/**
 * Demo project seed — covers every memory type and visual state in the Project tab.
 *
 * Loaded via the "Load demo project" button in the Project tab empty state.
 * Uses empty vectors (fine for display; demo memories aren't semantically searched).
 */

import {
  dbCreateProject,
  dbSaveMemory,
  dbCompletePlanItem,
  dbRelateMemories,
  dbGetProjectContext,
} from './storage';

export const DEMO_PROJECT_ID = 'nexus-api-demo';

function uid(): string {
  return 'demo-' + Math.random().toString(36).slice(2, 10);
}

export async function isDemoLoaded(): Promise<boolean> {
  try {
    const ctx = await dbGetProjectContext(DEMO_PROJECT_ID);
    return ctx.items.length > 0;
  } catch {
    return false;
  }
}

export async function loadDemoProject(): Promise<void> {
  await dbCreateProject(DEMO_PROJECT_ID, 'Nexus API (demo)');

  // ── current ───────────────────────────────────────────────────────────────
  await dbSaveMemory(
    uid(),
    'Building user auth module — JWT middleware + login/refresh endpoints.',
    [],
    ['auth'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'current' },
  );

  // ── plan items ────────────────────────────────────────────────────────────
  const plans: { text: string; done: boolean }[] = [
    { text: 'Add rate limiting middleware (300 req/hr free, 1200 pro)',   done: false },
    { text: 'Write OpenAPI spec for all public endpoints',                done: false },
    { text: 'Set up CI pipeline with GitHub Actions + coverage gate',    done: false },
    { text: 'Design database schema (users, subscriptions, uploads)',     done: true  },
    { text: 'Choose authentication strategy',                             done: true  },
  ];
  for (const p of plans) {
    const id = uid();
    await dbSaveMemory(id, p.text, [], [], { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'plan' });
    if (p.done) await dbCompletePlanItem(id);
  }

  // ── decisions — includes one superseded pair ───────────────────────────────
  const oldAuthId = uid();
  await dbSaveMemory(
    oldAuthId,
    'Use session cookies for auth — simpler server-side state management.',
    [], ['auth'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'decision' },
  );
  const newAuthId = uid();
  await dbSaveMemory(
    newAuthId,
    'Use JWT for auth — stateless tokens, works with mobile clients and horizontal scaling. TTL 55 min (compliance window).',
    [], ['auth', 'jwt'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'decision' },
  );
  await dbRelateMemories(newAuthId, oldAuthId, 'SUPERSEDES', 'demo');

  await dbSaveMemory(
    uid(),
    'Use PostgreSQL — user/subscription data is relational with complex joins; ACID required.',
    [], ['database'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'decision' },
  );

  await dbSaveMemory(
    uid(),
    'URL-path versioning with /nx/v{N}/ prefix — brand mandate, not /api/. First version: /nx/v1/.',
    [], ['api', 'versioning'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'decision' },
  );

  // ── architecture ──────────────────────────────────────────────────────────
  await dbSaveMemory(
    uid(),
    'API: Express.js on Node 20, 2 replicas on Fly.io. Worker: BullMQ on Redis for async jobs. Admin: Next.js dashboard, separate Fly app. Monorepo — all services in /packages/.',
    [], ['infra'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'architecture' },
  );

  // ── scope — two-column format (parsed by renderScopeContent) ──────────────
  await dbSaveMemory(
    uid(),
    '+User authentication (JWT)\n+File uploads (PDF, PNG only, max 7 MB)\n+REST API v1 (/nx/v1/)\n+Rate limiting (free / pro tiers)\n+Admin dashboard (read-only)\n-GraphQL API\n-Mobile native app\n-Team / multi-org features\n-Real-time WebSockets\n-Video file storage',
    [], ['mvp'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'scope' },
  );

  // ── lessons ───────────────────────────────────────────────────────────────
  await dbSaveMemory(
    uid(),
    'Avoid N+1 queries in list endpoints — always use a single JOIN or DataLoader batching. Found in /users endpoint during load test.',
    [], ['performance', 'database'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'lesson' },
  );
  await dbSaveMemory(
    uid(),
    'Check Content-Length header before streaming uploads. Skipping this caused OOM on a 50 MB test file in staging.',
    [], ['uploads', 'reliability'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'lesson' },
  );

  // ── constraints ───────────────────────────────────────────────────────────
  await dbSaveMemory(
    uid(),
    'Stay under 2 req/s per IP to the CDN origin — free tier hard limit. Burst protection already in rate-limit middleware.',
    [], ['cdn', 'rate-limit'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'constraint' },
  );
  await dbSaveMemory(
    uid(),
    'No video file storage — GDPR liability for stored video content. AV scanner also times out on files > 7 MB.',
    [], ['legal', 'uploads'],
    { projectId: DEMO_PROJECT_ID, agent: 'demo', type: 'constraint' },
  );
}
