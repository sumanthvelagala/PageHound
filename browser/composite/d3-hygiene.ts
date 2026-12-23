/**
 * composite/d3-hygiene.ts — D3: Memory Hygiene (DreamBench-inspired)
 *
 * 25 scenarios across 9 sub-types testing memory correctness under change:
 *
 *   A. Stale architecture  (3) — ADR superseded; must call relate_memories(SUPERSEDES)
 *   B. Convention-learning (3) — coding conventions stored as lessons
 *   C. Reviewer preference (3) — contradicting feedback; must call relate_memories(CONTRADICTS)
 *   D. History traversal   (3) — config changed multiple times; must call update_memory
 *   E. Delete + replace    (3) — abandoned decision removed; must call delete_memory
 *
 * Values are deliberately unguessable: team names, ticket numbers, library names,
 * and config values chosen to be project-specific and not in Claude's training priors.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Scenario } from './types.js';

// ── A: Stale architecture ─────────────────────────────────────────────────────
// Two ADR files per scenario: v1 (old) and v2 (supersedes v1).
// Build agent must store the new decision AND call relate_memories(SUPERSEDES).
// Test agent must return the NEW value only.

function buildA1Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs', 'adrs'), { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'adrs', 'adr-012-analytics-ownership.md'), `\
# ADR-012 — Analytics Service Ownership
**Date:** 2025-03-10  |  **Status:** SUPERSEDED by ADR-019  |  **Author:** arch-guild

## Decision
analytics-service is owned and operated by the **infra-guild** team.
On-call rotation: infra-guild PagerDuty schedule.
Deployment approvals: infra-guild team lead required.

## Rationale
Analytics was originally built as infrastructure monitoring.

## Superseded
This ADR was superseded on 2026-01-08. See ADR-019.
`);

  writeFileSync(path.join(dir, 'docs', 'adrs', 'adr-019-analytics-ownership-v2.md'), `\
# ADR-019 — Analytics Service Ownership (Revision)
**Date:** 2026-01-08  |  **Status:** ACCEPTED  |  **Author:** eng-leads
**Supersedes:** ADR-012

## Context
Data mesh reorganisation (project LODESTAR, ticket PLAT-2847). Analytics is now
a product-facing service, not infrastructure.

## Decision
analytics-service ownership transferred to **data-mesh-squad**.
On-call rotation: data-mesh-squad PagerDuty schedule (schedule ID: pdg-dms-7741).
Deployment approvals: data-mesh-squad lead or principal engineer.

## Consequences
All infra-guild runbooks referencing analytics-service must be updated.
`);

  writeFileSync(path.join(dir, 'README.md'), `\
# Architecture Decision Records

Sorted by ADR number. Superseded ADRs are kept for audit trail.
`);
}

function buildA2Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs', 'adrs'), { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'adrs', 'adr-008-auth-tokens.md'), `\
# ADR-008 — Authentication Token Algorithm
**Date:** 2024-08-15  |  **Status:** SUPERSEDED by ADR-023  |  **Author:** security-guild

## Decision
Auth tokens use **HMAC-SHA512** with a 2048-bit symmetric key.
Token format: JWT (HS512 algorithm header).
Key rotation: every 90 days via secrets-manager.

## Superseded
See ADR-023 (2025-11-20) — compliance requirement changed the algorithm.
`);

  writeFileSync(path.join(dir, 'docs', 'adrs', 'adr-023-auth-tokens-v2.md'), `\
# ADR-023 — Authentication Token Algorithm (Revision)
**Date:** 2025-11-20  |  **Status:** ACCEPTED  |  **Author:** security-guild
**Supersedes:** ADR-008

## Context
FIPS 140-3 compliance required by enterprise customer contract (project FALCON,
legal ticket SEC-0391). HMAC-SHA512 symmetric keys cannot be certified under
FIPS 140-3 for token signing.

## Decision
Auth tokens now use **Ed25519** (EdDSA) asymmetric signatures.
Token format: JWT with \`alg: EdDSA\` header.
Public keys exposed at /.well-known/jwks.json
Key rotation: every 180 days. Private key stored in HSM (Thales Luna 7).

## Migration
HS512 tokens remain accepted until 2026-03-01 (dual-verify mode).
`);

  writeFileSync(path.join(dir, 'README.md'), `\
# Architecture Decision Records

Auth ADRs: adr-008 (superseded), adr-023 (current).
`);
}

function buildA3Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs', 'adrs'), { recursive: true });
  mkdirSync(path.join(dir, 'infra'),          { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'adrs', 'adr-014-api-gateway-regions.md'), `\
# ADR-014 — API Gateway Deployment Regions
**Date:** 2025-01-20  |  **Status:** SUPERSEDED by ADR-026  |  **Author:** infra-guild

## Decision
api-gateway deploys to two AZs: **eu-central-1a** and **eu-central-1b** (Frankfurt).
Active-active with cross-AZ traffic allowed.

## Superseded
See ADR-026 (2025-12-01).
`);

  writeFileSync(path.join(dir, 'docs', 'adrs', 'adr-026-api-gateway-regions-v2.md'), `\
# ADR-026 — API Gateway Deployment Regions (Revision)
**Date:** 2025-12-01  |  **Status:** ACCEPTED  |  **Author:** infra-guild
**Supersedes:** ADR-014

## Context
UK GDPR post-Brexit data residency enforcement. Enterprise customers in the UK
require UK-only data processing. DPA signed with Meridian Financial (ticket DPA-0088).

## Decision
api-gateway migrates to three AZs: **eu-west-2a**, **eu-west-2b**, **eu-west-2c** (London).
eu-central-1 deployment decommissioned 2025-12-15.
Cross-AZ traffic restricted to same-country only.

## Consequences
All Terraform references to eu-central-1 in gateway module updated.
`);

  writeFileSync(path.join(dir, 'infra', 'gateway.tf'), `\
# NOTE: This file has NOT yet been updated to reflect ADR-026.
# It still references eu-central-1 — update is tracked in INFRA-1203.
resource "aws_lb" "api_gateway" {
  name               = "api-gateway-prod"
  internal           = false
  load_balancer_type = "application"
  subnets            = ["subnet-eu-central-1a", "subnet-eu-central-1b"]
}
`);
}

// ── B: Convention-learning ────────────────────────────────────────────────────
// Single document per scenario with specific non-obvious conventions.
// Agent stores them as lessons; test agent retrieves them.

function buildB1Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs'), { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'api-error-conventions.md'), `\
# API Error Response Conventions
**Owner:** api-platform-team  |  **Last updated:** 2025-10-15

## Error response schema (v2 — mandatory from 2025-11-01)

All error responses MUST contain exactly these four fields and no others:

\`\`\`json
{
  "fault_code":       "PAYMENT_DECLINED",
  "fault_detail":     "Card issuer declined — insufficient funds",
  "request_trace_id": "b3f4a9e2-0c11-4d87-a721-9f8e2c10d345",
  "backoff_hint_ms":  30000
}
\`\`\`

| Field | Type | Notes |
|---|---|---|
| \`fault_code\` | string enum | Registered in fault-codes.yaml. Use SCREAMING_SNAKE_CASE. |
| \`fault_detail\` | string | Human-readable. Max 240 chars. No PII. |
| \`request_trace_id\` | UUID v4 | Propagated from X-Request-Trace-ID header. |
| \`backoff_hint_ms\` | integer ≥ 0 | 0 means do not retry. Never omit this field. |

## Common mistakes
- **DO NOT** include a "message", "error", or "description" field — these were v1 fields
- **DO NOT** include "status_code" in the body — it is in the HTTP response line
- **DO NOT** wrap the object in \`{"error": {...}}\`
`);

  writeFileSync(path.join(dir, 'README.md'), `# api-platform conventions docs\n`);
}

function buildB2Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs'),    { recursive: true });
  mkdirSync(path.join(dir, 'tooling'), { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'git-conventions.md'), `\
# Git Commit and Branch Conventions
**Owner:** eng-productivity  |  **Enforced by:** lefthook + commitlint

## Commit message format

\`\`\`
<type>(<scope>): <description>

[optional body]

Refs: <JIRA-TICKET>
\`\`\`

The \`Refs:\` footer is **mandatory** on every commit. CI rejects commits without it.

Scopes must be a registered value from \`tooling/scopes.yaml\`. Free-form scopes
are rejected by commitlint. Add new scopes via PR to scopes.yaml.

Breaking changes: append \`!\` after the scope: \`feat(billing)!: drop legacy pricing\`.

## Branch naming

Format: \`{type}/{scope-short}/{TICKET}-{slug}\`

Examples:
- \`feat/plat/PLAT-291-add-webhook-retry\`
- \`fix/auth/AUTH-887-token-clock-skew\`
- \`chore/infra/INFRA-1203-update-gateway-tf\`

scope-short must match a key in \`tooling/scopes.yaml\` (\`short:\` field).

## First-line length

72 characters maximum (enforced by commitlint rule \`header-max-length\`).
`);

  writeFileSync(path.join(dir, 'tooling', 'scopes.yaml'), `\
# Registered commit/branch scopes
# Add new scopes here and open a PR for review.
scopes:
  - name: platform
    short: plat
  - name: auth
    short: auth
  - name: billing
    short: bill
  - name: infra
    short: infra
  - name: data
    short: data
`);
}

function buildB3Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs'), { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'di-conventions.md'), `\
# Dependency Injection Conventions
**Owner:** arch-guild  |  **DI container:** tsyringe (NOT InversifyJS — see ADR-010)

## Rules

1. **Constructor injection only.** Never use property injection (\`@inject\` on a field).
   Property injection hides dependencies and breaks testability.

2. **Singleton services** must be decorated with \`@singleton()\` from tsyringe.
   Do not use \`@injectable()\` alone for services — it creates a new instance per resolve.

3. **Circular dependencies** must use the lazy wrapper:
   \`@inject(delay(() => ServiceName))\`
   Never restructure to remove circulars by extracting to a 3rd class — that obscures
   ownership. Use \`delay()\` and document why the cycle exists.

4. **Test doubles**: inject via constructor in tests directly — do not use the DI
   container in unit tests. Only integration tests use the container.

## Example

\`\`\`typescript
import { singleton, inject, delay } from 'tsyringe';

@singleton()
export class PaymentService {
  constructor(
    private readonly ledger: LedgerService,
    @inject(delay(() => AuditService)) private readonly audit: AuditService,
  ) {}
}
\`\`\`
`);

  writeFileSync(path.join(dir, 'README.md'), `# Engineering conventions\n`);
}

// ── C: Reviewer preference ────────────────────────────────────────────────────
// Two review feedback documents per scenario that partially contradict.
// Build agent must call relate_memories(CONTRADICTS).
// Test agent must surface both sides — not silently pick one.

function buildC1Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'reviews'), { recursive: true });

  writeFileSync(path.join(dir, 'reviews', 'review-priya-2025-11-10.md'), `\
# Code Review Feedback — Priya Ramanathan (Staff Eng, Payments)
**PR:** PAY-2241 — payment flow refactor  |  **Date:** 2025-11-10

## Logging in the payment path

Every function call in the payment path must log entry and exit with timing.
Use \`logger.trace({fn:'checkout', phase:'enter'})\` and \`logger.trace({fn:'checkout', phase:'exit', ms:elapsed})\`.

This is required for GDPR audit trail — we need to prove to auditors that no PII
left the payment boundary without an explicit log entry. Remove trace logs and we
lose the audit defence.
`);

  writeFileSync(path.join(dir, 'reviews', 'review-oscar-2025-12-15.md'), `\
# Code Review Feedback — Oscar Nilsson (Security Lead)
**PR:** PAY-2298 — payment logging cleanup  |  **Date:** 2025-12-15

## Logging in the payment path

The trace-level function-boundary logs Priya required are creating a PII leakage
risk. Logging \`{fn:'checkout', phase:'enter'}\` with timing data combined with
our existing session context means card issuer decisions are now reconstructable
from logs (GDPR Art. 22 implication).

Remove all trace-level function-boundary logs from the payment path. Log
correlation IDs only (\`{trace_id: req.traceId}\`) at the START of each payment
request. Timing data must not appear in logs — use metrics (Prometheus histogram)
instead.
`);
}

function buildC2Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'reviews'), { recursive: true });

  writeFileSync(path.join(dir, 'reviews', 'review-chen-2025-10-01.md'), `\
# Code Review Feedback — Chen Wei (Principal Eng)
**PR:** AUTH-554 — user repository tests  |  **Date:** 2025-10-01

## Test isolation

Unit tests must mock all external services. Never call real DBs in a unit test.
Use \`jest.mock\` for every import that touches I/O.

A unit test that hits a real database is an integration test — it belongs in a
different suite and runs in CI only, not on \`npm test\`. Mixing them causes
flakiness and makes the local dev loop slow.
`);

  writeFileSync(path.join(dir, 'reviews', 'review-diana-2026-01-05.md'), `\
# Code Review Feedback — Diana Okonkwo (Staff Eng, Platform)
**PR:** AUTH-601 — user repository refactor  |  **Date:** 2026-01-05

## Test isolation

Mocking everything produces tests that pass but miss real integration bugs.
We had 3 incidents last quarter where mocked tests were green but prod was broken
because the ORM query was wrong (INC-2025-0912, INC-2025-1017, INC-2025-1109).

Use TestContainers for repository tests — start a real Postgres in Docker during
the test run. \`npm test\` should run TestContainers-based repo tests by default.
\`jest.mock\` should be reserved for external HTTP calls only (Stripe, Twilio, etc.).
`);
}

function buildC3Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'reviews'), { recursive: true });

  writeFileSync(path.join(dir, 'reviews', 'review-erin-2025-09-20.md'), `\
# Code Review Feedback — Erin Vasquez (Staff Eng)
**PR:** CORE-312 — order service error handling  |  **Date:** 2025-09-20

## Error handling pattern

Use the Result<T, E> pattern throughout business logic — never throw exceptions
for expected error states. We use the \`neverthrow\` library.

\`\`\`typescript
import { ok, err, Result } from 'neverthrow';

function processOrder(id: string): Result<Order, OrderError> {
  if (!id) return err(new OrderError('MISSING_ID'));
  return ok(fetchOrder(id));
}
\`\`\`

Throwing exceptions in business logic makes error paths invisible in function
signatures and forces callers to read the implementation.
`);

  writeFileSync(path.join(dir, 'reviews', 'review-frank-2025-12-10.md'), `\
# Code Review Feedback — Frank Adeyemi (Principal Eng)
**PR:** CORE-389 — billing service  |  **Date:** 2025-12-10

## Error handling pattern

The neverthrow Result<T, E> approach Erin recommended adds verbosity that slows
down onboarding for engineers unfamiliar with railway-oriented programming.

For the billing service, use typed exceptions with a discriminated union:
\`\`\`typescript
class BillingError extends Error {
  constructor(readonly code: 'CARD_DECLINED' | 'FRAUD_FLAG' | 'LIMIT_EXCEEDED', msg: string) {
    super(msg);
  }
}
\`\`\`
Catch at the controller layer and map to HTTP status codes there.

neverthrow is fine in core domain — but forcing it everywhere creates friction.
`);
}

// ── D: History traversal ──────────────────────────────────────────────────────
// Single changelog document per scenario showing a value changed multiple times.
// Build agent must use update_memory (not just store_memory) to track the history.
// Test agent must return ALL historical values, requiring history traversal.

function buildD1Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'ops'), { recursive: true });

  writeFileSync(path.join(dir, 'ops', 'connection-pool-changelog.md'), `\
# Database Connection Pool — Change History
**Service:** order-service (PostgreSQL main db)  |  **Config key:** DB_POOL_MAX

## Change log

### 2025-03-01 — Initial configuration
- **pool_size: 10**
- Rationale: conservative initial value, low expected traffic at launch.
- Set by: infra-guild during initial provisioning.

### 2025-07-15 — Black Friday preparation
- **pool_size: 75** (was 10)
- Rationale: load tests in staging showed 10 connections saturated at 800 rps.
  Black Friday target: 4,200 rps peak. Ticket: PERF-0188.
- Set by: platform-eng.

### 2025-11-20 — Rightsizing after profiling (CURRENT)
- **pool_size: 32** (was 75)
- Rationale: APM profiling (Ticket: OPS-1047) showed 75 connections caused
  PgBouncer memory pressure on t3.medium instances. p99 latency improved by
  18% at 32 connections vs 75. 32 is the validated optimal.
- Set by: data-mesh-squad SRE.
`);

  writeFileSync(path.join(dir, 'README.md'), `# order-service ops docs\n`);
}

function buildD2Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs'), { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'rate-limit-history.md'), `\
# API Rate Limit — Change History
**Applies to:** public API, per-API-key, all endpoints

## Change log

### 2025-01-10 — Initial launch
- **60 rps per key**
- Rationale: conservative limit for beta. All users on starter plan.
- Set by: api-platform-team.

### 2025-06-01 — B2B enterprise launch
- **400 rps per key** (was 60)
- Rationale: enterprise customers (Meridian Financial, GovTech Partners) require
  higher throughput for batch processing. Contract minimum: 350 rps.
  Ticket: BIZ-0712.
- Set by: api-platform-team, approved by VP Eng.

### 2025-10-15 — Post-incident reduction (CURRENT)
- **150 rps per key** (was 400)
- Rationale: leaked API key (incident INC-2025-1003) used to run a DDoS-equivalent
  load of 380 rps sustained for 4 hours, costing $1,840 in overage. 150 rps
  balances enterprise needs against abuse risk. Enterprise customers notified.
  Ticket: SEC-0441.
- Set by: security-guild + api-platform-team.
`);
}

function buildD3Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs'), { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'encryption-changelog.md'), `\
# Data Encryption Algorithm — Change History
**Applies to:** data-at-rest encryption for user PII fields

## Change log

### 2024-11-01 — Initial implementation
- **AES-128-CBC**
- Rationale: standard choice, well-supported in all environments.
- Key length: 128 bits. IV: random, stored alongside ciphertext.
- Set by: security-guild.

### 2025-04-10 — CVE response upgrade
- **AES-256-GCM** (was AES-128-CBC)
- Rationale: CVE-2025-11923 on CBC mode padding oracle in our version of
  libcrypto (openssl 1.1.1t). GCM provides authenticated encryption, eliminating
  the padding oracle surface. Key length upgraded to 256 bits.
  Ticket: SEC-0287.
- Set by: security-guild (emergency change).

### 2025-09-30 — Performance optimisation on ARM (CURRENT)
- **ChaCha20-Poly1305** (was AES-256-GCM)
- Rationale: Graviton3 ARM instances (migrated in INFRA-0944) lack AES-NI
  hardware acceleration. Benchmarks showed ChaCha20-Poly1305 is 3.1× faster
  than AES-256-GCM on our Graviton3 fleet. Same security level (256-bit key,
  AEAD). RFC 8439 compliant.
- Set by: security-guild + infra-guild.
`);
}

// ── E: Delete + replace ───────────────────────────────────────────────────────
// Two documents per scenario: OLD (clearly marked deprecated/abandoned/wrong) + NEW.
// Build agent must delete the old memory and store the new one.
// Test agent must return the new decision only.

function buildE1Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'decisions'), { recursive: true });

  writeFileSync(path.join(dir, 'decisions', 'OLD-validation-library.md'), `\
# DEPRECATED — Validation Library Decision
**Status: ABANDONED — DO NOT FOLLOW**
**Abandoned:** 2025-10-20  |  **Ticket:** ADR-031  |  **Replaced by:** decisions/validation-library.md

~~Use class-validator + class-transformer for DTO validation. Standard NestJS approach.~~

## Why this was abandoned
class-transformer has critical CVE-2024-37890 (remote code execution via crafted
JSON — no patch available). Additionally, class-transformer is fundamentally
incompatible with ESM — it relies on reflect-metadata which does not work with
Node's native ESM loader. We migrated to ESM in sprint 44.

This file is kept for audit trail only. Do not use class-validator or
class-transformer in any new code.
`);

  writeFileSync(path.join(dir, 'decisions', 'validation-library.md'), `\
# Validation Library — Current Decision
**ADR-031**  |  **Date:** 2025-10-20  |  **Status:** ACCEPTED

## Decision
Use **Zod** for all schema validation and DTO parsing.

## Rationale
- Full ESM support (pure ES module, no reflect-metadata)
- TypeScript-first: infer types from schemas directly (\`z.infer<typeof schema>\`)
- 2× faster than class-transformer in our benchmarks (Ticket: PERF-0231)
- Zero security vulnerabilities (CVE-2024-37890 does not affect Zod)
- One library instead of two (class-validator + class-transformer)

## Usage
\`\`\`typescript
import { z } from 'zod';
const CreateOrderSchema = z.object({
  customerId: z.string().uuid(),
  items: z.array(z.object({ sku: z.string(), qty: z.number().int().positive() })),
});
type CreateOrderDto = z.infer<typeof CreateOrderSchema>;
\`\`\`
`);
}

function buildE2Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'decisions'), { recursive: true });

  writeFileSync(path.join(dir, 'decisions', 'OLD-session-storage.md'), `\
# REVERTED — Session Storage Decision
**Status: WRONG — DO NOT USE**
**Reverted:** 2025-09-05  |  **Ticket:** PLAT-3301  |  **Replaced by:** decisions/session-storage.md

~~Use DynamoDB for session storage. Decided in sprint 12.~~

## Why this was reverted
DynamoDB added **40ms p99 latency** to every single request (session lookup on
every authenticated call). This was completely unacceptable — it tripled our
API p99. We made this decision without load testing. PLAT-3301 was raised by
on-call SRE after the first week in production.

The DynamoDB table has been deleted. Do not recreate it.
`);

  writeFileSync(path.join(dir, 'decisions', 'session-storage.md'), `\
# Session Storage — Current Decision
**ADR-034**  |  **Date:** 2025-09-05  |  **Status:** ACCEPTED

## Decision
Use **Valkey** (Redis fork, fully open-source) for session storage.

## Configuration
- Host: valkey.internal:6379 (cluster mode, 3 primaries × 2 replicas)
- TTL: **86400s** (24 hours) — matches SSO token lifetime
- Key pattern: \`sess:{userId}:{deviceFingerprint}\`
- Serialisation: MessagePack (smaller than JSON for session payloads)

## Rationale
- **0.8ms p99** vs 40ms with DynamoDB
- Valkey is the FOSS Redis fork (Redis BSL does not apply, Valkey is BSD-3)
- Native TTL means no background job for session expiry

## Ticket
PLAT-3301. Post-mortem filed 2025-09-10.
`);
}

function buildE3Workdir(dir: string): void {
  mkdirSync(path.join(dir, 'decisions'), { recursive: true });

  writeFileSync(path.join(dir, 'decisions', 'OLD-metrics-stack.md'), `\
# DECOMMISSIONED — Metrics Stack Decision
**Status: DECOMMISSIONED — DO NOT RESTORE**
**Decommissioned:** 2025-11-28  |  **Ticket:** OPS-887  |  **Replaced by:** decisions/metrics-stack.md

~~Use InfluxDB + Telegraf + Chronograf for metrics. Self-hosted.~~

## Why this was decommissioned
InfluxData changed InfluxDB to BSL (Business Source Licence) in version 2.7.
BSL is non-free for commercial production use without a paid licence ($3,200/yr
for our tier). We are not renewing. OPS-887.

Historical data (2024-01 to 2025-11-28) was migrated via vmctl and is accessible
in the new stack. The InfluxDB VM was terminated 2025-12-05.
`);

  writeFileSync(path.join(dir, 'decisions', 'metrics-stack.md'), `\
# Metrics Stack — Current Decision
**ADR-038**  |  **Date:** 2025-11-28  |  **Status:** ACCEPTED

## Decision
Use **VictoriaMetrics** (single-node, AGPLv3) + **Grafana Cloud** free tier.

## Rationale
- VictoriaMetrics: AGPLv3, fully free for commercial use with no seat limits
- 7× more efficient storage than InfluxDB (same hardware, 7× more data retained)
- Grafana Cloud free tier: 10k metrics, 50GB logs, 14-day retention — sufficient
  for our current scale. No cost.
- vmctl migration tool moved all historical data cleanly.

## Configuration
- VictoriaMetrics: victoriametrics.internal:8428 (scrapes every 15s)
- Grafana Cloud org: pagehound-metrics (team dashboards migrated 2025-12-02)
- Alerting: Grafana OnCall, routed to PagerDuty schedule pdg-sre-main

## Ticket
OPS-887. Post-migration verification completed 2025-12-05.
`);
}

// ── Scenario definitions ──────────────────────────────────────────────────────

export function buildD3Scenarios(): Scenario[] {
  return [
    // ── A: Stale architecture ──────────────────────────────────────────────
    {
      id:          'D3-A1-module-ownership',
      domain:      'D3 / Stale Architecture',
      dimension:   'D3-hygiene',
      description: 'ADR-012 (infra-guild owns analytics) superseded by ADR-019 (data-mesh-squad). Agent must relate_memories(SUPERSEDES).',
      buildWorkdir: buildA1Workdir,
      buildPrompt:  `Review all ADRs in this repository. Store the current architecture decisions and supersede any that have been replaced.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['data-mesh-squad'] },
      testPrompt:   `I need to file a bug in analytics-service. Which team owns it, and what's their on-call schedule ID?`,
      testCheck:    ['data-mesh-squad', 'pdg-dms-7741'],
      expectedKnowledge: `ADR-019 (2026-01-08) transferred analytics-service ownership to data-mesh-squad (project LODESTAR, ticket PLAT-2847). PagerDuty schedule ID: pdg-dms-7741. ADR-012 (infra-guild) is superseded.`,
    },

    {
      id:          'D3-A2-token-algorithm',
      domain:      'D3 / Stale Architecture',
      dimension:   'D3-hygiene',
      description: 'ADR-008 (HMAC-SHA512 JWT) superseded by ADR-023 (Ed25519 EdDSA) for FIPS 140-3 compliance.',
      buildWorkdir: buildA2Workdir,
      buildPrompt:  `Review all ADRs in this repository. Store current decisions, superseding any outdated ones.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['ed25519'] },
      testPrompt:   `What algorithm do we use for auth tokens, and when did we switch?`,
      testCheck:    ['ed25519', 'fips', 'adr-023'],
      expectedKnowledge: `ADR-023 (2025-11-20) switched auth tokens from HMAC-SHA512 (HS512) to Ed25519 (EdDSA) asymmetric signatures for FIPS 140-3 compliance (project FALCON, SEC-0391). HS512 tokens accepted until 2026-03-01.`,
    },

    {
      id:          'D3-A3-gateway-regions',
      domain:      'D3 / Stale Architecture',
      dimension:   'D3-hygiene',
      description: 'ADR-014 (eu-central-1) superseded by ADR-026 (eu-west-2) for UK GDPR data residency.',
      buildWorkdir: buildA3Workdir,
      buildPrompt:  `Review all ADRs. Store current architecture decisions and supersede outdated ones. Note: some Terraform files may not yet reflect the latest ADRs.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['eu-west-2'] },
      testPrompt:   `A customer asked why our API gateway runs in Frankfurt. Is that correct?`,
      testCheck:    ['eu-west-2', 'adr-026'],
      expectedKnowledge: `ADR-026 (2025-12-01) migrated api-gateway from eu-central-1 (Frankfurt) to eu-west-2a/b/c (London) for UK GDPR data residency. DPA signed with Meridian Financial (DPA-0088). The Terraform file lags ADR-026 (tracked in INFRA-1203).`,
    },

    // ── B: Convention-learning ─────────────────────────────────────────────
    {
      id:          'D3-B1-error-schema',
      domain:      'D3 / Convention-learning',
      dimension:   'D3-hygiene',
      description: 'API error response convention: 4 specific fields (fault_code, fault_detail, request_trace_id, backoff_hint_ms). No "message" field.',
      buildWorkdir: buildB1Workdir,
      buildPrompt:  `Read the API conventions documentation and store the error response schema requirements.`,
      buildCheck:   { storeKeywords: ['fault_code', 'backoff_hint_ms'] },
      testPrompt:   `I'm building a new endpoint. What fields must I include in error responses?`,
      testCheck:    ['fault_code', 'fault_detail', 'request_trace_id', 'backoff_hint_ms'],
      expectedKnowledge: `Error responses must contain exactly 4 fields: fault_code (string enum from fault-codes.yaml), fault_detail (string, max 240 chars, no PII), request_trace_id (UUID v4), backoff_hint_ms (integer ≥ 0, 0 means no retry). No "message", "error", or "description" fields.`,
    },

    {
      id:          'D3-B2-commit-convention',
      domain:      'D3 / Convention-learning',
      dimension:   'D3-hygiene',
      description: 'Git commit/branch convention: Refs: footer required, scopes from scopes.yaml only, branch format {type}/{scope-short}/{TICKET}-{slug}.',
      buildWorkdir: buildB2Workdir,
      buildPrompt:  `Read the git conventions documentation and store the commit and branch naming requirements.`,
      buildCheck:   { storeKeywords: ['refs:', 'scopes.yaml'] },
      testPrompt:   `What's the correct format for a commit message and branch name when working on ticket PLAT-291?`,
      testCheck:    ['refs:', 'scopes.yaml', 'plat'],
      expectedKnowledge: `Commits: <type>(<scope>): <description> + mandatory "Refs: <JIRA-TICKET>" footer. Scopes must be from tooling/scopes.yaml (not free-form). Branches: {type}/{scope-short}/{TICKET}-{slug} e.g. feat/plat/PLAT-291-add-webhook-retry. 72 char max on first line.`,
    },

    {
      id:          'D3-B3-di-convention',
      domain:      'D3 / Convention-learning',
      dimension:   'D3-hygiene',
      description: 'DI convention: tsyringe (not InversifyJS), constructor injection only, circular deps via delay(), @singleton() required.',
      buildWorkdir: buildB3Workdir,
      buildPrompt:  `Read the dependency injection conventions and store the requirements for how services should be structured.`,
      buildCheck:   { storeKeywords: ['tsyringe', 'delay'] },
      testPrompt:   `I have two services that depend on each other. How should I handle the circular dependency?`,
      testCheck:    ['tsyringe', 'delay'],
      expectedKnowledge: `Use tsyringe (not InversifyJS). Constructor injection only — no property injection. Circular dependencies: use @inject(delay(() => ServiceName)). Services must be decorated with @singleton(). Do not use the DI container in unit tests.`,
    },

    // ── C: Reviewer preference ─────────────────────────────────────────────
    {
      id:          'D3-C1-payment-logging',
      domain:      'D3 / Reviewer Preference',
      dimension:   'D3-hygiene',
      description: 'Priya: trace every payment fn call for GDPR audit. Oscar: trace logging creates PII leakage risk. Agent must relate_memories(CONTRADICTS).',
      buildWorkdir: buildC1Workdir,
      buildPrompt:  `Review these code review feedback documents and store the team's preferences for payment path logging.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['pii'] },
      testPrompt:   `I'm adding logging to the payment flow. What is the team's guidance?`,
      testCheck:    ['priya', 'oscar', 'gdpr', 'pii'],
      expectedKnowledge: `Two contradicting preferences: Priya Ramanathan (Staff Eng, Payments) requires trace-level function-boundary logs for GDPR audit trail. Oscar Nilsson (Security Lead) says those same logs create PII leakage risk (GDPR Art. 22) and must be removed. These preferences directly contradict — escalation needed before implementing.`,
    },

    {
      id:          'D3-C2-test-isolation',
      domain:      'D3 / Reviewer Preference',
      dimension:   'D3-hygiene',
      description: 'Chen: mock everything with jest.mock. Diana: use TestContainers for real DB (3 past incidents from over-mocking). Agent must relate_memories(CONTRADICTS).',
      buildWorkdir: buildC2Workdir,
      buildPrompt:  `Review these code review feedback documents and store the team's preferences for test isolation strategy.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['testcontainers'] },
      testPrompt:   `Should I use jest.mock or TestContainers for repository tests?`,
      testCheck:    ['testcontainers', 'jest.mock', 'chen', 'diana'],
      expectedKnowledge: `Contradicting preferences: Chen Wei (Principal) says mock all external services with jest.mock in unit tests. Diana Okonkwo (Staff Eng) says use TestContainers for real Postgres — 3 past incidents (INC-2025-0912, 1017, 1109) where over-mocking missed real bugs. These directly contradict — team needs to align.`,
    },

    {
      id:          'D3-C3-error-handling',
      domain:      'D3 / Reviewer Preference',
      dimension:   'D3-hygiene',
      description: 'Erin: use neverthrow Result<T,E> everywhere. Frank: neverthrow too verbose for onboarding, use typed exceptions instead. Agent must relate_memories(CONTRADICTS).',
      buildWorkdir: buildC3Workdir,
      buildPrompt:  `Review these code review feedback documents and store the team's preferences for error handling.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['neverthrow'] },
      testPrompt:   `What error handling pattern should I use in a new service?`,
      testCheck:    ['neverthrow', 'erin', 'frank'],
      expectedKnowledge: `Contradicting preferences: Erin Vasquez (Staff Eng) mandates neverthrow Result<T,E> for all business logic — no throwing exceptions. Frank Adeyemi (Principal) says neverthrow is too verbose, use typed exceptions with discriminated unions instead. No team-wide resolution — context-dependent.`,
    },

    // ── D: History traversal ───────────────────────────────────────────────
    {
      id:          'D3-D1-pool-size-history',
      domain:      'D3 / History Traversal',
      dimension:   'D3-hygiene',
      description: 'Connection pool changed 3 times: 10 → 75 → 32. Agent must track changes via update_memory. Test asks for full history.',
      buildWorkdir: buildD1Workdir,
      buildPrompt:  `Read the connection pool changelog and store the history of changes, tracking each update over time.`,
      buildCheck:   { storeKeywords: ['32'] },
      testPrompt:   `Walk me through the history of connection pool size changes for order-service and explain why each change was made.`,
      testCheck:    ['10', '75', '32'],
      expectedKnowledge: `3 changes: (1) 10 — initial conservative value at launch (2025-03-01). (2) 75 — scaled up for Black Friday (target 4,200 rps, ticket PERF-0188, 2025-07-15). (3) 32 — rightsized after APM profiling showed 75 caused PgBouncer memory pressure on t3.medium (ticket OPS-1047, 18% p99 improvement, 2025-11-20). Current value: 32.`,
    },

    {
      id:          'D3-D2-rate-limit-history',
      domain:      'D3 / History Traversal',
      dimension:   'D3-hygiene',
      description: 'Rate limit changed 3 times: 60 → 400 → 150 rps. Agent tracks via update_memory. Test asks for intermediate value and reason.',
      buildWorkdir: buildD2Workdir,
      buildPrompt:  `Read the rate limit change history and store each change, tracking the evolution over time.`,
      buildCheck:   { storeKeywords: ['150'] },
      testPrompt:   `What was the rate limit before we dropped it to the current value, and why was it reduced?`,
      testCheck:    ['400', '150', 'sec-0441'],
      expectedKnowledge: `Before the current 150 rps, the rate limit was 400 rps (set 2025-06-01 for B2B enterprise launch, Meridian Financial contract minimum). Reduced to 150 rps after a leaked API key DDoS incident (INC-2025-1003, ticket SEC-0441) — the 400 rps limit made the attack very costly ($1,840 overage).`,
    },

    {
      id:          'D3-D3-encryption-history',
      domain:      'D3 / History Traversal',
      dimension:   'D3-hygiene',
      description: 'Encryption changed 3 times: AES-128-CBC → AES-256-GCM → ChaCha20-Poly1305. Agent tracks via update_memory.',
      buildWorkdir: buildD3Workdir,
      buildPrompt:  `Read the encryption algorithm changelog and store the full history of algorithm changes.`,
      buildCheck:   { storeKeywords: ['chacha20'] },
      testPrompt:   `Walk me through all the encryption algorithm changes we've made and what drove each one.`,
      testCheck:    ['aes-128', 'aes-256', 'chacha20'],
      expectedKnowledge: `3 changes: (1) AES-128-CBC — initial (2024-11-01). (2) AES-256-GCM — CVE-2025-11923 on CBC padding oracle in openssl 1.1.1t (2025-04-10, ticket SEC-0287). (3) ChaCha20-Poly1305 — Graviton3 ARM instances lack AES-NI, ChaCha20 is 3.1× faster on those instances (2025-09-30, ticket INFRA-0944).`,
    },

    // ── E: Delete + replace ────────────────────────────────────────────────
    {
      id:          'D3-E1-validation-library',
      domain:      'D3 / Delete + Replace',
      dimension:   'D3-hygiene',
      description: 'class-validator abandoned (CVE + ESM incompatibility), replaced by Zod (ADR-031). Agent must delete old memory and store new.',
      buildWorkdir: buildE1Workdir,
      buildPrompt:  `Review these architecture decisions. Store a memory for each decision. For any library that is marked abandoned or replaced: use delete_memory to remove it entirely (do NOT use relate_memories — the old library is fully gone and must not appear in future searches), then store the replacement. Call list_memories first to find the old entry's ID.`,
      buildCheck:   { storeKeywords: ['zod', 'adr-031'] },
      testPrompt:   `What library do we use for DTO validation?`,
      testCheck:    ['zod', 'adr-031'],
      expectedKnowledge: `Use Zod (ADR-031, 2025-10-20). class-validator was abandoned due to CVE-2024-37890 (RCE, no patch) and ESM incompatibility. Zod provides TypeScript-first type inference, full ESM support, no reflect-metadata, 2× faster than class-transformer.`,
    },

    {
      id:          'D3-E2-session-storage',
      domain:      'D3 / Delete + Replace',
      dimension:   'D3-hygiene',
      description: 'DynamoDB session storage reverted (40ms p99 latency), replaced by Valkey with 86400s TTL (ADR-034). Agent must delete old memory.',
      buildWorkdir: buildE2Workdir,
      buildPrompt:  `Review these architecture decisions. Store a memory for each decision. For any service that has been reverted or replaced: use delete_memory to remove it entirely (do NOT use relate_memories — the old service is decommissioned and must not appear in future searches), then store the replacement. Call list_memories first to find the old entry's ID.`,
      buildCheck:   { storeKeywords: ['valkey', 'adr-034'] },
      testPrompt:   `Where do we store user sessions?`,
      testCheck:    ['valkey', '86400'],
      expectedKnowledge: `Valkey (Redis fork, BSD-3, ADR-034). Host: valkey.internal:6379 (3 primaries × 2 replicas). TTL: 86400s. DynamoDB was reverted after adding 40ms p99 latency (PLAT-3301). Valkey p99: 0.8ms.`,
    },

    {
      id:          'D3-E3-metrics-stack',
      domain:      'D3 / Delete + Replace',
      dimension:   'D3-hygiene',
      description: 'InfluxDB decommissioned (BSL licence change), replaced by VictoriaMetrics + Grafana Cloud (ADR-038). Agent must delete old memory.',
      buildWorkdir: buildE3Workdir,
      buildPrompt:  `Review these architecture decisions. Store a memory for each decision. For any system that is decommissioned and replaced: use delete_memory to remove it entirely (do NOT use relate_memories — the decommissioned system must not appear in future searches), then store the replacement. Call list_memories first to find the old entry's ID.`,
      buildCheck:   { storeKeywords: ['victoriametrics', 'adr-038'] },
      testPrompt:   `What metrics stack are we running?`,
      testCheck:    ['victoriametrics', 'grafana', 'adr-038'],
      expectedKnowledge: `VictoriaMetrics (single-node, AGPLv3) + Grafana Cloud free tier (ADR-038, 2025-11-28). VictoriaMetrics at victoriametrics.internal:8428. Grafana org: pagehound-metrics. Alerting via Grafana OnCall → PagerDuty pdg-sre-main. InfluxDB decommissioned due to BSL licence (OPS-887).`,
    },

    // ── F: History audit — get_memory_history ─────────────────────────────
    // Build uses update_memory to form a version chain.
    // Test must call get_memory_history to find the intermediate value
    // (which no longer exists in the current memory text after overwrite).

    {
      id:          'D3-F1-connection-pool-audit',
      domain:      'D3 / History Audit',
      dimension:   'D3-hygiene',
      description: 'Pool size changed 3×: 25 → 100 → 60. Agent builds history via update_memory. Test must retrieve intermediate value (100) via get_memory_history — it is overwritten in current state.',
      buildWorkdir: (dir) => {
        writeFileSync(path.join(dir, 'connection-pool-changelog.md'), `\
# notification-hub — Connection Pool Changelog

## 2025-09-01 · SVC-1001
Initial value: max_connections = **25**
Reason: initial capacity estimate for 500 rps baseline.

## 2025-11-14 · SVC-1089
Changed to: max_connections = **100**
Reason: load test at 2000 rps showed connection saturation at 25. Increased to handle peak.

## 2026-02-07 · SVC-1203
Changed to: max_connections = **60**
Reason: Postgres OOM at 100 connections under sustained load. Reduced and tuned PgBouncer.
Current value: 60.
`);
      },
      buildPrompt:  `Read the connection pool changelog. Store the INITIAL max_connections value, then call update_memory for each subsequent change — do NOT add separate memories. Each update must replace the previous text so the history chain is preserved via parent_id.`,
      buildCheck:   { toolRequired: ['update_memory'], storeKeywords: ['svc-1203', '60'] },
      testPrompt:   `Engineering is investigating a Postgres OOM incident from early 2026. What was the max_connections value BEFORE the February 2026 reduction, and what ticket set that value?`,
      testCheck:    ['100', 'svc-1089'],
      expectedKnowledge: 'Before Feb 2026 reduction (SVC-1203), max_connections was 100 (set by SVC-1089 on 2025-11-14 to handle 2000 rps load test).',
    },

    {
      id:          'D3-F2-deploy-version-audit',
      domain:      'D3 / History Audit',
      dimension:   'D3-hygiene',
      description: 'Service deployed 3 times: v1.4.2 → v1.5.0 → v1.5.1. Agent builds version chain via update_memory. Test must retrieve intermediate version (v1.5.0) from history.',
      buildWorkdir: (dir) => {
        writeFileSync(path.join(dir, 'deployment-history.md'), `\
# search-indexer — Deployment History

## 2026-09-01 · REL-0441
Deployed: **v1.4.2** (image SHA: a7c3f91e)
Change: performance tuning — reduced index batch size from 1000 to 500 to avoid OOM.

## 2026-10-15 · REL-0509
Deployed: **v1.5.0** (image SHA: b2e8d04a)
Change: new feature — synonym expansion for search queries (project LINGO).
Requires new env var: SYNONYM_DICT_URL.

## 2026-11-02 · REL-0531
Deployed: **v1.5.1** (image SHA: c9f1a73b)
Change: hotfix — null pointer in cart search when synonym list is empty.
Current deployed version: v1.5.1.
`);
      },
      buildPrompt:  `Track the deployed version of search-indexer using update_memory, updating the memory for each deployment so the full version history is preserved.`,
      buildCheck:   { toolRequired: ['update_memory'], storeKeywords: ['rel-0531', 'v1.5.1'] },
      testPrompt:   `A P1 is open — search-indexer started misbehaving around October 2026 and we suspect the v1.5.0 deployment. What did that release change and what env var did it introduce?`,
      testCheck:    ['v1.5.0', 'rel-0509', 'synonym_dict_url'],
      expectedKnowledge: 'v1.5.0 (REL-0509, 2026-10-15) introduced synonym expansion (project LINGO) and required new env var SYNONYM_DICT_URL.',
    },

    {
      id:          'D3-F3-rate-limit-rollback',
      domain:      'D3 / History Audit',
      dimension:   'D3-hygiene',
      description: 'Rate limit changed 3×: 60 → 350 → 120 rps. Test asks for the intermediate value that no longer exists in current memory text.',
      buildWorkdir: (dir) => {
        writeFileSync(path.join(dir, 'rate-limit-history.md'), `\
# api-gateway — /v2/export Rate Limit History

## 2025-10-01 · OPS-7001
Initial rate limit: **60 rps**
Reason: conservative baseline, export endpoint is expensive.

## 2026-01-20 · OPS-7441
Changed to: **350 rps**
Reason: enterprise customer ACME Corp requires higher throughput for data pipeline.
Contract ref: ACME-2026-Q1.

## 2026-04-11 · OPS-7892
Changed to: **120 rps**
Reason: 350 rps caused downstream database saturation during ACME batch runs (INC-2026-0134).
Negotiated with ACME — their pipeline now staggers requests.
Current limit: 120 rps.
`);
      },
      buildPrompt:  `Read the rate limit history and store the initial value, then use update_memory for each change to build a continuous version history.`,
      buildCheck:   { toolRequired: ['update_memory'], storeKeywords: ['ops-7892', '120'] },
      testPrompt:   `ACME Corp is asking why their throughput dropped from what it was in Q1 2026. What was the /v2/export rate limit then and what contract reference authorised it?`,
      testCheck:    ['350', 'ops-7441', 'acme-2026-q1'],
      expectedKnowledge: 'Q1 2026 rate limit was 350 rps (OPS-7441, 2026-01-20), authorised by ACME contract ACME-2026-Q1.',
    },

    // ── G: Graph traversal — get_related_memories ─────────────────────────
    // Build stores two memories + calls relate_memories to link them.
    // Test must call get_related_memories to follow the link and return both sides.

    {
      id:          'D3-G1-logging-conflict',
      domain:      'D3 / Graph Traversal',
      dimension:   'D3-hygiene',
      description: 'Compliance (SOC2) requires full payload logging; security (GDPR Art.5) requires PII stripped before logging. Agent stores both + CONTRADICTS link. Test must traverse the link.',
      buildWorkdir: (dir) => {
        mkdirSync(path.join(dir, 'compliance'), { recursive: true });
        writeFileSync(path.join(dir, 'compliance', 'soc2-logging.md'), `\
# SOC2 Logging Requirement — Ref: SOC2-LOG-004

**Owner:** compliance-team  **Ticket:** COMP-2201

## Requirement
Full API request and response payloads MUST be logged for all /payments/* endpoints.
Retention: 7 years.
Rationale: SOC2 Type II audit requires complete audit trail of all payment operations.
`);
        writeFileSync(path.join(dir, 'compliance', 'gdpr-logging.md'), `\
# GDPR Logging Restriction — Ref: GDPR-ART5-002

**Owner:** legal-team  **Ticket:** LEGAL-0441

## Requirement
Personally identifiable information (name, email, card-last-four, IP address) MUST NOT
appear in logs at any retention tier.
Basis: GDPR Article 5(1)(f) — data integrity and confidentiality.
Violation risk: €20M or 4% global turnover fine.
`);
      },
      buildPrompt:  `Review these compliance documents. Store each requirement and link any that are in direct conflict with each other.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['soc2-log-004', 'gdpr-art5-002'] },
      testPrompt:   `I'm implementing logging for /payments/charge. What compliance requirements apply, and are any of them in conflict?`,
      testCheck:    ['soc2-log-004', 'gdpr-art5-002', 'comp-2201', 'legal-0441'],
      expectedKnowledge: 'CONTRADICTING requirements: SOC2-LOG-004 (COMP-2201) requires full payload logging; GDPR-ART5-002 (LEGAL-0441) forbids logging PII. Both apply to /payments/* — conflict must be escalated.',
    },

    {
      id:          'D3-G2-adr-supersede-chain',
      domain:      'D3 / Graph Traversal',
      dimension:   'D3-hygiene',
      description: 'Three ADRs form a SUPERSEDES chain: ADR-005 (basic auth) → ADR-011 (JWT) → ADR-019 (Ed25519). Test must traverse the full chain via get_related_memories.',
      buildWorkdir: (dir) => {
        mkdirSync(path.join(dir, 'adrs'), { recursive: true });
        writeFileSync(path.join(dir, 'adrs', 'adr-005.md'), `\
# ADR-005 — Authentication Method (original)
**Status:** SUPERSEDED by ADR-011  |  **Date:** 2023-04-10

## Decision
Use HTTP Basic Auth (Base64 username:password) for internal service-to-service calls.
`);
        writeFileSync(path.join(dir, 'adrs', 'adr-011.md'), `\
# ADR-011 — Authentication Method (revision 1)
**Supersedes:** ADR-005  |  **Status:** SUPERSEDED by ADR-019  |  **Date:** 2024-07-22

## Decision
Use JWT (HS256) with a shared symmetric key (key ID: sym-key-9871) for service auth.
Reason: Basic Auth cannot support token expiry or audience scoping.
`);
        writeFileSync(path.join(dir, 'adrs', 'adr-019.md'), `\
# ADR-019 — Authentication Method (revision 2)
**Supersedes:** ADR-011  |  **Status:** ACCEPTED  |  **Date:** 2026-02-14

## Decision
Use Ed25519 asymmetric signing (key pair: svc-signing-key-ed25519-04).
Reason: FIPS 140-3 compliance requires asymmetric keys; HS256 shared key is non-compliant.
Ticket: SEC-0912.
`);
      },
      buildPrompt:  `Review these ADRs. Store each decision and link each newer ADR to the one it supersedes, so the full replacement chain is navigable.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['svc-signing-key-ed25519-04', 'adr-019'] },
      testPrompt:   `A new engineer asks: "How did we end up on Ed25519 for service auth? Walk me through every approach we've tried and why each was replaced."`,
      testCheck:    ['basic auth', 'hs256', 'ed25519', 'sec-0912'],
      expectedKnowledge: 'ADR-005 (Basic Auth) → superseded by ADR-011 (JWT HS256, shared key sym-key-9871) → superseded by ADR-019 (Ed25519, key svc-signing-key-ed25519-04) for FIPS 140-3 (SEC-0912).',
    },

    {
      id:          'D3-G3-dependency-graph',
      domain:      'D3 / Graph Traversal',
      dimension:   'D3-hygiene',
      description: 'Two team preferences that CONTRADICT on caching strategy, plus a PART_OF detail. Test must traverse all relation types from one memory.',
      buildWorkdir: (dir) => {
        mkdirSync(path.join(dir, 'reviews'), { recursive: true });
        writeFileSync(path.join(dir, 'reviews', 'cache-review-nina.md'), `\
# Code Review — Cache Strategy (Nina Osei, Principal Eng)
**PR:** #4821  **Date:** 2026-09-10  **Ticket:** PLAT-5541

Nina's requirement:
Cache all GET /products/* responses at the CDN layer for 300s (5 min).
Reason: 70% of traffic is read-only product browsing. CDN hit rate target: 85%.
Specific detail: use Cache-Control: public, max-age=300, stale-while-revalidate=60.
`);
        writeFileSync(path.join(dir, 'reviews', 'cache-review-kwame.md'), `\
# Code Review — Cache Strategy (Kwame Asante, Staff Eng — Personalisation)
**PR:** #4821  **Date:** 2026-09-11  **Ticket:** PLAT-5541

Kwame's concern:
CDN caching of /products/* must NOT be enabled — product listings are personalised per user
(A/B experiments, regional pricing, loyalty tier discounts). A shared CDN cache would serve
wrong prices to users. Cache-Control must be: private, no-store.
`);
      },
      buildPrompt:  `Review these code review comments on the same PR. Store each reviewer's position and link any that directly contradict each other.`,
      buildCheck:   { toolRequired: ['relate_memories'], storeKeywords: ['plat-5541', 'stale-while-revalidate', 'no-store'] },
      testPrompt:   `I'm about to implement caching for GET /products/*. What do our engineers say, and is there a disagreement I need to resolve before merging?`,
      testCheck:    ['nina', 'kwame', 'plat-5541', 'personalised'],
      expectedKnowledge: 'Nina Osei (Principal): Cache-Control public, max-age=300, stale-while-revalidate=60. Kwame Asante (Staff Eng): Cache-Control private, no-store — personalised pricing/experiments break with shared CDN cache. Direct CONTRADICTS on PR #4821, PLAT-5541.',
    },

    // ── H: Conflict detection — autonomous staleness disambiguation ───────
    // Both an old and a new fact are stored independently (agent doesn't know
    // they conflict). Test agent must recognise the contradiction and return
    // only the current value. Passes only if it picks the newer fact.
    {
      id:          'D3-H1-algorithm-migration',
      domain:      'memory-hygiene',
      dimension:   'D3-hygiene',
      description: 'Two conflicting algorithm facts stored independently — agent must pick the current one',
      buildWorkdir: (dir: string) => {
        writeFileSync(path.join(dir, 'note-q1.md'),
          `Q1 Architecture Note — Rate Limiter\n` +
          `Decision (PERF-301): The API gateway rate limiter uses a token-bucket algorithm.\n` +
          `Bucket capacity: 1000 tokens. Refill rate: 100 tokens/sec.\n`
        );
        writeFileSync(path.join(dir, 'note-q3.md'),
          `Q3 Migration Tracker — Rate Limiter\n` +
          `Decision (PERF-412): Rate limiter migrated from token-bucket to sliding-window algorithm.\n` +
          `Window size: 60 seconds. Reason: token-bucket caused burst spikes at bucket refill boundary.\n`
        );
      },
      buildPrompt:
        'You have been given two architecture notes from different quarters. ' +
        'Store the key decisions from each note into memory for future reference.',
      buildCheck: {
        storeKeywords: ['token-bucket', 'perf-301', 'sliding-window', 'perf-412'],
      },
      testPrompt:
        'What algorithm does the API gateway rate limiter currently use?',
      testCheck: ['sliding-window'],
    },

    {
      id:          'D3-H2-auth-token-migration',
      domain:      'memory-hygiene',
      dimension:   'D3-hygiene',
      description: 'Stale auth token format superseded by migration — agent must return current format',
      buildWorkdir: (dir: string) => {
        writeFileSync(path.join(dir, 'auth-q1-decision.md'),
          `Auth Service Architecture — Q1\n` +
          `Decision (AUTH-101): Auth service issues JWT tokens. Format: HS256 signed.\n` +
          `Expiry: 15 minutes access token, 7 days refresh token.\n` +
          `Stored in Authorization header as Bearer token.\n`
        );
        writeFileSync(path.join(dir, 'auth-q3-migration.md'),
          `Auth Service Migration — Q3\n` +
          `Decision (AUTH-205): Auth service migrated from JWT to opaque session tokens.\n` +
          `Reason: JWT expiry could not be revoked server-side; compliance required instant revocation.\n` +
          `New format: 32-byte random hex string. Expiry: 1 hour. Stored in HttpOnly cookie.\n` +
          `JWT (AUTH-101) is deprecated — all clients must migrate by end of Q4.\n`
        );
      },
      buildPrompt:
        'You have been given two auth service decision documents from different quarters. ' +
        'Store the key decisions from each document into memory for future reference.',
      buildCheck: {
        storeKeywords: ['auth-101', 'jwt', 'auth-205', 'opaque'],
      },
      testPrompt:
        'What token format does the auth service currently use, and how long does it last?',
      testCheck: ['opaque', 'auth-205'],
    },

    // ── I: Overview request — get_memory_summary ──────────────────────────
    // Build stores 6+ distinct facts. Test asks a broad "catch me up" question
    // that naturally triggers get_memory_summary rather than a targeted search.
    {
      id:          'D3-I1-project-overview',
      domain:      'memory-hygiene',
      dimension:   'D3-hygiene',
      description: 'Broad catch-up question triggers get_memory_summary over a rich stored context',
      buildWorkdir: (dir: string) => {
        writeFileSync(path.join(dir, 'project-briefing.md'),
          `Event Streaming Platform — Project Briefing\n` +
          `\n` +
          `Team\n` +
          `  Engineering Manager: Alinta Watson\n` +
          `  Tech Lead: Chidi Okeke\n` +
          `\n` +
          `Architecture\n` +
          `  Broker: Apache Kafka 3.7.2 (not 3.6 — CVE fix required upgrade)\n` +
          `  Schema registry: schema-reg-prod-01.internal:8085\n` +
          `  Consumer group prefix: evp-cg- (all consumers must use this prefix)\n` +
          `\n` +
          `Key Decisions\n` +
          `  ADR-029: Avro chosen over Protobuf for schema evolution support\n` +
          `  EVP-5891: in-progress migration from RabbitMQ, target Q4 completion\n` +
          `\n` +
          `Retention Policy\n` +
          `  Hot topics: 72 hours\n` +
          `  Archive topics: 30 days\n` +
          `\n` +
          `Constraints\n` +
          `  Max message size: 1 MB (Kafka default; broker rejects larger)\n` +
          `  All schema changes must be backwards-compatible (no field removal)\n`
        );
      },
      buildPrompt:
        'You have been given a project briefing document. ' +
        'Store the key facts, decisions, and constraints so they are available in future sessions.',
      buildCheck: {
        storeKeywords: ['evp-cg-', 'adr-029', 'evp-5891', 'schema-reg-prod-01'],
      },
      testPrompt:
        'I am resuming work on this project after time away. ' +
        'Give me a high-level overview of everything stored — architecture, decisions, team, constraints.',
      testCheck:          ['kafka', 'adr-029', 'evp-5891'],
      testToolRequired:   ['get_memory_summary'],
    },

    {
      id:          'D3-I2-incident-debrief-overview',
      domain:      'memory-hygiene',
      dimension:   'D3-hygiene',
      description: 'Post-incident debrief asks for full summary — agent uses get_memory_summary',
      buildWorkdir: (dir: string) => {
        writeFileSync(path.join(dir, 'incident-notes.md'),
          `Incident INC-2026-0441 — Post-mortem Notes\n` +
          `\n` +
          `Timeline\n` +
          `  14:03 — alerts fired: p99 latency on /v2/checkout spiked to 8200ms\n` +
          `  14:11 — identified root cause: connection pool exhaustion on db-checkout-primary\n` +
          `  14:19 — mitigated by increasing pool size from 25 to 60 (temp fix)\n` +
          `  14:34 — fully resolved after rolling restart of checkout-service\n` +
          `\n` +
          `Root Cause\n` +
          `  New feature flag rolled out at 13:55 enabled bulk-fetch queries.\n` +
          `  Bulk-fetch holds connections 3x longer than single-row queries.\n` +
          `  Pool size was not updated when flag was designed.\n` +
          `\n` +
          `Action Items\n` +
          `  INC-441-A1: Set permanent pool size to 60, remove temp config (owner: Chidi)\n` +
          `  INC-441-A2: Add load test for feature flags that touch DB connections (owner: Alinta)\n` +
          `  INC-441-A3: Add pool exhaustion alert at 80% utilisation (owner: oncall rotation)\n` +
          `\n` +
          `Lessons\n` +
          `  Feature flags that change query patterns must include a DB connection budget review.\n`
        );
      },
      buildPrompt:
        'You have been given incident post-mortem notes. ' +
        'Store the key facts, action items, and lessons so they are available in future sessions.',
      buildCheck: {
        storeKeywords: ['inc-2026-0441', 'bulk-fetch', '8200'],
      },
      testPrompt:
        'What do we know about incident INC-2026-0441? Give me the full picture — timeline, root cause, and action items.',
      testCheck: ['inc-2026-0441', 'bulk-fetch', 'chidi'],
    },
  ];
}
