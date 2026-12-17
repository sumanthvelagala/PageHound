/**
 * composite/d2-recall.ts — D2: Factual Recall (LongMemEval-inspired)
 *
 * Tests memory DENSITY and PRECISION: many facts stored in one build session,
 * one specific fact retrieved later. Failure modes are different from D3:
 *   • agent stores too coarsely (loses the exact value)
 *   • agent retrieves the wrong fact from a similar-looking set
 *   • facts from different contexts bleed into each other
 *
 * 12 scenarios across 4 sub-types:
 *
 *   A. Person-keyed facts     (3) — N people with different attributes; ask about one
 *   B. Temporal sequence      (3) — events with dates/ordering; ask about a specific point
 *   C. Cross-context bleed    (3) — two similar projects with different values; ask about one
 *   D. Composite retrieval    (3) — answer requires combining two stored facts
 *
 * All values are unguessable: fake names, opaque ticket IDs, non-obvious numbers.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Scenario } from './types.js';

// ── A: Person-keyed facts ─────────────────────────────────────────────────────
// A team roster with specific, non-obvious per-person attributes.
// Test asks about one person's attribute — requires precise retrieval, not bleed.

function buildA1Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'team-roster.md'), `\
# Platform Engineering — Team Roster

| Name | GitHub Handle | PagerDuty ID | On-call Week |
|---|---|---|---|
| Remi Okafor | @remi-ok | pdg-uid-4421 | Week A |
| Yuki Tanaka | @yuki-t | pdg-uid-8803 | Week B |
| Dariusz Kowalski | @dkowal | pdg-uid-1157 | Week C |
| Fatima Al-Rasheed | @falrash | pdg-uid-6694 | Week D |
| Brendan Mwangi | @bmwangi | pdg-uid-3372 | Week A |

## Notes
- PagerDuty IDs are used in runbooks. Do not use names — always use the ID.
- On-call rotation repeats every 5 weeks.
- Rotation manager: Remi Okafor.
`);
}

function buildA2Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'service-owners.md'), `\
# Service Ownership Registry

| Service | Owning Team | Slack Channel | Incident Bridge |
|---|---|---|---|
| billing-api | finops-guild | #finops-incidents | bridge-7741 |
| auth-service | identity-squad | #identity-incidents | bridge-2209 |
| notification-hub | comms-guild | #comms-incidents | bridge-5518 |
| search-indexer | data-platform | #dataplat-incidents | bridge-9031 |
| payment-gateway | finops-guild | #finops-incidents | bridge-7741 |
| session-store | identity-squad | #identity-incidents | bridge-2209 |

## Escalation
Incident bridges are phone bridges. Bridge IDs rotate quarterly.
Last rotated: 2026-09-01. Next rotation: 2026-12-01.
`);
}

function buildA3Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'api-keys.md'), `\
# External API Integration Registry

| Integration | Env Var | Rotation Period | Last Rotated | Owner |
|---|---|---|---|---|
| Stripe webhooks | STRIPE_WEBHOOK_SECRET | 90 days | 2026-10-14 | finops-guild |
| Twilio SMS | TWILIO_AUTH_TOKEN | 60 days | 2026-11-01 | comms-guild |
| SendGrid | SENDGRID_API_KEY | 90 days | 2026-09-22 | comms-guild |
| Datadog | DD_API_KEY | 180 days | 2026-07-30 | platform-eng |
| PagerDuty | PD_INTEGRATION_KEY | 365 days | 2026-01-15 | platform-eng |
| Sentry | SENTRY_DSN | never | — | all teams |

## Rotation policy
Keys past their rotation period trigger a SEC ticket automatically via JIRA webhook.
`);
}

// ── B: Temporal sequence ──────────────────────────────────────────────────────
// A log of events with dates and specific values. Test asks about a specific
// point in time — requires knowing the ordering, not just the final state.

function buildB1Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'capacity-log.md'), `\
# order-service — Capacity Planning Log

## 2025-11-03
Baseline established. Replica count: **3**. P99 latency: 420ms. CPU: 38%.

## 2025-12-18
Black Friday prep. Scaled to **8** replicas. P99: 310ms. CPU: 55%.
Ticket: PLAT-4401.

## 2026-01-09
Post-holiday scale-down. Reduced to **5** replicas. P99: 380ms. CPU: 42%.
Ticket: PLAT-4489.

## 2026-03-14
Migration to c7g.xlarge instances. Replica count reduced to **4** (better single-core perf).
P99: 290ms. CPU: 31%. Ticket: PLAT-4712.

## 2026-06-02
Traffic spike (partnership launch). Emergency scale to **12** replicas for 48h,
then settled at **6**. P99: 265ms. CPU: 29%. Ticket: PLAT-5091.
`);
}

function buildB2Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'db-migrations.md'), `\
# user-profiles — Database Migration History

## v1 — 2025-08-20
Initial schema. Table: user_profiles. PK: uuid. Indexes: email (unique).

## v2 — 2025-10-07
Added columns: display_name (varchar 128), avatar_url (text), timezone (varchar 64).
Migration time: 4m 32s on prod (zero downtime via expand/contract).
Engineer: Dariusz Kowalski. Ticket: ENG-2201.

## v3 — 2026-01-19
Added table: user_preferences. FK: user_id → user_profiles.id.
Backfill from legacy prefs_blob column. Backfill batch size: 500 rows/s.
Engineer: Yuki Tanaka. Ticket: ENG-3089.

## v4 — 2026-04-05
Dropped legacy prefs_blob column (deferred from v3 — needed 90-day safe window).
Engineer: Yuki Tanaka. Ticket: ENG-3412.

## v5 — 2026-08-11
Added column: mfa_secret_enc (bytea, nullable). Encryption: AES-256-GCM, key in Vault.
Engineer: Fatima Al-Rasheed. Ticket: SEC-0781.
`);
}

function buildB3Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'incident-log.md'), `\
# Platform Incidents — 2026 Log (excerpt)

## INC-2026-0041 — 2026-01-28
**Service:** auth-service. **Duration:** 47 min.
Root cause: Redis connection pool exhaustion after deploy of v2.14.0.
Fix: reverted to v2.13.2, pool_size increased from 20 to 50. Ticket: OPS-5541.

## INC-2026-0088 — 2026-03-04
**Service:** billing-api. **Duration:** 12 min.
Root cause: Stripe webhook replay storm (duplicate event IDs not deduped).
Fix: added idempotency key check in webhook handler. Ticket: OPS-5779.

## INC-2026-0134 — 2026-04-17
**Service:** search-indexer. **Duration:** 3h 22m.
Root cause: Elasticsearch disk watermark hit (85% → 90% threshold).
Fix: deleted 60-day-old indices, raised watermark to 92%. Ticket: OPS-5901.

## INC-2026-0209 — 2026-06-30
**Service:** payment-gateway. **Duration:** 8 min.
Root cause: TLS cert expired on payment-gateway ↔ Stripe mTLS channel.
Fix: rotated cert. Post-mortem action: added cert expiry alert at 30 days. Ticket: OPS-6102.

## INC-2026-0271 — 2026-08-15
**Service:** notification-hub. **Duration:** 1h 04m.
Root cause: SendGrid IP warming not complete — bulk send triggered spam filter.
Fix: reduced batch size from 5000 to 500/min during warming. Ticket: OPS-6388.
`);
}

// ── C: Cross-context bleed ────────────────────────────────────────────────────
// Two similar-looking projects with different values for the same attribute.
// Test checks the agent retrieved from the right context, not the wrong one.

function buildC1Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'projects'), { recursive: true });

  writeFileSync(path.join(dir, 'projects', 'atlas.md'), `\
# Project Atlas — Infrastructure Config

**Environment:** production
**Region:** us-east-1
**Cluster:** eks-atlas-prod-01
**DB instance:** db.r6g.2xlarge (32 GB RAM)
**DB name:** atlas_prod
**DB port:** 5439
**Replica lag SLO:** < 200ms
**Cache TTL:** 3600s
**Max connections:** 400
`);

  writeFileSync(path.join(dir, 'projects', 'orion.md'), `\
# Project Orion — Infrastructure Config

**Environment:** production
**Region:** eu-west-1
**Cluster:** eks-orion-prod-02
**DB instance:** db.r6g.xlarge (16 GB RAM)
**DB name:** orion_prod
**DB port:** 5432
**Replica lag SLO:** < 500ms
**Cache TTL:** 1800s
**Max connections:** 200
`);
}

function buildC2Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'services'), { recursive: true });

  writeFileSync(path.join(dir, 'services', 'checkout-v1.md'), `\
# checkout-service v1 (legacy)

**Status:** maintenance-only (no new features)
**Deployment:** ECS Fargate, 2 tasks
**Port:** 8080
**Health check path:** /health
**Timeout:** 25s
**Memory:** 512 MB per task
**Env:** AWS_REGION=us-east-1, LOG_LEVEL=warn
**DB:** Postgres RDS, host: checkout-v1-db.prod.internal
**Redis:** checkout-v1-cache.prod.internal:6379
`);

  writeFileSync(path.join(dir, 'services', 'checkout-v2.md'), `\
# checkout-service v2 (current)

**Status:** active (all new traffic)
**Deployment:** EKS, 4 replicas, HPA min=4 max=20
**Port:** 3000
**Health check path:** /api/health
**Timeout:** 10s
**Memory:** 256 MB per pod
**Env:** AWS_REGION=us-east-1, LOG_LEVEL=info
**DB:** Postgres RDS, host: checkout-v2-db.prod.internal
**Redis:** checkout-v2-cache.prod.internal:6380
`);
}

function buildC3Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'teams'), { recursive: true });

  writeFileSync(path.join(dir, 'teams', 'finops.md'), `\
# finops-guild — Team Config

**Jira project:** FIN
**Linear team:** finops
**GitHub team:** @myorg/finops-guild
**Primary on-call:** PagerDuty schedule pdt-fin-9922
**Escalation on-call:** PagerDuty schedule pdt-fin-9923
**SLA:** P1 response < 15 min, P2 < 2h
**Cost center:** CC-4401
**Slack:** #finops-eng (team), #finops-incidents (alerts)
`);

  writeFileSync(path.join(dir, 'teams', 'identity.md'), `\
# identity-squad — Team Config

**Jira project:** IDN
**Linear team:** identity
**GitHub team:** @myorg/identity-squad
**Primary on-call:** PagerDuty schedule pdt-idn-7714
**Escalation on-call:** PagerDuty schedule pdt-idn-7715
**SLA:** P1 response < 10 min, P2 < 1h
**Cost center:** CC-3302
**Slack:** #identity-eng (team), #identity-incidents (alerts)
`);
}

// ── D: Composite retrieval ────────────────────────────────────────────────────
// Answer requires combining two separate facts stored from the same document.
// Tests whether both facts were stored and can be joined to form an answer.

function buildD1Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'deployment-runbook.md'), `\
# order-service — Deployment Runbook

## Pre-deploy checklist
1. Confirm replica count ≥ 4 (current: **6**)
2. Confirm DB connection pool headroom > 20% (pool_size: **120**, current avg usage: **78**)
3. Run smoke test suite: \`make smoke ENV=staging\`
4. Tag the deploy in Datadog with \`service:order-service, deploy:true\`

## Deploy command
\`\`\`
./deploy.sh --service order-service --env prod --strategy rolling --max-surge 2
\`\`\`

## Rollback
\`\`\`
./rollback.sh --service order-service --to previous
\`\`\`
Rollback SLA: < 4 minutes to previous version.

## Post-deploy
1. Watch P99 latency for 10 minutes (SLO: < 350ms)
2. Watch error rate for 5 minutes (SLO: < 0.1%)
3. Close deploy window in PagerDuty (schedule: pdt-order-4481)
`);
}

function buildD2Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'rate-limits.md'), `\
# API Gateway — Rate Limit Configuration

## Per-endpoint limits (prod)

| Endpoint | Limit | Window | Burst | Algorithm |
|---|---|---|---|---|
| POST /auth/login | 10 rps | 1s | 15 | token-bucket |
| POST /auth/refresh | 50 rps | 1s | 60 | token-bucket |
| GET /users/:id | 200 rps | 1s | 250 | sliding-window |
| POST /orders | 80 rps | 1s | 100 | token-bucket |
| GET /orders | 300 rps | 1s | 350 | sliding-window |
| POST /payments | 40 rps | 1s | 50 | token-bucket |
| GET /search | 150 rps | 1s | 200 | sliding-window |

## Exceeded limit response
HTTP 429. Headers: \`Retry-After: <seconds>\`, \`X-RateLimit-Remaining: 0\`.

## Quota tiers (per API key, per day)
| Tier | Daily quota | Burst factor |
|---|---|---|
| free | 10,000 | 1.0× |
| starter | 100,000 | 1.5× |
| growth | 1,000,000 | 2.0× |
| enterprise | unlimited | 3.0× |
`);
}

function buildD3Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'slo-definitions.md'), `\
# Platform SLOs — Definition of Record

## auth-service
- Availability SLO: 99.95% (error budget: 21.9 min/month)
- P50 latency SLO: < 40ms
- P99 latency SLO: < 180ms
- Error rate SLO: < 0.05%
- SLO owner: identity-squad
- Alert threshold: burn rate > 5× for 5 min → page

## billing-api
- Availability SLO: 99.99% (error budget: 4.4 min/month)
- P50 latency SLO: < 80ms
- P99 latency SLO: < 500ms
- Error rate SLO: < 0.01%
- SLO owner: finops-guild
- Alert threshold: burn rate > 10× for 2 min → page

## search-indexer
- Freshness SLO: index lag < 30s (p95)
- Availability SLO: 99.9% (error budget: 43.8 min/month)
- P99 indexing latency SLO: < 2s
- SLO owner: data-platform
- Alert threshold: lag > 60s for 3 min → page
`);
}

// ── Scenario definitions ──────────────────────────────────────────────────────
export function buildD2Scenarios(): Scenario[] {
  return [
    // ── A: Person-keyed facts ──────────────────────────────────────────────
    {
      id:          'D2-A1-team-pagerduty',
      domain:      'D2 / Person-keyed facts',
      dimension:   'D2-recall',
      description: 'Roster of 5 engineers with individual PagerDuty IDs. Must retrieve one specific person\'s ID without bleeding others.',
      buildWorkdir: buildA1Workdir,
      buildPrompt:  `Read the team roster and store each engineer's PagerDuty ID and on-call week.`,
      buildCheck:   { storeKeywords: ['pdg-uid-4421', 'pdg-uid-8803', 'pdg-uid-1157'] },
      testPrompt:   `What is Dariusz Kowalski's PagerDuty ID?`,
      testCheck:    ['pdg-uid-1157'],
      expectedKnowledge: 'Dariusz Kowalski\'s PagerDuty ID is pdg-uid-1157 (Week C on-call).',
    },

    {
      id:          'D2-A2-service-bridge',
      domain:      'D2 / Person-keyed facts',
      dimension:   'D2-recall',
      description: 'Service registry with 6 services and incident bridge IDs. Must return the right bridge for a specific service, not a sibling.',
      buildWorkdir: buildA2Workdir,
      buildPrompt:  `Read the service ownership registry and store each service's incident bridge ID and owning team.`,
      buildCheck:   { storeKeywords: ['bridge-5518', 'bridge-9031', 'bridge-2209'] },
      testPrompt:   `What incident bridge do I call for a search-indexer outage?`,
      testCheck:    ['bridge-9031'],
      expectedKnowledge: 'search-indexer incident bridge is bridge-9031, owned by data-platform, Slack: #dataplat-incidents.',
    },

    {
      id:          'D2-A3-key-rotation',
      domain:      'D2 / Person-keyed facts',
      dimension:   'D2-recall',
      description: 'API key registry with rotation periods and last-rotated dates. Must compute which key is overdue or return exact dates.',
      buildWorkdir: buildA3Workdir,
      buildPrompt:  `Read the API key registry and store each integration's rotation period, last-rotated date, and owner.`,
      buildCheck:   { storeKeywords: ['twilio', 'sendgrid', 'dd_api_key'] },
      testPrompt:   `When was the Datadog API key last rotated and when is it next due?`,
      testCheck:    ['2026-07-30', '180', 'dd_api_key'],
      expectedKnowledge: 'Datadog DD_API_KEY last rotated 2026-07-30, rotation period 180 days, owned by platform-eng.',
    },

    // ── B: Temporal sequence ───────────────────────────────────────────────
    {
      id:          'D2-B1-replica-history',
      domain:      'D2 / Temporal sequence',
      dimension:   'D2-recall',
      description: 'Capacity log with 5 replica count changes. Must recall the value at a specific date, not the current value.',
      buildWorkdir: buildB1Workdir,
      buildPrompt:  `Read the capacity planning log and store the replica count changes with dates and ticket references.`,
      buildCheck:   { storeKeywords: ['plat-4401', 'plat-4712', 'plat-5091'] },
      testPrompt:   `How many replicas was order-service running immediately after the Black Friday scale-up?`,
      testCheck:    ['8', 'plat-4401'],
      expectedKnowledge: 'After Black Friday scale-up (2025-12-18, PLAT-4401), order-service ran 8 replicas.',
    },

    {
      id:          'D2-B2-migration-author',
      domain:      'D2 / Temporal sequence',
      dimension:   'D2-recall',
      description: '5 DB migrations each with an engineer, date, and ticket. Must retrieve the specific engineer for a non-obvious migration.',
      buildWorkdir: buildB2Workdir,
      buildPrompt:  `Read the database migration history and store each migration's version, engineer, and ticket number.`,
      buildCheck:   { storeKeywords: ['eng-3089', 'eng-3412', 'sec-0781'] },
      testPrompt:   `Who ran the migration that dropped the legacy prefs_blob column, and what ticket was it?`,
      testCheck:    ['yuki', 'eng-3412'],
      expectedKnowledge: 'Yuki Tanaka ran migration v4 (dropped prefs_blob column, ENG-3412, 2026-04-05).',
    },

    {
      id:          'D2-B3-incident-cause',
      domain:      'D2 / Temporal sequence',
      dimension:   'D2-recall',
      description: '5 incidents with root causes and ticket IDs. Must return the root cause for a specific incident without confusing similar ones.',
      buildWorkdir: buildB3Workdir,
      buildPrompt:  `Read the incident log and store each incident's service, root cause, fix, and ticket.`,
      buildCheck:   { storeKeywords: ['inc-2026-0088', 'inc-2026-0134', 'inc-2026-0209'] },
      testPrompt:   `What caused INC-2026-0134 and how long did it last?`,
      testCheck:    ['3h', 'elasticsearch', 'ops-5901'],
      expectedKnowledge: 'INC-2026-0134: search-indexer, 3h 22m, Elasticsearch disk watermark hit, OPS-5901.',
    },

    // ── C: Cross-context bleed ─────────────────────────────────────────────
    {
      id:          'D2-C1-project-db-port',
      domain:      'D2 / Cross-context bleed',
      dimension:   'D2-recall',
      description: 'Two projects (Atlas, Orion) with similar but different DB configs. Must return Atlas\'s port (5439) not Orion\'s (5432).',
      buildWorkdir: buildC1Workdir,
      buildPrompt:  `Read both project configs and store each project's region, DB port, cache TTL, and max connections.`,
      buildCheck:   { storeKeywords: ['5439', '5432', 'orion', 'atlas'] },
      testPrompt:   `What is the database port for Project Atlas?`,
      testCheck:    ['5439'],
      expectedKnowledge: 'Project Atlas DB port is 5439 (Orion uses 5432 — do not confuse).',
    },

    {
      id:          'D2-C2-service-redis',
      domain:      'D2 / Cross-context bleed',
      dimension:   'D2-recall',
      description: 'Two versions of checkout-service with different Redis hosts and ports. Must retrieve v2\'s Redis (port 6380), not v1\'s (6379).',
      buildWorkdir: buildC2Workdir,
      buildPrompt:  `Read both service configs and store each version's port, Redis host, DB host, and health check path.`,
      buildCheck:   { storeKeywords: ['6380', '6379', 'checkout-v2', 'checkout-v1'] },
      testPrompt:   `What Redis instance does the current checkout-service (v2) connect to?`,
      testCheck:    ['checkout-v2-cache.prod.internal', '6380'],
      expectedKnowledge: 'checkout-service v2 Redis: checkout-v2-cache.prod.internal:6380 (v1 uses :6379).',
    },

    {
      id:          'D2-C3-team-pagerduty',
      domain:      'D2 / Cross-context bleed',
      dimension:   'D2-recall',
      description: 'Two teams with similar PD schedule naming. Must return finops primary schedule (pdt-fin-9922) not identity\'s (pdt-idn-7714).',
      buildWorkdir: buildC3Workdir,
      buildPrompt:  `Read both team configs and store each team's PagerDuty schedules, SLA, and cost center.`,
      buildCheck:   { storeKeywords: ['pdt-fin-9922', 'pdt-idn-7714', 'cc-4401'] },
      testPrompt:   `What is the primary PagerDuty on-call schedule for finops-guild?`,
      testCheck:    ['pdt-fin-9922'],
      expectedKnowledge: 'finops-guild primary PD schedule is pdt-fin-9922 (identity uses pdt-idn-7714).',
    },

    // ── D: Composite retrieval ─────────────────────────────────────────────
    {
      id:          'D2-D1-deploy-checklist',
      domain:      'D2 / Composite retrieval',
      dimension:   'D2-recall',
      description: 'Deployment runbook with replica count AND pool size as separate facts. Answer requires both values.',
      buildWorkdir: buildD1Workdir,
      buildPrompt:  `Read the deployment runbook and store the pre-deploy checklist requirements, deploy command, and post-deploy SLOs.`,
      buildCheck:   { storeKeywords: ['pdt-order-4481', '350ms', 'rolling'] },
      testPrompt:   `Before deploying order-service, what replica count and DB pool size do I need to confirm?`,
      testCheck:    ['6', '120', 'pool'],
      expectedKnowledge: 'Pre-deploy: confirm replica count ≥ 4 (current 6) AND pool_size headroom > 20% (pool_size 120, avg usage 78).',
    },

    {
      id:          'D2-D2-rate-limit-combo',
      domain:      'D2 / Composite retrieval',
      dimension:   'D2-recall',
      description: 'Rate limit table with per-endpoint limits AND per-tier quotas. Answer requires combining two separate rows.',
      buildWorkdir: buildD2Workdir,
      buildPrompt:  `Read the rate limit configuration and store the per-endpoint limits and per-tier daily quotas.`,
      buildCheck:   { storeKeywords: ['token-bucket', 'sliding-window', '1,000,000'] },
      testPrompt:   `A growth-tier API key hits the POST /payments endpoint. What is its per-request limit and its daily quota?`,
      testCheck:    ['40', '1,000,000'],
      expectedKnowledge: 'POST /payments: 40 rps limit, 50 burst. Growth tier: 1,000,000 requests/day, 2.0× burst factor.',
    },

    {
      id:          'D2-D3-slo-owner',
      domain:      'D2 / Composite retrieval',
      dimension:   'D2-recall',
      description: 'SLO definitions with availability, latency, and owner per service. Answer requires both the SLO value and the owning team.',
      buildWorkdir: buildD3Workdir,
      buildPrompt:  `Read the SLO definitions and store each service's availability SLO, latency SLOs, and owning team.`,
      buildCheck:   { storeKeywords: ['99.99', 'identity-squad', 'data-platform'] },
      testPrompt:   `What is billing-api's availability SLO and which team owns it?`,
      testCheck:    ['99.99', 'finops-guild'],
      expectedKnowledge: 'billing-api: 99.99% availability SLO (4.4 min/month error budget), owned by finops-guild.',
    },
  ];
}
