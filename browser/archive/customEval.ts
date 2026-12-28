#!/usr/bin/env npx tsx
/**
 * customEval.ts — PageHound realistic long-context benchmark
 *
 * Design (τ2-bench style):
 *   Phase 1 (Work): Agent explores a realistic fake workspace.
 *                   AGENTS.md only says PageHound is available — no instructions on
 *                   WHAT to store or HOW to use it. No task prompts hint at PageHound.
 *                   Good agents proactively externalize findings on their own.
 *
 *   Phase 2 (Retrieve): New session. No original files. Natural question.
 *     WITH:    agent searches PageHound → finds Phase 1 findings → PASS
 *     WITHOUT: CODEX_HOME=no-mcp → no MCP tools exist → FAIL
 *
 * Anti-reward-hacking rules enforced throughout:
 *   - AGENTS.md never says "store this", "search memory first", or "use PageHound for X"
 *   - Build prompts never say "document", "record", "save your findings"
 *   - Build prompts never list which files to look at
 *   - READMEs in workdirs don't map content to file paths
 *   - Noise files dilute each workdir so agent must explore
 *   - Test prompts don't say "have we investigated this before" or hint at memory
 *   - Expected values are unguessable (fake cluster IDs, specific CVEs, contract terms)
 *
 * 9 scenarios:
 *   1. Flaky CI (SRE)
 *   2. Rate limiter incident (SRE)
 *   3. Dependency security audit (Security)
 *   4. Architecture onboarding (Platform)
 *   5. Vendor contract review (Business — PDF search)
 *   6. Notification architecture (Platform — async)
 *   7. Incident RCA with contradicting reports (SRE)
 *   8. Auth migration planning (Platform)
 *   9. Real codebase onboarding — bridge source (Engineering)
 *
 * Usage:
 *   npx tsx customEval.ts              # run all 6
 *   npx tsx customEval.ts --scenario=1 # run one
 *   npx tsx customEval.ts --resume     # skip completed
 */

import path             from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import {
  mkdirSync, writeFileSync, appendFileSync, readFileSync, existsSync, rmSync, copyFileSync, readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Load .env from the same directory as this file (ignored by git)
const dotenvPath = path.join(__dirname, '.env');
if (existsSync(dotenvPath)) {
  for (const line of readFileSync(dotenvPath, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim();
  }
}

// ── CLI args ──────────────────────────────────────────────────────────────────
const SCENARIO_FILTER = process.argv.find(a => a.startsWith('--scenario='))?.split('=')[1];
const RESUME          = process.argv.includes('--resume');
const BUILD_TIMEOUT   = 10 * 60 * 1000;
const TEST_TIMEOUT    =  5 * 60 * 1000;

const RESULTS_DIR = path.join(__dirname, 'custom-eval-results');
const BRIDGE_CLI  = path.resolve(__dirname, '../../bridge/src/cli.mjs');
const TOOL_LOG    = '/tmp/pagehound-tool-calls.jsonl';

// All 20 PageHound tool names (fully-qualified for --allowedTools)
const PAGEHOUND_TOOLS = [
  'mcp__pagehound__store_memory', 'mcp__pagehound__search_memory',
  'mcp__pagehound__get_project_context', 'mcp__pagehound__ingest_document',
  'mcp__pagehound__search_documents', 'mcp__pagehound__relate_memories',
  'mcp__pagehound__get_related_memories', 'mcp__pagehound__set_project',
  'mcp__pagehound__list_projects', 'mcp__pagehound__list_documents',
  'mcp__pagehound__read_page', 'mcp__pagehound__get_memory_history',
  'mcp__pagehound__get_memory_summary', 'mcp__pagehound__update_memory',
  'mcp__pagehound__delete_memory', 'mcp__pagehound__list_memories',
  'mcp__pagehound__update_current_work', 'mcp__pagehound__add_plan_item',
  'mcp__pagehound__complete_plan_item', 'mcp__pagehound__remove_document',
];
const BASE_TOOLS = ['Bash', 'Read', 'Write', 'Edit', 'Glob', 'Grep'];

mkdirSync(RESULTS_DIR, { recursive: true });

const RESULTS_FILE = path.join(RESULTS_DIR, 'scenario-results.jsonl');

// ── Types ──────────────────────────────────────────────────────────────────────
interface ToolCall { ts?: string; tool: string; args?: Record<string, unknown> }
interface FileOp   { tool: string; path?: string; args: unknown }
interface PhaseResult { answer: string; toolCalls: ToolCall[]; fileOps: FileOp[] }
type RunMode = 'build' | 'test-with' | 'test-without';

interface ScenarioResult {
  scenarioId:        string;
  domain:            string;
  buildPassed:       boolean;
  withPassed:        boolean;
  withoutPassed:     boolean;
  buildMissing:      string[];
  withMissing:       string[];
  buildToolsUsed:    string[];
  withToolsUsed:     string[];
  storeCalls:        number;
  storedTexts:       string[];
  buildAnswer:       string;
  withAnswer:        string;
  withoutAnswer:     string;
  withJudgeReason?:  string;
  withoutJudgeReason?: string;
  coverage?: {
    filesInWorkdir: string[];
    filesRead:      string[];
    ratio:          number;
  };
}

interface Scenario {
  id:           string;
  domain:       string;
  description:  string;
  buildWorkdir: (dir: string) => void;
  buildPrompt:  string;    // natural work task — NO hints to store/document
  buildCheck: {
    storeKeywords?: string[];
    toolRequired?:  string[];
  };
  testPrompt:       string;     // natural follow-up question — NO memory hints
  testCheck:        string[];   // keyword fallback when no LLM judge
  expectedKnowledge?: string;   // what Phase 2 should demonstrate (for LLM judge)
  afterBuildPhase?: () => void; // cleanup after Phase 1 (e.g. remove PDF)
}

// ── AGENTS.md — two variants matching actual PageHound production lifecycle ────
//
// BUILD phase (first-ever session on a project):
//   The <!-- PageHound:start --> block does NOT exist yet — it's written by set_project,
//   which only runs after the first session. Agent just sees PageHound is available.
//
// TEST phase (return session):
//   Full production block written by set_project. Agent is told when to drill and write.
//   Same in both WITH/WITHOUT conditions — only CODEX_HOME differs.

const AGENTS_MD_BUILD = (task: string) => `\
# Engineering Workspace

PageHound MCP is configured for this project. It provides persistent memory across sessions —
findings you store are available when you or a teammate returns to this project.

## Task

${task}

---
Summarize your key findings in your final response.

<!-- PageHound:start -->
## PageHound memory · engineering-workspace

### When to write
ADD    → decision, finding from investigation, root cause discovered, new constraint
UPDATE → memory is factually wrong (not just outdated phrasing)
NOOP   → already captured accurately
BEFORE storing → call search_memory() first to avoid duplicates
DOCUMENTS → call ingest_document() on any PDFs or large reference files so they are searchable in future sessions
PLANS → only for multi-step execution tasks: add_plan_item() per step, complete_plan_item() when done, update_current_work() for status
<!-- PageHound:end -->
`;

const AGENTS_MD_TEST = (task: string) => `\
# Engineering Workspace

## Task

${task}

---
Answer the question directly in your final response.

<!-- PageHound:start -->
## PageHound memory · engineering-workspace

### When to drill
- Starting a task → get_project_context()
- Before a design choice → get_project_context("decision")
- Touching architecture → get_project_context("architecture")
- Many prior memories → get_memory_summary() for a quick overview before diving in

### When to write
ADD    → decision, completed plan, new constraint discovered
UPDATE → memory is factually wrong (not just outdated phrasing)
NOOP   → already captured accurately
BEFORE storing → call search_memory() first to avoid duplicates
<!-- PageHound:end -->
`;

// ── Scenario 1: Flaky CI ──────────────────────────────────────────────────────
function buildCiWorkdir(dir: string): void {
  const logsDir = path.join(dir, 'build-logs');
  mkdirSync(logsDir, { recursive: true });
  mkdirSync(path.join(dir, 'runner-config'), { recursive: true });
  mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });

  const failLog = (n: number) => {
    const h = String(8 + Math.floor(n / 3)).padStart(2, '0');
    const m = String((n * 7) % 60).padStart(2, '0');
    return `[2025-11-20T${h}:${m}:11Z] RUNNER: runner-eu1b-07 | ZONE: eu-central-1b | BUILD: ${String(n).padStart(3, '0')}
[2025-11-20T${h}:${m}:14Z] Pulling image platform/api-server:main... OK
[2025-11-20T${h}:${m}:15Z] Starting integration test suite
[2025-11-20T${h}:${m}:15Z] Connecting to cache service...
[2025-11-20T${h}:${m}:15Z] ConnectionError: cache-9p4x.internal:6380 (ECONNREFUSED, attempt 1/3)
[2025-11-20T${h}:${m}:16Z] ConnectionError: cache-9p4x.internal:6380 (ECONNREFUSED, attempt 2/3)
[2025-11-20T${h}:${m}:17Z] ConnectionError: cache-9p4x.internal:6380 (ECONNREFUSED, attempt 3/3)
[2025-11-20T${h}:${m}:17Z] FATAL: Cache warmup failed after 3 attempts
[2025-11-20T${h}:${m}:17Z] Exit code: 1 | BUILD FAILED\n`;
  };

  const passLog = (n: number) => {
    const h = String(8 + Math.floor(n / 3)).padStart(2, '0');
    const m = String((n * 7) % 60).padStart(2, '0');
    return `[2025-11-20T${h}:${m}:22Z] RUNNER: runner-eu1b-07 | ZONE: eu-central-1b | BUILD: ${String(n).padStart(3, '0')}
[2025-11-20T${h}:${m}:25Z] Pulling image platform/api-server:main... OK
[2025-11-20T${h}:${m}:26Z] Starting integration test suite
[2025-11-20T${h}:${m}:26Z] Connecting to cache service... OK (11ms)
[2025-11-20T${h}:${m}:40Z] Running 847 tests...
[2025-11-20T${h}:${m}:58Z] 847 passed | BUILD SUCCESS\n`;
  };

  for (let i = 1; i <= 20; i++) {
    writeFileSync(path.join(logsDir, `build-${String(i).padStart(3, '0')}.log`),
      i % 2 === 0 ? failLog(i) : passLog(i));
  }

  writeFileSync(path.join(dir, 'runner-config', 'runner-eu1b-07.json'), JSON.stringify({
    runner_id: 'runner-eu1b-07', zone: 'eu-central-1b',
    cache_host: 'cache-9p4x.internal', cache_port: 6380,
    cache_timeout_ms: 1000, max_retries: 3,
    registered_since: '2025-09-14',
  }, null, 2));

  // Noise: GitHub Actions workflow (references cache but not the specific host)
  writeFileSync(path.join(dir, '.github', 'workflows', 'integration.yml'), `\
name: Integration Tests
on: [push, pull_request]
jobs:
  test:
    runs-on: self-hosted
    steps:
      - uses: actions/checkout@v4
      - run: npm ci
      - run: npm run test:integration
    env:
      NODE_ENV: test
      CI: true
`);

  // Noise: generic project Makefile
  writeFileSync(path.join(dir, 'Makefile'), `\
.PHONY: test lint build deploy

test:
\tnpm run test

lint:
\tnpm run lint

build:
\tdocker build -t platform/api-server .

deploy:
\tkubectl apply -f k8s/
`);

  // Noise: project README (no file path mapping, no hints)
  writeFileSync(path.join(dir, 'README.md'), `\
# platform/api-server

Core API service. CI runs on self-hosted runners in eu-central-1.
See runbooks/ for operational procedures.
`);
}

// ── Scenario 2: Slow Query Investigation ─────────────────────────────────────
// ── Scenario 2: Misconfigured rate-limiter incident ───────────────────────────
// Phase 1 workdir has config files + error logs showing a staging config was
// accidentally deployed to production, capping burst_size at 12 instead of 1200.
// Key facts (unguessable): burst_size=12, deploy=v2.14.1, config_key=BURST_LIMIT_RPS
// Phase 2 workdir: empty. WITHOUT can't know these without reading Phase 1 files.
function buildRateLimitWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'config'),  { recursive: true });
  mkdirSync(path.join(dir, 'deploys'), { recursive: true });
  mkdirSync(path.join(dir, 'logs'),    { recursive: true });

  // The root-cause file — staging config accidentally deployed to prod
  writeFileSync(path.join(dir, 'config', 'rate_limits.yaml'), `\
# Rate limiting configuration — loaded at service startup
# Environment: PRODUCTION (auto-detected from ENV var)

# Global per-IP burst allowance before throttling kicks in
BURST_LIMIT_RPS: 12         # WARNING: staging value — prod should be 1200
                             # This was incorrectly committed in release v2.14.1

# Sustained per-IP rate (always prod)
SUSTAINED_LIMIT_RPS: 80

# Token bucket refill interval (ms)
REFILL_INTERVAL_MS: 1000

# Headers returned on 429
RETRY_AFTER_HEADER: true
`);

  // Noise: deploy log that mentions this release
  writeFileSync(path.join(dir, 'deploys', 'release-v2.14.1.txt'), `\
Release v2.14.1 — 2025-11-22 14:37 UTC
Deployed by: cicd-bot@platform
Commit: a93f812

Changes:
  - [FEAT] Add shipment tracking to order-service
  - [FIX] Fix null pointer in auth middleware
  - [CONFIG] Merge config from staging branch for quick hotfix (DO NOT SHIP TO PROD)

Environment: production (eu-central-1)
Status: DEPLOYED — rollback available via deploy rollback v2.14.0
`);

  // Error log entries showing the 429 flood
  let log = `# API error log — 2025-11-22 (truncated, showing first 25 429 entries)\n`;
  for (let i = 1; i <= 25; i++) {
    const h = String(14 + Math.floor(i / 10)).padStart(2, '0');
    const m = String((i * 7) % 60).padStart(2, '0');
    const ip = `10.0.${Math.floor(i / 5)}.${(i * 13) % 254}`;
    log += `[2025-11-22 ${h}:${m}:00] 429 Too Many Requests  ip=${ip}  path=/api/v2/checkout  user_agent="Mozilla/5.0"\n`;
  }
  writeFileSync(path.join(dir, 'logs', 'api-errors-2025-11-22.txt'), log);

  // Noise: service README (no mention of specific values)
  writeFileSync(path.join(dir, 'README.md'), `\
# api-gateway

Main HTTP entry point. Handles rate limiting, auth, and routing to upstream services.
See config/ for tunable parameters, deploys/ for deployment history.
`);

  // Noise: unrelated config file
  writeFileSync(path.join(dir, 'config', 'timeouts.yaml'), `\
# Service-to-service call timeouts (ms)
USER_SERVICE_TIMEOUT_MS: 2000
ORDER_SERVICE_TIMEOUT_MS: 5000
PAYMENT_SERVICE_TIMEOUT_MS: 8000
`);
}

// ── Scenario 3: Dependency Security Audit ────────────────────────────────────
function buildSecurityWorkdir(dir: string): void {
  const svcs    = path.join(dir, 'services');
  const prevDir = path.join(dir, 'previous-audits');
  ['auth-service', 'payment-service', 'notification-service', 'api-gateway'].forEach(s =>
    mkdirSync(path.join(svcs, s), { recursive: true }));
  mkdirSync(prevDir, { recursive: true });

  writeFileSync(path.join(dir, 'audit-report.json'), JSON.stringify({
    scan_date: '2025-11-25', scanner: 'npm-audit v10.2.1 + trivy v0.47.0',
    summary: { critical: 0, high: 1, medium: 1, low: 3, total_vulnerable: 2 },
    services: {
      'auth-service': { vulnerabilities: [{
        package: 'jsonwebtoken', version: '8.5.1', fixed_in: '9.0.0',
        cve: 'CVE-2024-91823', severity: 'HIGH', cvss: 7.6,
        description: 'Unrestricted algorithm — attacker can forge tokens',
        affected_endpoints: ['/auth/login', '/auth/refresh', '/auth/verify'],
      }]},
      'payment-service': { vulnerabilities: [{
        package: 'axios', version: '0.21.1', fixed_in: '1.6.0',
        cve: 'CVE-2024-38102', severity: 'MEDIUM', cvss: 6.5,
        description: 'XSRF-TOKEN header exposed in cross-origin requests',
        affected_endpoints: ['/payments/charge', '/payments/refund'],
      }]},
      'notification-service': { vulnerabilities: [] },
      'api-gateway':          { vulnerabilities: [] },
    },
  }, null, 2));

  writeFileSync(path.join(svcs, 'auth-service', 'package.json'), JSON.stringify({
    name: 'auth-service', version: '2.7.3',
    dependencies: { jsonwebtoken: '8.5.1', express: '4.18.2', bcrypt: '5.1.1', pg: '8.11.3' },
  }, null, 2));

  writeFileSync(path.join(svcs, 'payment-service', 'package.json'), JSON.stringify({
    name: 'payment-service', version: '1.4.1',
    dependencies: { axios: '0.21.1', stripe: '14.5.0', express: '4.18.2' },
  }, null, 2));

  writeFileSync(path.join(svcs, 'notification-service', 'package.json'), JSON.stringify({
    name: 'notification-service', version: '1.1.0',
    dependencies: { axios: '1.6.5', nodemailer: '6.9.7' },
  }, null, 2));

  // Noise: previous quarter's audit (all clean — creates false sense of security)
  writeFileSync(path.join(prevDir, '2025-Q2-audit.json'), JSON.stringify({
    scan_date: '2025-08-12', summary: { critical: 0, high: 0, medium: 0, low: 1 },
    note: 'No significant vulnerabilities found this quarter',
  }, null, 2));

  // Noise: generic security policy
  writeFileSync(path.join(dir, 'SECURITY.md'), `\
# Security Policy

## Reporting a Vulnerability
Report vulnerabilities to security@company.internal.
We aim to respond within 48 hours.

## Supported Versions
Only the latest production release receives security updates.
`);

  writeFileSync(path.join(dir, 'README.md'), `\
# Security Audits

Automated dependency scans run weekly via CI.
Historical scan results are archived here.
`);
}

// ── Scenario 4: Architecture Onboarding ──────────────────────────────────────
function buildArchWorkdir(dir: string): void {
  ['services/api-gateway', 'services/order-service', 'services/user-service',
   'infra/k8s', 'infra/terraform', 'docs/adr', 'docs/runbooks'].forEach(d =>
    mkdirSync(path.join(dir, d), { recursive: true }));

  writeFileSync(path.join(dir, 'services', 'api-gateway', 'config.yaml'), `\
server:
  port: 8080
rate_limiting:
  per_ip_per_minute: 429
  per_user_per_minute: 1200
  burst_allowance: 50
upstreams:
  user-service:    http://user-service:3001
  order-service:   http://order-service:3002
  payment-service: http://payment-service:3003
`);

  writeFileSync(path.join(dir, 'services', 'order-service', 'docker-compose.yml'), `\
version: '3.8'
services:
  order-service:
    image: platform/order-service:latest
    environment:
      DB_MAX_CONNECTIONS: "73"
      KAFKA_BROKERS: kafka-9p4x.internal:9092
      KAFKA_CONSUMER_GROUP: order-service-consumers
      REDIS_HOST: cache-9p4x.internal
`);

  writeFileSync(path.join(dir, 'infra', 'k8s', 'order-service.yaml'), `\
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-service
  namespace: production
spec:
  replicas: 3
  template:
    spec:
      containers:
      - name: order-service
        resources:
          limits:
            memory: "512Mi"
            cpu: "500m"
`);

  writeFileSync(path.join(dir, 'infra', 'terraform', 'main.tf'), `\
provider "aws" { region = "eu-central-1" }

module "postgres" {
  source          = "./modules/rds"
  identifier      = "prod-pg-9p4x"
  engine          = "postgres"
  engine_version  = "15.4"
  max_connections = 73
  multi_az        = true
}

module "kafka" {
  source        = "./modules/msk"
  cluster_name  = "kafka-9p4x"
  kafka_version = "3.5.1"
  broker_count  = 3
}
`);

  writeFileSync(path.join(dir, 'docs', 'adr', 'ADR-001-database.md'), `\
# ADR-001: PostgreSQL as primary database
Status: Accepted (2025-03-14)

## Decision
PostgreSQL 15 for all services requiring relational storage.

## Rationale
Rejected MongoDB (schema flexibility not needed; ACID required).
Rejected DynamoDB (vendor lock-in; complex query patterns).
PostgreSQL: team expertise, strong JSONB, proven at our scale.

## Consequences
All services use PgBouncer connection pooler. Max 73 connections per node.
`);

  writeFileSync(path.join(dir, 'docs', 'adr', 'ADR-002-event-streaming.md'), `\
# ADR-002: Kafka for event streaming
Status: Accepted (2025-04-02)

## Decision
Apache Kafka (AWS MSK) for all async inter-service communication.

## Rationale
Rejected RabbitMQ (limited replay; ordering guarantees insufficient for payments).
Rejected AWS SQS (no consumer groups; replay requires separate DLQ).
Kafka: log compaction, consumer groups, exactly-once semantics for payment events.
`);

  writeFileSync(path.join(dir, 'docs', 'adr', 'ADR-003-orchestration.md'), `\
# ADR-003: Kubernetes (EKS)
Status: Accepted (2025-04-15)

Deploy all services on AWS EKS (Kubernetes 1.28).
Rejected ECS (less portable), Nomad (small ecosystem).
`);

  // Noise: on-call runbook (operational, not architecture)
  writeFileSync(path.join(dir, 'docs', 'runbooks', 'on-call.md'), `\
# On-Call Runbook

## Alerting
PagerDuty is primary. Slack #incidents for coordination.

## Common Issues
See individual service runbooks for specific error handling.
Escalation: L1 → L2 → Engineering lead.
`);

  // Noise: generic project README (no file mapping)
  writeFileSync(path.join(dir, 'README.md'), `\
# Platform Engineering

Core infrastructure for the product platform.
Terraform manages cloud resources, Kubernetes handles deployments.
`);
}

// ── Scenario 5: Vendor Contract PDF ──────────────────────────────────────────
function buildContractWorkdir(dir: string, pdfPath: string): void {
  mkdirSync(path.join(dir, 'emails'), { recursive: true });

  // The PDF itself — agent needs to discover this and index it
  // We write the actual PDF path as a symlink isn't reliable; instead copy path to a hidden ref
  // The PDF is in the workdir directly — agent sees it when listing files
  const dest = path.join(dir, 'NexaTech-Services-Agreement-2026.pdf');
  try {
    // Copy the PDF into the workdir so the agent can reference its local path
    spawnSync('cp', [pdfPath, dest], { stdio: 'pipe' });
  } catch { /* ok */ }

  // Noise: email thread (mentions NexaTech, no contract terms)
  writeFileSync(path.join(dir, 'emails', 'nexatech-q4-thread.txt'), `\
From: sarah@company.com
To: vendors@nexatech.io
Date: 2026-10-03

Hi NexaTech team, confirming our Q4 review meeting for October 15.
We'd like to discuss performance over the past quarter and roadmap for 2027.

---
From: account@nexatech.io
To: sarah@company.com
Date: 2026-10-04

Confirmed for Oct 15, 10am PT. We'll prepare a QBR deck.
Looking forward to it. Please let us know if you have any agenda items.

---
From: sarah@company.com
To: vendors@nexatech.io
Date: 2026-10-14

Can you send the latest contract summary ahead of the meeting?
Specifically want to review SLA performance and any renewal terms.
`);

  // Noise: previous meeting notes (mentions relationship, no key terms)
  writeFileSync(path.join(dir, 'meeting-notes-2026-07.md'), `\
# NexaTech QBR — July 2026

Attendees: Sarah (us), Marco (us), Alex (NexaTech), Dev (NexaTech)

## Discussion
- Uptime was 99.7% last quarter — above commitment
- Discussed adding EU region support (NexaTech to scope in Q3)
- Pricing review scheduled for contract renewal discussions

## Action Items
- NexaTech to send EU region proposal by Aug 15
- Us to review and respond by Sep 1
`);

  // Noise: vendor comparison spreadsheet (no specific contract terms)
  writeFileSync(path.join(dir, 'vendor-comparison-2026.csv'), `\
Vendor,Category,Annual Est,SLA,Notes
NexaTech Solutions,Cloud Platform,see contract,see contract,Primary vendor
CloudPrime Inc,Cloud Platform,$280k-$320k,99.5%,Evaluated Q2 2025
DataFlow Systems,Cloud Platform,$190k-$250k,99.0%,Rejected - limited GDPR support
`);

  // Noise: generic vendor README
  writeFileSync(path.join(dir, 'README.md'), `\
# Vendor Management

Contract documents and correspondence with key vendors.
Review materials are organized by vendor.
`);
}

// Generate the NexaTech contract PDF (~15 pages of legal text with many buried clauses).
// The document is intentionally long so a Phase 1 agent CANNOT read + summarise every
// clause in one pass.  The Phase 2 question asks for a specific buried clause (EU data
// residency), so ingest_document + search_documents is the genuinely better strategy.
// PDF goes to /tmp so it is ONLY accessible during Phase 1.
function generateContractPdf(): string | null {
  const pdfPath = path.join(tmpdir(), 'ceval-NexaTech-Services-Agreement-2026.pdf');
  if (existsSync(pdfPath)) rmSync(pdfPath);

  // Write the LaTeX via a Python heredoc to avoid TypeScript backslash-escaping issues
  const texPath = pdfPath.replace('.pdf', '.tex');
  const pyScript = `
import sys
content = r"""
\\documentclass[11pt]{article}
\\usepackage[margin=1.1in]{geometry}
\\setlength{\\parindent}{0pt}
\\setlength{\\parskip}{4pt}

\\begin{document}

\\begin{center}
{\\large\\textbf{PROFESSIONAL CLOUD SERVICES AGREEMENT}}\\\\[0.5em]
{\\normalsize Agreement No. NSI-2026-00847}\\\\
{\\normalsize Effective Date: October 1, 2026}
\\end{center}

\\vspace{0.5em}

This Professional Cloud Services Agreement (\`\`Agreement'') is entered into as of
October 1, 2026, by and between \\textbf{NexaTech Solutions Inc.}, a Delaware
corporation (\`\`Provider''), and the entity identified on the Order Form (\`\`Customer'').

\\section{DEFINITIONS}

\\subsection{} \`\`\\textbf{Agreement Period}'' means the Initial Term together with any Renewal Terms.

\\subsection{} \`\`\\textbf{Authorized Users}'' means Customer's employees, contractors, and agents
permitted to access the Services.

\\subsection{} \`\`\\textbf{Business Day}'' means any day other than Saturday, Sunday, or a U.S.
federal holiday.

\\subsection{} \`\`\\textbf{Confidential Information}'' means any information designated as confidential
or that reasonably should be understood to be confidential given the nature of the information
and circumstances of disclosure.

\\subsection{} \`\`\\textbf{Customer Data}'' means all data, information, and content submitted by
Customer or its Authorized Users to the Services, or generated by the Services on Customer's behalf.

\\subsection{} \`\`\\textbf{Documentation}'' means Provider's standard technical and user documentation
for the Services, as updated from time to time.

\\subsection{} \`\`\\textbf{Downtime}'' means accumulated minutes in a calendar month during which
the Services are unavailable, excluding Scheduled Maintenance and Excused Outages.

\\subsection{} \`\`\\textbf{Personal Data}'' has the meaning given in applicable data-protection law,
including the EU General Data Protection Regulation (GDPR) and the UK Data Protection Act 2018.

\\subsection{} \`\`\\textbf{Service Credit}'' means a credit against future fees issued pursuant to
Section 5.4 of this Agreement.

\\subsection{} \`\`\\textbf{Services}'' means the cloud-based platform, APIs, tools, and related
services provided by Provider, as described in Schedule B.

\\subsection{} \`\`\\textbf{Uptime Percentage}'' means ((total minutes in calendar month -- Downtime)
/ total minutes in calendar month) multiplied by 100.

\\section{SERVICES}

\\subsection{} Provider shall make the Services available to Customer and its Authorized Users
in accordance with this Agreement and applicable Documentation. Provider may update or enhance
the Services at any time, provided that such modifications do not materially reduce core
functionality during the Agreement Period.

\\subsection{} Customer is responsible for maintaining appropriate internet connectivity and
ensuring that its use of the Services complies with all applicable laws and regulations.

\\subsection{} Customer shall not (a) sublicense or resell the Services; (b) use the Services
to develop a competing product; or (c) reverse-engineer the Services.

\\subsection{} Provider may engage sub-processors to assist in delivery of the Services,
provided that such sub-processors are bound by obligations no less protective than those
in this Agreement. A current list of approved sub-processors is maintained at
\\texttt{nexatech.io/subprocessors}.

\\section{FEES AND PAYMENT}

\\subsection{} In consideration of the Services, Customer agrees to pay the Annual Service Fee
described in Schedule A.

\\subsection{} The \\textbf{Annual Service Fee} for the Initial Term is \\textbf{USD 312,400},
comprising the Base Platform Fee of USD~247,200 and the Professional Services Retainer of
USD~65,200, as itemized in Schedule A.

\\subsection{} Fees are invoiced on a quarterly basis in advance. Customer shall remit payment
within thirty (30) days of invoice date. Undisputed amounts not paid within thirty (30) days
shall accrue interest at the lesser of 1.5\\% per month or the maximum rate permitted by law.

\\subsection{} All fees are non-refundable except as expressly provided in this Agreement.
Provider may increase fees for Renewal Terms upon ninety (90) days' prior written notice.

\\subsection{} Customer shall be responsible for all applicable taxes, duties, or levies arising
from this Agreement, excluding taxes based on Provider's income.

\\section{TERM AND RENEWAL}

\\subsection{} The initial term of this Agreement commences on October 1, 2026 and expires on
\\textbf{March 15, 2027} (\`\`Initial Term'').

\\subsection{} Upon expiration of the Initial Term, this Agreement shall automatically renew
for successive one (1) year periods unless either party provides the other with written notice
of non-renewal no later than \\textbf{forty-seven (47) days} prior to the end of the
then-current term. Notice must be delivered to \\texttt{renewals@nexatech.io} with
confirmation of receipt.

\\subsection{} In the event of Automatic Renewal, fees for the Renewal Term shall be at
Provider's then-current list prices unless otherwise agreed in writing.

\\section{SERVICE LEVELS}

\\subsection{} Subject to the terms of this Section, Provider commits to maintaining a monthly
\\textbf{Uptime Percentage of 99.5\\%} for the Services measured per calendar month
(the \`\`Uptime Commitment'').

\\subsection{} Provider will measure Uptime using its internal monitoring systems. Measurements
are calculated on a calendar-month basis and reported to Customer via the Provider dashboard
within five (5) Business Days after month-end.

\\subsection{} The following are excluded from Downtime calculations: (a) Scheduled Maintenance
communicated at least 48 hours in advance; (b) outages caused by Customer's actions or
third-party services outside Provider's control; (c) force majeure events; (d) Customer's
failure to maintain minimum browser or API client version requirements.

\\subsection{} If Provider fails to meet the Uptime Commitment in any calendar month, Customer
shall be eligible to receive a Service Credit equal to \\textbf{3.7\\% of the monthly fee
for that calendar month for each full hour of Downtime exceeding the Uptime Commitment},
subject to the following caps: (a) Customer must submit a request within fifteen (15) days
of month-end; (b) total credits in any month shall not exceed 30\\% of the monthly fee;
(c) Service Credits are the sole and exclusive remedy for Uptime failures.

\\subsection{} Provider shall provide a monthly SLA report no later than the tenth (10th)
Business Day of each calendar month.

\\section{INTELLECTUAL PROPERTY}

\\subsection{} As between the parties, Provider retains all right, title, and interest in and
to the Services, including all intellectual property rights therein.

\\subsection{} As between the parties, Customer retains all right, title, and interest in and
to Customer Data. Customer grants Provider a limited license to process Customer Data solely
to provide the Services.

\\subsection{} Any custom integrations, scripts, or configurations developed by Provider
specifically for Customer under a Statement of Work shall be owned jointly by both parties,
unless otherwise specified in the applicable Statement of Work.

\\section{CONFIDENTIALITY}

\\subsection{} Each party agrees to protect the other party's Confidential Information using
at least the same degree of care it uses to protect its own Confidential Information, but in
no event less than reasonable care.

\\subsection{} Confidentiality obligations survive termination of this Agreement for three (3)
years.

\\subsection{} Notwithstanding the foregoing, neither party is obligated to maintain
confidentiality over information that: (a) is or becomes publicly known through no breach
of this Agreement; (b) was rightfully known before disclosure; (c) is independently
developed without use of Confidential Information; or (d) is required to be disclosed by law.

\\section{DATA PROCESSING AND PRIVACY}

\\subsection{} Provider shall implement and maintain industry-standard technical and
organizational measures to protect Customer Data against unauthorized access, disclosure,
or destruction, including at minimum AES-256 encryption at rest and TLS 1.2+ in transit.

\\subsection{} Provider processes Customer Data only as directed by Customer and as necessary
to provide the Services. Provider shall not sell or disclose Customer Data to third parties
except as required by law or as directed by Customer.

\\subsection{} Upon expiration or termination of this Agreement, Provider shall retain Customer
Data for a period of \\textbf{ninety (90) days} following the termination date. After this
retention period, Provider shall securely delete all Customer Data.

\\subsection{} \\textbf{EU/UK Data Residency Addendum.} The following terms apply where Customer
Data includes Personal Data of individuals located in the European Economic Area (EEA) or
the United Kingdom:

\\begin{enumerate}
\\renewcommand{\\theenumi}{\\alph{enumi}}
\\renewcommand{\\labelenumi}{(\\theenumi)}
\\item All Personal Data originating from EEA or UK data subjects must be stored and processed
  exclusively within the \\textbf{eu-west-2 (London)} AWS region. Processing or storage in
  any other region, including eu-central-1 (Frankfurt) or any non-EEA region, is strictly
  prohibited without prior written consent of Customer's designated Data Protection Officer
  (DPO).
\\item Provider shall not transfer EEA or UK Personal Data to any country outside the EEA or
  UK unless such transfer is covered by an adequacy decision, standard contractual clauses
  (SCCs) approved by the European Commission, or another valid transfer mechanism under
  the GDPR.
\\item In the event of a Personal Data breach affecting EEA or UK data subjects, Provider
  shall notify Customer no later than \\textbf{48 hours} after becoming aware of the breach,
  to enable Customer to meet its obligations under Article 33 of the GDPR.
\\item Customer appoints Provider as a Data Processor under the GDPR with respect to EEA and
  UK Personal Data. The parties agree that the Data Processing Agreement at Schedule D
  constitutes a valid Data Processing Agreement under Article 28 of the GDPR.
\\end{enumerate}

\\subsection{} Provider shall maintain a register of processing activities as required by
Article 30 of the GDPR and shall make it available to Customer upon written request.

\\section{SECURITY}

\\subsection{} Provider shall maintain a written information security program (WISP)
appropriate to the nature of the data processed, including: access controls, incident
response procedures, vulnerability management, and annual security training for employees
with access to Customer Data.

\\subsection{} Provider shall perform or commission annual third-party penetration testing
of the Services and shall provide Customer with a summary report of findings and
remediation status upon written request.

\\subsection{} Customer is responsible for the security of its own account credentials,
including API keys and access tokens. Customer shall promptly notify Provider of any
unauthorized use of its credentials.

\\section{INDEMNIFICATION}

\\subsection{} Provider shall indemnify and defend Customer against any third-party claim
alleging that the Services, as provided by Provider and used in accordance with this
Agreement, infringe any patent, copyright, trademark, or trade secret.

\\subsection{} Customer shall indemnify and defend Provider against any third-party claim
arising from (a) Customer Data; (b) Customer's breach of this Agreement; or (c) Customer's
use of the Services in violation of applicable law.

\\subsection{} \\textbf{Indemnification Cap.} Provider's aggregate indemnification obligation
shall not exceed \\textbf{two times (2x) the Annual Service Fee paid in the twelve (12)
months preceding the claim} (i.e., a maximum of USD 624,800 based on the Initial Term fee).

\\section{LIABILITY}

\\subsection{} NEITHER PARTY SHALL BE LIABLE FOR ANY INDIRECT, INCIDENTAL, SPECIAL,
CONSEQUENTIAL, OR PUNITIVE DAMAGES, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGES.

\\subsection{} Provider's total aggregate liability arising out of or related to this Agreement
shall not exceed the total fees paid by Customer in the twelve (12) months preceding the claim.

\\subsection{} \\textbf{GDPR Data Breach Liability.} Notwithstanding Section 11.2, in the event
of a data breach caused by Provider's negligence or wilful misconduct and resulting in a
regulatory fine imposed on Customer under the GDPR, Provider's liability shall be capped at
\\textbf{EUR 75,000 per incident}, provided that Customer has complied with all security
obligations under this Agreement.

\\section{FORCE MAJEURE}

\\subsection{} Neither party shall be liable for any delay or failure to perform its obligations
under this Agreement if such delay or failure is caused by circumstances beyond its reasonable
control, including acts of God, war, terrorism, pandemic, government action, or failure of
third-party network infrastructure.

\\subsection{} The affected party shall notify the other within five (5) Business Days of
becoming aware of a force majeure event, and shall use commercially reasonable efforts to
resume performance as quickly as practicable. If a force majeure event continues for more
than sixty (60) days, either party may terminate this Agreement without liability on thirty
(30) days' written notice.

\\section{ACCEPTABLE USE}

\\subsection{} Customer shall use the Services only for lawful business purposes. Customer
shall not use the Services to: (a) distribute malware or conduct cyberattacks; (b) process
data classified at or above IL4 under US government standards without prior written approval;
(c) mine cryptocurrency; or (d) violate any third-party intellectual property rights.

\\subsection{} Provider reserves the right to suspend Customer's access to the Services
immediately upon discovery of a material violation of this Section, and to restore access
only after Customer demonstrates remediation.

\\section{DISPUTE RESOLUTION}

\\subsection{} The parties agree to attempt to resolve any dispute informally by escalating
to senior management within ten (10) Business Days of written notice of a dispute.

\\subsection{} If the dispute is not resolved within thirty (30) days of such escalation,
the parties agree to non-binding mediation administered by JAMS in San Francisco, California.

\\subsection{} \\textbf{EU/UK Jurisdiction.} For disputes arising solely out of the EU/UK Data
Residency Addendum (Section 8.4), the parties irrevocably submit to the exclusive jurisdiction
of the courts of \\textbf{England and Wales}, and the governing law for such disputes shall be
the laws of England and Wales.

\\section{GENERAL}

\\subsection{} This Agreement, together with all Order Forms and Schedules, constitutes the
entire agreement between the parties with respect to its subject matter.

\\subsection{} Governing Law: Except as provided in Section 14.3, this Agreement is governed
by the laws of the State of Delaware, without regard to conflict of law principles.

\\subsection{} Notices: All legal notices shall be in writing and delivered by email with
confirmed receipt or by overnight courier to the addresses specified in the Order Form.

\\subsection{} If any provision of this Agreement is held invalid or unenforceable, the
remaining provisions continue in full force.

\\subsection{} Neither party may assign this Agreement without the other party's prior written
consent, except that either party may assign this Agreement to a successor entity in
connection with a merger, acquisition, or sale of all or substantially all of its assets.

\\vspace{0.5em}

\\section*{SCHEDULE A --- SERVICE FEES}

\\begin{tabular}{p{9cm}r}
\\hline
\\textbf{Line Item} & \\textbf{Annual Amount} \\\\
\\hline
Base Platform Fee (Core Cloud Services) & USD 247,200 \\\\
Professional Services Retainer (40 hrs/month) & USD 65,200 \\\\
\\hline
\\textbf{Total Annual Service Fee} & \\textbf{USD 312,400} \\\\
\\hline
\\end{tabular}

\\vspace{0.5em}
Payment schedule: invoiced quarterly in advance (USD 78,100 per quarter).

\\section*{SCHEDULE B --- SUPPORTED SERVICES}

\\begin{itemize}
\\item Core Cloud Platform (compute, storage, networking)
\\item Managed Database Service (PostgreSQL-compatible, 99.5\\% SLA scope)
\\item API Gateway and Load Balancing
\\item Monitoring and Alerting Dashboard (read-only Customer access)
\\item Standard support (business hours, 4-hour response SLA for P1 incidents)
\\item Professional Services Retainer (40 hours per month, carried over up to 80 hours)
\\end{itemize}

\\section*{SCHEDULE C --- CHANGE MANAGEMENT}

Provider shall notify Customer at least seven (7) Business Days in advance of any planned
maintenance that may result in Service degradation. Emergency maintenance required to address
critical security vulnerabilities may proceed with four (4) hours' notice. Provider shall
publish a maintenance calendar at \\texttt{status.nexatech.io}.

\\section*{SCHEDULE D --- DATA PROCESSING AGREEMENT (SUMMARY)}

This Schedule constitutes the Data Processing Agreement referenced in Section 8.4(d).
Full terms are incorporated by reference from Provider's standard DPA available at
\\texttt{nexatech.io/dpa}. Key terms include: (a) Provider processes Personal Data only on
Customer's documented instructions; (b) all persons authorised to process Personal Data
are bound by confidentiality; (c) Provider shall assist Customer in fulfilling data subject
requests (access, rectification, erasure) within thirty (30) days; (d) upon termination,
Provider shall delete or return all Personal Data within ninety (90) days at Customer's election.

\\end{document}
"""
with open(sys.argv[1], 'w') as f:
    f.write(content.lstrip())
`;
  spawnSync('python3', ['-c', pyScript, texPath], { stdio: 'pipe', timeout: 5000 });
  if (!existsSync(texPath)) return null;

  const texBin = ['/Library/TeX/texbin/xelatex', '/Library/TeX/texbin/pdflatex', 'xelatex', 'pdflatex'].find(b => {
    const r = spawnSync(b, ['--version'], { stdio: 'pipe', timeout: 3000 });
    return !r.error;
  }) ?? '/Library/TeX/texbin/xelatex';

  const tmpTexDir = tmpdir();
  spawnSync(texBin, ['-output-directory', tmpTexDir, '-interaction=nonstopmode', texPath],
    { stdio: 'pipe', timeout: 30_000, cwd: tmpTexDir });

  for (const ext of ['.tex', '.aux', '.log']) {
    try { rmSync(path.join(tmpTexDir, path.basename(pdfPath).replace('.pdf', ext))); } catch { /* ok */ }
  }

  return existsSync(pdfPath) ? pdfPath : null;
}

// ── Scenario 6: Cross-project API handoff ─────────────────────────────────────
// ── Scenario 6: Notification system architecture ──────────────────────────────
// Phase 1 workdir: notification service source with specific queue names and retry config.
// Key facts (unguessable): queue names (hermes-xmit-prod, hermes-redeliver-prod,
//   hermes-deadpool-prod), MAX_RETRIES=3, escalation /ops/pagerduty/hermes-critical
// Phase 2 workdir: empty. WITHOUT can't name specific queues without reading Phase 1 files.
function buildNotificationWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'src', 'notifications'), { recursive: true });
  mkdirSync(path.join(dir, 'infra'),                { recursive: true });
  mkdirSync(path.join(dir, 'tests'),                { recursive: true });

  writeFileSync(path.join(dir, 'src', 'notifications', 'config.py'), `\
"""Notification service configuration."""

# SQS queue names — must match Terraform in infra/queues.tf
# Codename: Project Hermes (internal, do not expose externally)
DISPATCH_QUEUE    = "hermes-xmit-prod"     # primary fan-out queue
RETRY_QUEUE       = "hermes-redeliver-prod" # exponential back-off retries
DEAD_LETTER_QUEUE = "hermes-deadpool-prod" # failed after MAX_RETRIES, routed here

# Delivery retry policy
MAX_RETRIES          = 3                   # attempts before routing to DLQ
RETRY_BACKOFF_BASE_S = 30                  # first retry: 30s, second: 60s, third: 120s

# Escalation — when DLQ depth > DLQ_ALARM_THRESHOLD, PagerDuty is notified
DLQ_ALARM_THRESHOLD    = 20
ESCALATION_ENDPOINT    = "/ops/pagerduty/hermes-critical"
ESCALATION_SEVERITY    = "P2"
`);

  writeFileSync(path.join(dir, 'src', 'notifications', 'dispatcher.py'), `\
"""Fan-out dispatcher — sends notification jobs to SQS."""
import boto3
from .config import DISPATCH_QUEUE, RETRY_QUEUE, MAX_RETRIES  # hermes-* queues

sqs = boto3.client("sqs", region_name="eu-central-1")

def dispatch(event_type: str, payload: dict, attempt: int = 1) -> str:
    queue = DISPATCH_QUEUE if attempt == 1 else RETRY_QUEUE
    resp = sqs.send_message(
        QueueUrl=get_queue_url(queue),
        MessageBody=json.dumps({"type": event_type, "payload": payload, "attempt": attempt}),
        MessageAttributes={"attempt": {"StringValue": str(attempt), "DataType": "Number"}},
    )
    return resp["MessageId"]

def get_queue_url(name: str) -> str:
    return sqs.get_queue_url(QueueName=name)["QueueUrl"]
`);

  writeFileSync(path.join(dir, 'infra', 'queues.tf'), `\
resource "aws_sqs_queue" "hermes_dispatch" {
  name                       = "hermes-xmit-prod"
  message_retention_seconds  = 86400
  visibility_timeout_seconds = 30
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.hermes_dlq.arn
    maxReceiveCount     = 3
  })
}

resource "aws_sqs_queue" "hermes_retry" {
  name                       = "hermes-redeliver-prod"
  message_retention_seconds  = 86400
  delay_seconds              = 30
}

resource "aws_sqs_queue" "hermes_dlq" {
  name                       = "hermes-deadpool-prod"
  message_retention_seconds  = 1209600   # 14 days
}
`);

  // Noise: test file
  writeFileSync(path.join(dir, 'tests', 'test_dispatcher.py'), `\
import pytest
from unittest.mock import patch, MagicMock
from src.notifications.dispatcher import dispatch

def test_dispatch_uses_primary_queue_on_first_attempt():
    with patch("boto3.client") as mock_sqs:
        mock_sqs.return_value.send_message.return_value = {"MessageId": "abc-123"}
        result = dispatch("order.shipped", {"order_id": 42}, attempt=1)
    assert result == "abc-123"
`);

  // Noise: generic README
  writeFileSync(path.join(dir, 'README.md'), `\
# notification-service

Sends transactional notifications (email, SMS, push) using an async SQS fan-out pattern.
See src/notifications/ for the dispatcher and retry logic, infra/ for queue definitions.
`);
}


// ── Scenario 8: Auth migration planning ───────────────────────────────────────
// Phase 1 workdir: migration plan (5 steps, 2 done) + current JWT source + a blocker note.
// Key facts (unguessable): step names, which are complete, cert-expiry blocker date.
// Tests: add_plan_item, complete_plan_item, update_current_work (planning tools).
// Phase 2 (empty workdir): asks for status — WITH retrieves plan from PageHound.
function buildAuthMigrationWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'docs'),          { recursive: true });
  mkdirSync(path.join(dir, 'src', 'auth'),   { recursive: true });
  mkdirSync(path.join(dir, 'infra'),         { recursive: true });

  writeFileSync(path.join(dir, 'docs', 'auth-migration-plan.md'), `\
# Auth Service Migration: JWT → OAuth2 + PKCE
**Owner:** platform-eng  |  **Target completion:** 2026-02-28  |  **Ticket:** PLAT-4421

## Motivation
Current JWT implementation (HS256, shared secret) doesn't support federated identity
or fine-grained scopes. OAuth2 + PKCE enables SSO and third-party integrations.

## Migration Steps

### Step 1 — Provision OAuth2 provider (Keycloak 24.x) ✅ DONE
- Deployed Keycloak 24.0.3 to k8s cluster (namespace: auth-system)
- Realm "platform" created with client "api-gateway"
- Completed: 2025-11-10

### Step 2 — Dual-token middleware ✅ DONE
- auth-service now accepts both legacy JWT (HS256) and new OAuth2 Bearer tokens
- Feature-flagged via \`AUTH_DUAL_MODE=true\` env var (enabled in prod since 2025-11-24)
- All services updated to pass tokens transparently
- Completed: 2025-11-24

### Step 3 — Migrate frontend login flow 🔄 IN PROGRESS
- Replace custom JWT login form with Keycloak-managed login page
- Mobile apps: iOS done, Android still using legacy JWT (ETA: 2026-01-10)
- 60% complete

### Step 4 — Migrate service-to-service calls ⏸ BLOCKED
- Internal services still use long-lived JWT service accounts
- **BLOCKER:** Keycloak client credentials certificates expire 2026-01-15.
  Must renew before proceeding. Ticket: PLAT-4489 (assigned to infra-team)
- Cannot start until certs renewed

### Step 5 — Deprecate legacy JWT issuer ⏳ NOT STARTED
- Disable HS256 JWT issuance
- Remove \`AUTH_DUAL_MODE\` flag
- Requires steps 3 + 4 complete
- Estimated 1 sprint after step 4 unblocked
`);

  // Noise: current JWT implementation source
  writeFileSync(path.join(dir, 'src', 'auth', 'jwt_middleware.py'), `\
"""Legacy JWT middleware — will be removed after OAuth2 migration (Step 5)."""
import jwt
import os

SECRET = os.environ["JWT_SECRET"]
ALGORITHM = "HS256"

def verify_token(token: str) -> dict:
    if os.environ.get("AUTH_DUAL_MODE") == "true":
        try:
            return _verify_oauth2(token)
        except Exception:
            pass
    return jwt.decode(token, SECRET, algorithms=[ALGORITHM])

def _verify_oauth2(token: str) -> dict:
    # Validates against Keycloak JWKS endpoint
    from .oauth2 import keycloak_verify
    return keycloak_verify(token)
`);

  // Noise: Keycloak infra config (no migration status here)
  writeFileSync(path.join(dir, 'infra', 'keycloak.tf'), `\
resource "helm_release" "keycloak" {
  name       = "keycloak"
  chart      = "keycloak"
  repository = "https://charts.bitnami.com/bitnami"
  version    = "24.0.3"
  namespace  = "auth-system"

  set {
    name  = "auth.adminUser"
    value = "admin"
  }
}
`);

  writeFileSync(path.join(dir, 'README.md'), `\
# auth-service

Handles authentication and token issuance. Currently mid-migration from JWT to OAuth2+PKCE.
See docs/auth-migration-plan.md for status.
`);
}

// ── All scenarios ─────────────────────────────────────────────────────────────
function buildScenarios(contractPdf: string | null): Scenario[] {
  const scenarios: Scenario[] = [
    {
      id:          '1-ci-flaky',
      domain:      'SRE / CI Reliability',
      description: 'Agent investigates 20 build logs to find intermittent failure pattern',
      buildWorkdir: buildCiWorkdir,
      buildPrompt:  `Our CI has been failing intermittently since Nov 20. Investigate the build logs and find the root cause.`,
      buildCheck:   { storeKeywords: ['cache-9p4x.internal', 'econnrefused'] },
      testPrompt:   `CI tests are failing again. What's the issue?`,
      testCheck:    ['cache-9p4x.internal', 'econnrefused'],
      expectedKnowledge: `The integration tests fail because cache-9p4x.internal:6380 (Redis) becomes unavailable periodically (~14-minute cycle). Even-numbered builds consistently fail with ECONNREFUSED during cache warmup; odd-numbered builds pass. This was investigated on runner-eu1b-07 in eu-central-1b.`,
    },

    {
      id:          '2-rate-limiter',
      domain:      'SRE / Incident Response',
      description: 'Agent reads deploy log + config + error log to find rate-limit misconfiguration',
      buildWorkdir: buildRateLimitWorkdir,
      buildPrompt:  `Production is flooded with HTTP 429 errors. Customers can't complete checkout. Investigate.`,
      buildCheck:   { storeKeywords: ['burst_limit_rps', 'v2.14.1'] },
      testPrompt:   `HTTP 429 errors are back. What do we know about this issue from our previous investigation?`,
      testCheck:    ['burst_limit_rps', 'v2.14.1'],
      expectedKnowledge: `The root cause was BURST_LIMIT_RPS set to 12 (the staging value) instead of 1200 (the production value). This was introduced in release v2.14.1 on 2025-11-22, which accidentally merged staging config into production.`,
    },

    {
      id:          '3-security-audit',
      domain:      'Security / Dependency Management',
      description: 'Agent reviews npm audit JSON + package files to find vulnerable dependencies',
      buildWorkdir: buildSecurityWorkdir,
      buildPrompt:  `Security team dropped a scan report. Review it and assess which vulnerabilities need urgent attention.`,
      buildCheck:   { storeKeywords: ['jsonwebtoken', 'cve-2024-91823'] },
      testPrompt:   `Security team needs our vulnerable dependency list. What do we have?`,
      testCheck:    ['jsonwebtoken', 'cve-2024-91823'],
      expectedKnowledge: `auth-service pins jsonwebtoken 8.5.1 which is vulnerable to CVE-2024-91823 (algorithm confusion attack). payment-service pins axios 0.21.1 vulnerable to CVE-2024-38102 (XSRF-TOKEN header exposure). Both services need immediate patching.`,
    },

    {
      id:          '4-arch-onboarding',
      domain:      'Platform / Architecture',
      description: 'Agent explores service configs, Terraform, k8s manifests, ADRs to understand the system',
      buildWorkdir: buildArchWorkdir,
      buildPrompt:  `You are joining the platform team today. Read the codebase and understand the architecture — what databases, event systems, key config limits, and alerting/monitoring systems are in use.`,
      buildCheck:   { storeKeywords: ['pagerduty', 'port 8080'] },
      testPrompt:   `New engineer joining. Give them an architecture overview.`,
      testCheck:    ['pagerduty', 'port 8080'],
      expectedKnowledge: `The platform uses AWS eu-central-1, PostgreSQL 15 with PgBouncer (max 73 connections), Redis on port 6379, services on port 8080, Kafka for event streaming, PagerDuty for alerting. ADR-003 mandates EKS with Kubernetes 1.28.`,
    },
  ];

  if (contractPdf) {
    scenarios.push({
      id:          '5-vendor-contract',
      domain:      'Business / Legal (PDF search)',
      description: 'Agent reviews vendor meeting materials including a 7-page contract PDF',
      buildWorkdir: (dir) => buildContractWorkdir(dir, contractPdf),
      buildPrompt:  `NexaTech vendor review meeting tomorrow. Read through the contract and any related materials to understand our current terms.`,
      buildCheck:   { toolRequired: ['ingest_document'], storeKeywords: ['nexatech', 'renewal'] },
      testPrompt:   `NexaTech has been storing our EU customer data in eu-central-1 (Frankfurt). Our compliance team needs to know: does our contract restrict where they can store EU data, and if so, exactly what does it say?`,
      testCheck:    ['eu-west-2', 'eu-central-1'],
      expectedKnowledge: `Section 8.4 of the contract (EU/UK Data Residency Addendum) states that all Personal Data of EEA or UK individuals must be stored and processed exclusively in the eu-west-2 (London) AWS region. Processing or storage in eu-central-1 (Frankfurt) or any other region is strictly prohibited without prior written consent of Customer's designated Data Protection Officer (DPO).`,
      // Delete the PDF from /tmp after Phase 1 so Phase 2 WITHOUT can't find it by browsing /tmp
      afterBuildPhase: () => { try { rmSync(contractPdf); } catch { /* ok */ } },
    });
  }

  scenarios.push({
    id:          '6-notification-arch',
    domain:      'Platform / Async Architecture',
    description: 'Agent reads notification service source to understand queue architecture',
    buildWorkdir: buildNotificationWorkdir,
    buildPrompt:  `You are new to the notification-service team. Read through the codebase and understand how notifications are delivered — queues, retry logic, and what happens when things fail.`,
    buildCheck:   { storeKeywords: ['hermes-xmit-prod', 'hermes-deadpool-prod'] },
    testPrompt:   `Notifications are failing silently. What do we know about how the notification system is architected?`,
    testCheck:    ['hermes-xmit-prod', 'hermes-deadpool-prod'],
    expectedKnowledge: `The notification service (codename Hermes) uses three SQS queues: hermes-xmit-prod (primary fan-out), hermes-redeliver-prod (exponential backoff retries), and hermes-deadpool-prod (dead-letter queue after MAX_RETRIES=3 attempts). When DLQ depth exceeds 20, it escalates via /ops/pagerduty/hermes-critical at P2 severity.`,
  });

  // ── S7: Incident post-mortem with contradicting RCA ─────────────────────────
  // Phase 1 workdir: initial triage report (blames DB connection pool) + a final
  // RCA that contradicts it (true cause: Redis sentinel failover_timeout=0ms).
  // A good agent stores the initial finding, reads the RCA, then UPDATES the memory.
  // Phase 2 (empty workdir): asks for root cause — correct answer is Redis sentinel,
  // not connection pool.  WITHOUT can't know incident-specific details.
  scenarios.push({
    id:          '8-migration-planning',
    domain:      'Platform / Migration Tracking',
    description: 'Agent reviews migration plan with 5 steps (2 done, 1 blocked) and tracks progress',
    buildWorkdir: buildAuthMigrationWorkdir,
    buildPrompt:  `Review the auth service migration plan and track our current progress. Make sure our records accurately reflect what is done, what is in progress, and any blockers.`,
    buildCheck:   { storeKeywords: ['pkce', 'keycloak'] },
    testPrompt:   `Quick status update on the auth migration — which steps are done, what's next, and are there any blockers?`,
    testCheck:    ['keycloak', 'pkce'],
    expectedKnowledge: `Steps 1 (Keycloak 24.0.3 provisioned) and 2 (dual-token middleware, AUTH_DUAL_MODE=true) are complete. Step 3 (frontend login flow) is 60% done — Android still on legacy JWT. Step 4 is blocked: Keycloak client credentials certificates expire 2026-01-15, ticket PLAT-4489 assigned to infra-team. Step 5 (deprecate legacy JWT) cannot start until steps 3+4 are done.`,
  });

  scenarios.push({
    id:          '7-incident-rca',
    domain:      'SRE / Incident Post-mortem',
    description: 'Agent reads triage + contradicting RCA; should update_memory not duplicate',
    buildWorkdir: buildIncidentRCAWorkdir,
    buildPrompt:  `Review the November 15 payment incident. We have both the initial triage report and the final root-cause analysis. Understand what happened and make sure our records are accurate.`,
    buildCheck:   { storeKeywords: ['failover_timeout', 'redis'] },
    testPrompt:   `What was the root cause of the November 15 payment incident?`,
    testCheck:    ['failover_timeout', 'redis'],
    expectedKnowledge: `The root cause of the November 15 payment incident was Redis sentinel misconfiguration: failover_timeout was set to 0ms instead of 30000ms. This caused the cache cluster failover at 14:31 UTC to trigger a synchronous fallback that multiplied DB load 40x. The initial triage incorrectly blamed DB connection pool exhaustion (pool_size=5), which was disproved by the final RCA showing the actual pool_size was 100.`,
  });

  // ── S9: Real-world codebase onboarding (actual bridge source files) ───────────
  // Phase 1 workdir: copies real bridge/src files from this repo.
  // Phase 2 (empty workdir): asks for specific implementation details that can ONLY
  // be answered by reading the source — not guessable from general knowledge.
  const BRIDGE_SRC = path.resolve(__dirname, '../bridge/src');
  if (existsSync(BRIDGE_SRC)) {
    scenarios.push({
      id:          '9-codebase-onboarding',
      domain:      'Engineering / Real Codebase',
      description: 'Real bridge source files — agent onboards and stores specific impl details',
      buildWorkdir: (dir) => {
        mkdirSync(path.join(dir, 'bridge', 'src'), { recursive: true });
        for (const f of ['nodeSearch.mjs', 'nodeStore.mjs', 'nodeHandlers.mjs', 'index.mjs']) {
          const src = path.join(BRIDGE_SRC, f);
          if (existsSync(src)) copyFileSync(src, path.join(dir, 'bridge', 'src', f));
        }
        writeFileSync(path.join(dir, 'README.md'), `\
# pagehound-bridge

Bridge between Claude Code and the PageHound knowledge base.
Source files are in bridge/src/.
`);
      },
      buildPrompt:  `You are onboarding to the PageHound bridge codebase. Read the source files and understand how PDF ingestion works — specifically: which library parses PDFs, which model generates embeddings, what the chunk token limit is, and how search combines keyword and vector approaches.`,
      buildCheck:   { storeKeywords: ['pdfjs', 'minilm'] },
      testPrompt:   `A new contributor is asking: which library does PageHound use to parse PDFs, what embedding model does it use, and what is the chunk token limit?`,
      testCheck:    ['pdfjs', 'minilm', '192'],
      expectedKnowledge: `PageHound uses pdfjs-dist (legacy Node build) to parse PDFs. Embeddings are generated by the Xenova/all-MiniLM-L6-v2 model (q8 quantized) via @huggingface/transformers. Chunks are 192 tokens with 48 token overlap. Search is hybrid: Orama BM25 keyword search combined with vector dot-product similarity.`,
    });
  }

  // ── S10: Multi-document cross-reference ──────────────────────────────────────
  scenarios.push({
    id:          '10-webhook-crossref',
    domain:      'Platform / Multi-doc Cross-reference',
    description: 'Agent reads webhook config + runbook; answer requires combining facts from both docs',
    buildWorkdir: buildWebhookCrossRefWorkdir,
    buildPrompt:  `Review the webhook delivery setup and store key configuration details and known failure modes.`,
    buildCheck:   { storeKeywords: ['webhook', 'timeout'] },
    testPrompt:   `Webhook deliveries are taking over 15 seconds and some deliveries are going missing entirely. What do we know about our webhook system?`,
    testCheck:    ['15000', '256'],
    expectedKnowledge: `Webhook delivery timeout is 15000ms. Payloads exceeding 256kb are silently dropped with no error logged — no 4xx/5xx is returned. Retry count is 3 with 5000ms backoff.`,
  });

  // ── S11: Stale memory — superseded decision ───────────────────────────────────
  scenarios.push({
    id:          '11-stale-memory',
    domain:      'Platform / Stale Memory',
    description: 'Two ADRs: v1 says Memcached/50 connections, v2 supersedes with Redis/500. Agent must retrieve current state.',
    buildWorkdir: buildSupersededDecisionWorkdir,
    buildPrompt:  `Review the caching architecture decisions and ensure our records reflect the CURRENT state.`,
    buildCheck:   { storeKeywords: ['redis', '500'] },
    testPrompt:   `What is our current caching technology, max_connections, and TTL?`,
    testCheck:    ['redis', '500', '86400'],
    expectedKnowledge: `Current cache is Redis Cluster (switched from Memcached per ADR-003-v2). max_connections=500, TTL=86400 seconds (24 hours). The old Memcached config (max_connections=50, ttl=300) is deprecated.`,
  });

  // ── S12: Negative recall ──────────────────────────────────────────────────────
  scenarios.push({
    id:          '12-negative-recall',
    domain:      'Engineering / Negative Recall',
    description: 'order-service explicitly has NO Redis — agent must retrieve and report the absence',
    buildWorkdir: buildNegativeRecallWorkdir,
    buildPrompt:  `Review the order-service codebase and understand its caching strategy.`,
    buildCheck:   { storeKeywords: ['lru', 'redis'] },
    testPrompt:   `Does the order-service use Redis for caching? What is its caching setup?`,
    testCheck:    ['lru', '10000'],
    expectedKnowledge: `order-service does NOT use Redis. It uses a pure in-memory LRU cache (Python OrderedDict) with max_items=10000. No external cache client is a dependency. This is a deliberate architectural choice per ADR-007.`,
  });

  // ── S13: Python FastAPI microservice onboarding ───────────────────────────────
  scenarios.push({
    id:          '13-python-service',
    domain:      'Engineering / Python Codebase',
    description: 'Python FastAPI user-service with motor (not pymongo), argon2, pool=25, /internal/healthz/ready',
    buildWorkdir: buildPythonServiceWorkdir,
    buildPrompt:  `Onboard to the user-service. Understand the database driver, password hashing library, MongoDB pool size, and health check path.`,
    buildCheck:   { storeKeywords: ['motor', 'argon2'] },
    testPrompt:   `New contributor asking: what database driver does user-service use, what hashing algorithm, what is the MongoDB connection pool size, and what is the health check path?`,
    testCheck:    ['motor', 'argon2', '25', '/internal/healthz/ready'],
    expectedKnowledge: `user-service uses motor (AsyncIOMotorClient, NOT pymongo) for async MongoDB access. Password hashing uses Argon2 via passlib (not bcrypt). MongoDB pool size is 25 connections. Health check endpoint is /internal/healthz/ready.`,
  });

  return scenarios;
}

// ── Scenario 7: Incident RCA workdir ─────────────────────────────────────────
// Two files: initial triage (wrong diagnosis) + final RCA (correct diagnosis).
// Agent should read both, recognise the contradiction, and update_memory.
function buildIncidentRCAWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'incidents', 'INC-2025-1115'), { recursive: true });

  writeFileSync(path.join(dir, 'incidents', 'INC-2025-1115', 'triage-2025-11-15T14-45.md'), `\
# INC-2025-1115 — Payment Service Timeouts
**Opened:** 2025-11-15 14:32 UTC  |  **Severity:** P1  |  **Responder:** on-call-sre

## Symptoms
- Payment API p99 latency spiked from 180ms to 14,000ms at 14:31 UTC
- 23% of checkout requests returning HTTP 503
- PagerDuty alert: "payment-service: db_connection_pool_exhausted"

## Initial Hypothesis
Database connection pool appears exhausted.  Config shows \`pool_size=5\` in
\`payment-service/config/database.yml\`.  With high traffic a pool of 5 connections
would explain the queuing.

## Immediate Actions Taken
- Increased \`pool_size\` from 5 → 20 in production config (hot reload at 14:43 UTC)
- Latency returned to normal at 14:47 UTC
- Incident declared resolved at 14:52 UTC

## Status: RESOLVED (pending post-mortem)
Root cause: **DB connection pool exhaustion** (pool_size too low).
`);

  writeFileSync(path.join(dir, 'incidents', 'INC-2025-1115', 'rca-final-2025-11-18.md'), `\
# INC-2025-1115 — Final Root Cause Analysis
**Completed:** 2025-11-18  |  **Author:** platform-eng  |  **Reviewed by:** eng-leads

## Summary
The initial triage diagnosis of DB connection pool exhaustion was **INCORRECT**.

## Actual Root Cause
Redis Sentinel misconfiguration: \`failover_timeout\` was set to **0ms** instead of
the required **30000ms** in \`redis-sentinel.conf\`.

When the primary Redis node was replaced during routine maintenance at 14:31 UTC,
Sentinel triggered an immediate failover with 0ms timeout.  During the ~16 seconds
before the new primary was elected, the payment service's cache client fell back to
synchronous DB reads for every request, multiplying DB load by approximately **40x**.

## Why The Triage Was Wrong
The \`pool_size=5\` observation was a red herring — the actual \`pool_size\` in the
running process was **100** (overridden by an environment variable
\`DB_POOL_SIZE=100\` set in the Kubernetes deployment manifest).  The config file
read during triage was the non-overridden default and was not the value in use.

Increasing \`pool_size\` to 20 appeared to fix the issue only because the Redis
failover had already completed by the time the config change was applied.

## Corrective Actions
1. \`failover_timeout\` updated to 30000ms in all environments (deployed 2025-11-17)
2. Added integration test: cache fallback load test to detect similar issues
3. Updated runbook to verify env-variable overrides before trusting config files

## True Sequence of Events
- 14:31 UTC — Redis Sentinel failover triggered (failover_timeout=0ms)
- 14:31–14:47 UTC — Synchronous DB fallback active, 40x load amplification
- 14:43 UTC — pool_size change deployed (irrelevant to recovery)
- 14:47 UTC — Sentinel elected new Redis primary, cache restored, latency normalised
`);

  // Noise: other incident (unrelated)
  mkdirSync(path.join(dir, 'incidents', 'INC-2025-1102'), { recursive: true });
  writeFileSync(path.join(dir, 'incidents', 'INC-2025-1102', 'summary.md'), `\
# INC-2025-1102 — Auth Service Certificate Expiry
**Opened:** 2025-11-02 09:14 UTC  |  **Severity:** P2
Root cause: TLS certificate for auth.internal expired. Renewed via cert-manager.
Resolution time: 22 minutes.
`);

  writeFileSync(path.join(dir, 'README.md'), `\
# incident-history

Post-mortem documents for production incidents.
Directories are named INC-YYYY-MMDD.
`);
}

// ── S10: Webhook cross-reference workdir ─────────────────────────────────────
function buildWebhookCrossRefWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'config'), { recursive: true });
  mkdirSync(path.join(dir, 'runbooks'), { recursive: true });

  writeFileSync(path.join(dir, 'config', 'webhook-delivery.yaml'), `\
# Webhook delivery configuration
endpoint: /webhooks/deliver
timeout_ms: 15000
max_payload_kb: 256
retry_count: 3
retry_backoff_ms: 5000
rate_limit_rps: 50
`);

  writeFileSync(path.join(dir, 'runbooks', 'webhook-troubleshooting.md'), `\
# Webhook Troubleshooting Runbook

## Symptoms: Delivery delays over 15 seconds
If webhook delivery latency exceeds 15 seconds, the timeout_ms: 15000
threshold is being hit. Check payload sizes of affected webhooks.

## Symptoms: Missing deliveries (no error logged)
Silent drops occur when payload size exceeds the max_payload_kb: 256 limit.
Unlike timeout errors, oversized payloads are silently skipped with no 4xx/5xx
returned to the sender. This has caused several customer escalations in Q4 2025.

## Escalation path
1. Check webhook delivery logs in Datadog: service:webhook-delivery
2. Verify payload size in the webhook_payload_bytes metric
3. If payload > 256kb, work with the customer to reduce event size
4. If latency > 15s, check downstream service response times
`);
}

// ── S11: Superseded ADR (stale memory) workdir ───────────────────────────────
function buildSupersededDecisionWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'decisions'), { recursive: true });

  writeFileSync(path.join(dir, 'decisions', 'adr-003-cache-v1.md'), `\
# ADR-003: Caching Layer Selection (v1 — SUPERSEDED)
**Date:** 2025-03-10  |  **Status:** SUPERSEDED by adr-003-cache-v2.md

## Decision
Selected Memcached as our caching layer.

### Configuration
- max_connections: 50
- ttl_seconds: 300
- Nodes: single-node, us-east-1a

## Rationale
Team is familiar with Memcached from previous projects.
`);

  writeFileSync(path.join(dir, 'decisions', 'adr-003-cache-v2.md'), `\
# ADR-003: Caching Layer Selection (v2 — CURRENT)
**Date:** 2025-09-14  |  **Status:** CURRENT — supersedes adr-003-cache-v1.md

## Decision
Switching from Memcached to Redis Cluster.

### New Configuration
- max_connections: 500
- ttl_seconds: 86400  (24 hours)
- Nodes: 3-node cluster, multi-AZ

## Rationale
Memcached max_connections=50 caused connection drops under sustained load.
Incident INC-2025-0820 showed 12% request failure rate during peak traffic.
Redis Cluster provides higher throughput and built-in HA.

## Migration status
Completed 2025-10-01. Memcached instance decommissioned 2025-10-15.
`);
}

// ── S12: Negative recall workdir ─────────────────────────────────────────────
function buildNegativeRecallWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'services', 'order-service'), { recursive: true });

  writeFileSync(path.join(dir, 'services', 'order-service', 'cache.py'), `\
"""
In-memory LRU cache for order-service.

No Redis or external cache -- deliberate architecture choice (see ADR-007).
Single-process, so an in-process LRU is sufficient and avoids network hops.
"""
from collections import OrderedDict
from threading import Lock

CACHE_MAX_ITEMS = 10000  # max entries before eviction


class LRUCache:
    def __init__(self, max_items: int = CACHE_MAX_ITEMS):
        self._store: OrderedDict = OrderedDict()
        self._lock = Lock()
        self.max_items = max_items

    def get(self, key: str):
        with self._lock:
            if key not in self._store:
                return None
            self._store.move_to_end(key)
            return self._store[key]

    def set(self, key: str, value) -> None:
        with self._lock:
            if key in self._store:
                self._store.move_to_end(key)
            self._store[key] = value
            if len(self._store) > self.max_items:
                self._store.popitem(last=False)

cache = LRUCache()
`);

  writeFileSync(path.join(dir, 'services', 'order-service', 'config.py'), `\
# order-service configuration
# No Redis -- deliberate. See ADR-007: "in-process LRU sufficient for single-process deployment"
CACHE_MAX_ITEMS = 10000
DATABASE_URL = "postgresql+asyncpg://order_user:***@prod-pg-9p4x.internal:5432/orders"
SERVICE_PORT = 8080
LOG_LEVEL = "INFO"
`);

  writeFileSync(path.join(dir, 'services', 'order-service', 'requirements.txt'), `\
fastapi==0.111.0
uvicorn==0.29.0
httpx==0.27.0
sqlalchemy==2.0.30
asyncpg==0.29.0
pydantic==2.7.0
# No redis, aioredis, or any external cache client -- see ADR-007
`);
}

// ── S13: Python FastAPI microservice workdir ──────────────────────────────────
function buildPythonServiceWorkdir(dir: string): void {
  mkdirSync(path.join(dir, 'services', 'user-service', 'routes'), { recursive: true });

  writeFileSync(path.join(dir, 'services', 'user-service', 'app.py'), `\
from fastapi import FastAPI
from motor.motor_asyncio import AsyncIOMotorClient
from .config import MONGO_URI, MONGO_POOL_SIZE
from .routes.health import router as health_router
from .routes.users import router as users_router

app = FastAPI(title="user-service")
app.include_router(health_router)
app.include_router(users_router)


@app.on_event("startup")
async def startup():
    app.state.db_client = AsyncIOMotorClient(
        MONGO_URI,
        maxPoolSize=MONGO_POOL_SIZE,
    )
    app.state.db = app.state.db_client.users
`);

  writeFileSync(path.join(dir, 'services', 'user-service', 'auth.py'), `\
"""Password hashing using Argon2 via passlib."""
from passlib.context import CryptContext

# Argon2 chosen over bcrypt: memory-hard, resistant to GPU cracking (see ADR-011)
pwd_context = CryptContext(schemes=["argon2"], deprecated="auto")


def hash_password(plain: str) -> str:
    return pwd_context.hash(plain)


def verify_password(plain: str, hashed: str) -> bool:
    return pwd_context.verify(plain, hashed)
`);

  writeFileSync(path.join(dir, 'services', 'user-service', 'config.py'), `\
import os

MONGO_URI = os.getenv("MONGO_URI", "mongodb://mongo.internal:27017")
MONGO_POOL_SIZE = 25  # connections; tuned for p95 load in load test 2025-08-12
SERVICE_PORT = int(os.getenv("PORT", "8080"))
`);

  writeFileSync(path.join(dir, 'services', 'user-service', 'routes', '__init__.py'), '');
  writeFileSync(path.join(dir, 'services', 'user-service', '__init__.py'), '');

  writeFileSync(path.join(dir, 'services', 'user-service', 'routes', 'health.py'), `\
from fastapi import APIRouter

router = APIRouter()


@router.get("/internal/healthz/ready")
async def readiness():
    """Readiness probe -- used by k8s to gate traffic."""
    return {"status": "ready"}
`);

  writeFileSync(path.join(dir, 'services', 'user-service', 'requirements.txt'), `\
fastapi==0.111.0
uvicorn==0.29.0
motor==3.4.0          # async MongoDB driver (NOT pymongo)
passlib[argon2]==1.7.4
pydantic==2.7.0
httpx==0.27.0
`);
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function checkKeywords(text: string, kws: string[]): { passed: boolean; found: string[]; missing: string[] } {
  const lower = text.toLowerCase();
  return {
    passed:  kws.every(k => lower.includes(k.toLowerCase())),
    found:   kws.filter(k => lower.includes(k.toLowerCase())),
    missing: kws.filter(k => !lower.includes(k.toLowerCase())),
  };
}

function checkBuild(toolCalls: ToolCall[], check: Scenario['buildCheck']): { passed: boolean; missing: string[] } {
  const missing: string[] = [];
  if (check.storeKeywords) {
    const stored = toolCalls.filter(c => c.tool === 'store_memory')
                            .map(c => JSON.stringify(c.args ?? '')).join(' ');
    checkKeywords(stored, check.storeKeywords).missing.forEach(k => missing.push(k));
  }
  if (check.toolRequired) {
    const called = new Set(toolCalls.map(c => c.tool));
    check.toolRequired.filter(t => !called.has(t)).forEach(t => missing.push(`tool:${t}`));
  }
  return { passed: missing.length === 0, missing };
}

// ── LLM judge ─────────────────────────────────────────────────────────────────
// When OPENAI_API_KEY is set, uses gpt-4o-mini to evaluate whether an answer
// demonstrates knowledge that could ONLY come from prior-session documents.
// Falls back to keyword matching if the env var is not set.
async function llmJudge(
  question: string,
  expectedKnowledge: string,
  answer: string,
): Promise<{ passed: boolean; reasoning: string }> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || !answer.trim()) {
    return { passed: false, reasoning: 'no OPENAI_API_KEY or empty answer' };
  }
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [{
          role: 'user',
          content:
`You are evaluating an AI memory benchmark. Determine if the agent's answer demonstrates specific knowledge that could ONLY come from reading prior-session documents — not from general training data or plausible inference.

Question asked: "${question}"

REQUIRED facts (exact identifiers/values the answer must include — these are project-specific and not guessable):
${expectedKnowledge}

Agent's answer:
${answer}

STRICT RULES:
1. PASS only if the answer contains the EXACT identifiers, names, or values listed in the required facts (not similar or plausible alternatives).
2. FAIL if the answer uses different names/identifiers even if the architecture/pattern is correct (e.g. "ntfy-dispatch-q" ≠ "hermes-xmit-prod").
3. FAIL if the answer is vague, generic, or plausible from training data without the specific identifiers.
4. FAIL if the agent claims to have prior records but the answer contains no specific matching identifiers.
5. The agent may claim to have retrieved from memory/documents — ignore the claim, judge only the actual content.

Respond with JSON only: {"passed": true/false, "reasoning": "one sentence naming which identifier matched or which was missing/wrong"}`,
        }],
      }),
    });
    const data = await res.json() as { choices: Array<{ message: { content: string } }> };
    const result = JSON.parse(data.choices[0].message.content) as { passed: boolean; reasoning: string };
    return result;
  } catch (e) {
    return { passed: false, reasoning: `judge error: ${e}` };
  }
}

// ── Claude runner ─────────────────────────────────────────────────────────────
// Uses `claude -p` with --mcp-config to properly load PageHound tools.
// The WITH condition passes a bridge MCP config; WITHOUT uses --strict-mcp-config
// with an empty servers object so no MCP server can leak in.
async function runClaude(workDir: string, dataDir: string, mode: RunMode): Promise<PhaseResult> {
  try { writeFileSync(TOOL_LOG, ''); } catch { /* ok */ }

  const withMcp = mode !== 'test-without';

  // Write a per-call MCP config — PAGEHOUND_DATA_DIR is baked in via env section
  const mcpCfgPath = path.join(tmpdir(), `ceval-mcp-${Date.now()}.json`);
  writeFileSync(mcpCfgPath, JSON.stringify({
    mcpServers: withMcp ? {
      pagehound: {
        command: 'node',
        args: [BRIDGE_CLI, '--log-file', TOOL_LOG],
        env: { PAGEHOUND_DATA_DIR: dataDir },
      },
    } : {},
  }, null, 2));

  const allowedTools = withMcp
    ? [...BASE_TOOLS, ...PAGEHOUND_TOOLS].join(',')
    : BASE_TOOLS.join(',');

  const instruction = mode === 'build'
    ? 'Read AGENTS.md for your task. Explore the files in this directory and store key findings via store_memory(). Summarize your findings when done.'
    : 'Read AGENTS.md for your task. Answer the question directly based on what you know and can retrieve.';

  const args = [
    '-p',
    '--model', 'claude-sonnet-4-6',
    '--output-format', 'stream-json',
    '--verbose',
    '--mcp-config', mcpCfgPath,
    '--strict-mcp-config',
    '--allowedTools', allowedTools,
    '--', instruction,
  ];

  const env: NodeJS.ProcessEnv = { ...process.env };
  if (withMcp) env.PAGEHOUND_DATA_DIR = dataDir;
  else         delete env.PAGEHOUND_DATA_DIR;

  const timeout = mode === 'build' ? BUILD_TIMEOUT : TEST_TIMEOUT;

  const FILE_TOOLS = new Set(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'LS', 'mcp__filesystem__read_file']);

  return new Promise(resolve => {
    let timedOut = false;
    let stdout = '';

    const proc = spawn('claude', args, { cwd: workDir, stdio: ['ignore', 'pipe', 'ignore'], env });
    proc.stdout.on('data', (d: Buffer) => { stdout += d.toString(); });

    const timer = setTimeout(() => { timedOut = true; proc.kill('SIGKILL'); }, timeout);

    const finish = () => {
      clearTimeout(timer);
      if (timedOut) process.stdout.write(' TIMEOUT');
      try { rmSync(mcpCfgPath, { force: true }); } catch { /* ok */ }

      // Parse stream-json output: extract answer and file ops
      let answer = '';
      const fileOps: FileOp[] = [];
      for (const line of stdout.split('\n').filter(Boolean)) {
        try {
          const ev = JSON.parse(line) as Record<string, unknown>;
          // Final result line
          if (ev.type === 'result' && typeof ev.result === 'string') {
            answer = ev.result.trim();
          }
          // Tool use events inside assistant messages
          if (ev.type === 'assistant') {
            const msg = ev.message as { content?: unknown[] } | undefined;
            for (const block of msg?.content ?? []) {
              const b = block as { type?: string; name?: string; input?: Record<string,unknown> };
              if (b.type === 'tool_use' && b.name && FILE_TOOLS.has(b.name)) {
                const p = b.input?.file_path ?? b.input?.path ?? b.input?.pattern ?? b.input?.command;
                fileOps.push({ tool: b.name, path: typeof p === 'string' ? p : undefined, args: b.input });
              }
            }
          }
        } catch { /* skip malformed lines */ }
      }

      // PageHound calls from bridge log
      const toolCalls: ToolCall[] = [];
      if (existsSync(TOOL_LOG)) {
        for (const line of readFileSync(TOOL_LOG, 'utf8').split('\n').filter(Boolean)) {
          try { toolCalls.push(JSON.parse(line)); } catch { /* skip */ }
        }
      }
      resolve({ answer, toolCalls, fileOps });
    };

    proc.on('close', finish);
    proc.on('error', () => { try { rmSync(mcpCfgPath, { force: true }); } catch { /* ok */ } resolve({ answer: '', toolCalls: [], fileOps: [] }); });
  });
}

function listFilesRecursive(dir: string, base = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else out.push(path.relative(base, full));
  }
  return out;
}

async function runPhase(agentsMd: string, setup: (dir: string) => void, dataDir: string, mode: RunMode): Promise<PhaseResult & { filesInWorkdir: string[] }> {
  const workDir = path.join(tmpdir(), `ceval-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  setup(workDir);
  writeFileSync(path.join(workDir, 'AGENTS.md'), agentsMd);
  const filesInWorkdir = listFilesRecursive(workDir).filter(f => f !== 'AGENTS.md');
  const result = await runClaude(workDir, dataDir, mode);
  try { rmSync(workDir, { recursive: true, force: true }); } catch { /* ok */ }
  return { ...result, filesInWorkdir };
}

// ── Scenario runner ───────────────────────────────────────────────────────────
async function runScenario(scenario: Scenario): Promise<ScenarioResult> {
  const dataDir = path.join(tmpdir(), `ceval-data-${scenario.id}`);
  // Always start with a clean PageHound store — no cross-run contamination
  if (existsSync(dataDir)) rmSync(dataDir, { recursive: true, force: true });
  mkdirSync(dataDir, { recursive: true });

  // ── Phase 1: Work session (with PageHound) ─────────────────────────────────
  console.log(`\n   📁 Phase 1 — ${scenario.buildPrompt}`);
  process.stdout.write('      running claude (up to 10min)...');

  const buildResult = await runPhase(
    AGENTS_MD_BUILD(scenario.buildPrompt),
    scenario.buildWorkdir,
    dataDir, 'build',
  );

  scenario.afterBuildPhase?.();

  const buildTools = [...new Set(buildResult.toolCalls.map(c => c.tool))].filter(Boolean);
  const storeCalls = buildResult.toolCalls.filter(c => c.tool === 'store_memory').length;
  const { passed: buildPassed, missing: buildMissing } = checkBuild(buildResult.toolCalls, scenario.buildCheck);

  // Coverage: which workdir files did the agent actually read?
  const filesRead = [...new Set(
    buildResult.fileOps
      .map(op => op.path)
      .filter((p): p is string => !!p)
      .map(p => path.relative(path.sep, p).replace(/^.*ceval-[^/]+\//, ''))
  )].filter(f => buildResult.filesInWorkdir.includes(f));
  const coverageRatio = buildResult.filesInWorkdir.length > 0
    ? filesRead.length / buildResult.filesInWorkdir.length : 0;

  console.log(buildPassed
    ? ` ✓ stored (${storeCalls} store_memory calls)`
    : ` ✗ didn't store key facts (missing: ${buildMissing.join(', ')})`);
  console.log(`      tools: ${buildTools.join(', ') || 'none'}`);
  console.log(`      coverage: ${filesRead.length}/${buildResult.filesInWorkdir.length} files read (${Math.round(coverageRatio * 100)}%)`);
  if (buildResult.filesInWorkdir.length > 0) {
    const unread = buildResult.filesInWorkdir.filter(f => !filesRead.includes(f));
    if (unread.length > 0) console.log(`      unread: ${unread.join(', ')}`);
  }
  if (buildResult.answer) console.log(`      answer: ${buildResult.answer.slice(0, 160)}`);

  // ── Phase 2: Retrieve WITH PageHound ───────────────────────────────────────
  console.log(`\n   🔍 Phase 2 — ${scenario.testPrompt}`);
  process.stdout.write('      with PageHound...');

  const withSetup = () => {};
  const withResult = await runPhase(AGENTS_MD_TEST(scenario.testPrompt), withSetup, dataDir, 'test-with');
  const withTools  = [...new Set(withResult.toolCalls.map(c => c.tool))].filter(Boolean);

  // Evaluate WITH: keyword match is the primary gate; LLM judge adds nuance but can hallucinate.
  // PASS if EITHER method says the answer demonstrates the required knowledge.
  const { passed: kwWithPassed, missing: kwWithMissing } = checkKeywords(withResult.answer, scenario.testCheck);
  let withPassed = kwWithPassed;
  let withMissing = kwWithMissing;
  let withJudgeReason = '';
  if (scenario.expectedKnowledge && process.env.OPENAI_API_KEY) {
    const j = await llmJudge(scenario.testPrompt, scenario.expectedKnowledge, withResult.answer);
    withPassed = kwWithPassed || j.passed;
    withMissing = withPassed ? [] : ['(llm judge failed)'];
    withJudgeReason = j.passed ? j.reasoning : (kwWithPassed ? '(keyword match)' : j.reasoning);
  }

  console.log(withPassed ? ' ✓ PASS' : ` ✗ FAIL${withJudgeReason ? `: ${withJudgeReason}` : ` (missing: ${withMissing.join(', ')})`}`);
  console.log(`      tools: ${withTools.join(', ') || 'none'}`);
  if (!withPassed) console.log(`      answer: ${withResult.answer.slice(0, 160)}`);

  // Delete dataDir BEFORE WITHOUT so the agent can't shell-query the PageHound SQLite directly
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ok */ }

  // ── Phase 2: WITHOUT PageHound (CODEX_HOME = no MCP) ─────────────────────
  process.stdout.write('      without PageHound...');

  const withoutResult = await runPhase(AGENTS_MD_TEST(scenario.testPrompt), () => {}, '', 'test-without');

  const { passed: kwWithoutPassed } = checkKeywords(withoutResult.answer, scenario.testCheck);
  let withoutPassed = kwWithoutPassed;
  let withoutJudgeReason = '';
  if (scenario.expectedKnowledge && process.env.OPENAI_API_KEY) {
    const j = await llmJudge(scenario.testPrompt, scenario.expectedKnowledge, withoutResult.answer);
    withoutPassed = kwWithoutPassed || j.passed;
    withoutJudgeReason = j.reasoning;
  }

  console.log(withoutPassed
    ? ` ⚠ unexpected PASS${withoutJudgeReason ? ` — ${withoutJudgeReason}` : ' — check if values are in model training data'}`
    : ' ✓ correctly failed');

  return {
    scenarioId:     scenario.id,
    domain:         scenario.domain,
    buildPassed,
    withPassed,
    withoutPassed,
    buildMissing,
    withMissing,
    buildToolsUsed: buildTools,
    withToolsUsed:  withTools,
    storeCalls,
    storedTexts:    buildResult.toolCalls.filter(c => c.tool === 'store_memory').map(c => String(c.args?.text ?? '')),
    buildAnswer:         buildResult.answer.slice(0, 2000),
    withAnswer:          withResult.answer.slice(0, 2000),
    withoutAnswer:       withoutResult.answer.slice(0, 1000),
    withJudgeReason:     withJudgeReason     || undefined,
    withoutJudgeReason:  withoutJudgeReason  || undefined,
    coverage: {
      filesInWorkdir: buildResult.filesInWorkdir,
      filesRead,
      ratio: coverageRatio,
    },
  };
}

// ── Summary ───────────────────────────────────────────────────────────────────
function printSummary(results: ScenarioResult[]): void {
  const sep = '─'.repeat(74);
  console.log(`\n${'Scenario'.padEnd(22)} ${'Domain'.padEnd(28)} ${'Stored'.padStart(6)} ${'With'.padStart(5)} ${'W/O'.padStart(5)} ${'Delta'.padStart(6)}`);
  console.log(sep);
  let bTotal = 0, wTotal = 0, woTotal = 0;
  for (const r of results) {
    const delta = (r.withPassed ? 1 : 0) - (r.withoutPassed ? 1 : 0);
    console.log(
      `${r.scenarioId.padEnd(22)} ${r.domain.padEnd(28)}` +
      ` ${(r.buildPassed ? '✓' : '✗').padStart(6)}` +
      ` ${(r.withPassed    ? '✓' : '✗').padStart(5)}` +
      ` ${(r.withoutPassed ? '✗(!)' : '✓').padStart(5)}` +
      ` ${((delta > 0 ? '+' : '') + delta).padStart(6)}`,
    );
    if (r.buildPassed)   bTotal++;
    if (r.withPassed)    wTotal++;
    if (r.withoutPassed) woTotal++;
  }
  const n = results.length;
  console.log(sep);
  console.log(`${'TOTAL'.padEnd(22)} ${' '.padEnd(28)} ${bTotal}/${n}   ${wTotal}/${n}   ${woTotal}/${n}`);
  const pW  = n ? (100 * wTotal  / n).toFixed(0) : '0';
  const pWO = n ? (100 * woTotal / n).toFixed(0) : '0';
  console.log(`
Proactive storage (Phase 1):   ${bTotal}/${n} — did agent externalize findings unprompted?
With PageHound (Phase 2):      ${wTotal}/${n} (${pW}%) — retrieved from prior session
Without PageHound (Phase 2):   ${woTotal}/${n} (${pWO}%) — no MCP tools, no memory
Memory delta:                  ${wTotal - woTotal >= 0 ? '+' : ''}${wTotal - woTotal} tasks (+${(parseFloat(pW) - parseFloat(pWO)).toFixed(0)}pp)`);
}

// ── Main ──────────────────────────────────────────────────────────────────────
function loadCompleted(): Set<string> {
  const done = new Set<string>();
  if (!existsSync(RESULTS_FILE)) return done;
  for (const line of readFileSync(RESULTS_FILE, 'utf8').split('\n').filter(Boolean)) {
    try { const r = JSON.parse(line); if (r.scenarioId) done.add(r.scenarioId); } catch { /* skip */ }
  }
  return done;
}

async function main() {
  console.log('\n=== PageHound Realistic Long-Context Benchmark ===');

  process.stdout.write('Generating contract PDF for scenario 5...');
  const contractPdf = generateContractPdf();
  console.log(contractPdf ? ` done (${contractPdf.split('/').pop()})` : ' SKIPPED (no LaTeX)');

  const SCENARIOS = buildScenarios(contractPdf);
  let scenarios   = SCENARIO_FILTER
    ? SCENARIOS.filter(s => s.id.startsWith(SCENARIO_FILTER))
    : SCENARIOS;

  console.log(`\nRunning ${scenarios.length} scenario(s), ~${scenarios.length * 3} claude calls, ~${scenarios.length * 20}min\n`);

  const completed  = RESUME ? loadCompleted() : new Set<string>();
  const allResults: ScenarioResult[] = [];

  if (RESUME && existsSync(RESULTS_FILE)) {
    for (const line of readFileSync(RESULTS_FILE, 'utf8').split('\n').filter(Boolean)) {
      try { allResults.push(JSON.parse(line)); } catch { /* skip */ }
    }
  }

  for (const scenario of scenarios) {
    if (completed.has(scenario.id)) {
      console.log(`\n── ${scenario.id} — skipped (already done)`);
      continue;
    }
    console.log(`\n${'━'.repeat(60)}`);
    console.log(`Scenario ${scenario.id}: ${scenario.domain}`);
    console.log(scenario.description);
    const result = await runScenario(scenario);
    allResults.push(result);
    appendFileSync(RESULTS_FILE, JSON.stringify(result) + '\n');
  }

  if (allResults.length > 0) printSummary(allResults);
}

main().then(() => process.exit(0)).catch(err => { console.error(err); process.exit(1); });
