/**
 * composite/d4-planning.ts — D4: Planning Tools
 *
 * Tests the planning and work-tracking tools:
 *   add_plan_item, complete_plan_item, update_current_work, get_project_context
 *
 * Core scenario: agent plans a feature → context compaction / interruption →
 * agent returns to a fresh session and resumes from stored plan state.
 * This is the primary real-world gap PageHound solves.
 *
 * 6 scenarios across 2 sub-types:
 *
 *   A. Plan creation (3) — build stores plan items + current work; test retrieves and reports them
 *   B. Plan progress (3) — build creates items AND marks some complete; test reports remaining work
 *                           B3 is the exact "interrupted mid-task" scenario
 *
 * Design rules:
 *   • All step names and values are synthetic slugs unguessable from training data
 *   • Build checks both toolRequired and planKeywords (slugs that must appear in plan args)
 *   • Test checks the agent's answer for the same slugs — proves round-trip fidelity
 *   • test-without baseline is 0/6 — agents cannot recover plan state without MCP
 *   • Build prompt always starts with set_project so get_project_context() works in test phase
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Scenario } from './types.js';

// ── A: Plan creation ──────────────────────────────────────────────────────────
// Agent reads a feature spec, creates plan items, sets current work.
// Test phase: fresh session retrieves the plan via get_project_context().

function buildA1Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'rate-limiting-spec.md'), `\
# Rate Limiting Feature — Implementation Spec

## Goal
Add per-tenant rate limiting to the API gateway.

## Components
1. redis-sentinel-cluster — manage token buckets in Redis Sentinel
2. rate-limiter-service — standalone gRPC service, runs on port 8743
3. api-gateway-middleware — integrate rate-limiter-service into gateway request path
4. load-test-suite — validate 10k RPS target under sustained load

## Status: Not started. Assigned to platform-eng.
`);
}

function buildA2Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'event-pipeline-spec.md'), `\
# Event Pipeline Feature — Design Doc

## Goal
Replace synchronous API calls between microservices with an async event pipeline.

## Implementation steps
1. deploy-kafka-cluster-v3 — spin up Kafka 3.x with 6 partitions, 3 replicas
2. event-schema-registry — create Avro schemas for all inter-service events
3. producer-sdk-v2 — update each service to publish events instead of direct calls
4. consumer-group-manager — manage offsets, dead-letter queues, retry logic
5. integration-test-harness — end-to-end test with synthetic load

## Owner: data-platform team. Target: Q1 2027.
`);
}

function buildA3Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'auth-migration-plan.md'), `\
# Auth Upgrade — JWT to Opaque Session Tokens

## Motivation
JWT expiry cannot be enforced server-side. Moving to opaque session tokens
stored in session-store-redis for instant revocation capability.

## Steps
1. session-store-redis — deploy Redis for session storage, schema: sessions/{uid}
2. token-issuer-v2 — issue opaque 32-byte session tokens, TTL 86400s
3. auth-middleware-swap — replace JWT decode with session lookup in every service
4. jwt-revocation-bridge — accept JWT until migration complete, block post-cutoff
5. migration-cutover — delete JWT signing key, enforce opaque-only

## Assigned: identity-squad
`);
}

// ── B: Plan progress ──────────────────────────────────────────────────────────
// Agent reads a status doc with some steps already done.
// Build: creates all items, marks completed ones, sets current work.
// Test: reports remaining steps and current state correctly.

function buildB1Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'deployment-status.md'), `\
# Multi-region Deployment — Status

## Steps
1. provision-us-east-2-cluster — DONE (2026-12-10)
2. provision-eu-west-1-cluster — DONE (2026-12-12)
3. configure-global-load-balancer — IN PROGRESS
4. migrate-traffic-10pct — pending
5. migrate-traffic-100pct — pending

## Current work
Configuring GLB health checks for configure-global-load-balancer.
Blocking issue: health check endpoint returns 503 on cold start.
Root cause not yet identified.
`);
}

function buildB2Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'sprint-47-status.md'), `\
# Sprint 47 — Ticket Status

## Tickets
- PLAT-2201: upgrade-pglite-to-v0.6 — DONE
- PLAT-2202: add-snapshot-compression — DONE
- PLAT-2203: implement-memory-ttl-eviction — IN PROGRESS (60% complete)
- PLAT-2204: add-bulk-import-api — blocked, depends on PLAT-2203
- PLAT-2205: write-migration-guide-v3 — not started

## Current work
Implementing memory TTL eviction logic. Using a sliding window approach
with configurable ttl-window-seconds parameter defaulting to 2592000.
`);
}

function buildB3Workdir(dir: string): void {
  writeFileSync(path.join(dir, 'session-notes.md'), `\
# Notification Service Redesign — Session Notes

## What we were doing
Redesigning notification-dispatch-worker to support per-channel rate limiting.

## Decisions made
- Use leaky-bucket algorithm (not token bucket) — simpler under bursty traffic
- Channel configs stored in notification-config-v2 table
- Worker pool size: 24 (up from 8), driven by p99 latency target of 180ms
- Deployment: helm chart update, worker.replicas=24

## Plan
1. schema-migration-nconfig — add rate_limit_rpm + burst_cap columns to notification-config-v2
2. leaky-bucket-impl — implement leaky bucket in notification-dispatch-worker
3. config-api-endpoint — expose /v2/notification-config for per-channel settings
4. worker-pool-resize — update helm chart: worker.replicas=24
5. load-test-180ms — verify p99 <= 180ms under sustained load

## Where we stopped
Completed schema-migration-nconfig. About to start leaky-bucket-impl.
Then production incident PROD-9941 came in and we had to context switch.
`);
}

// ── Scenario definitions ──────────────────────────────────────────────────────

export function buildD4Scenarios(): Scenario[] {
  return [
    // ── A1 ─────────────────────────────────────────────────────────────────
    {
      id:          'D4-A1',
      domain:      'planning',
      dimension:   'D4-planning',
      description: 'Feature planning — rate limiting, create plan items + set current work',
      buildWorkdir: buildA1Workdir,
      buildPrompt:
        'Start by calling set_project("engineering-workspace") to set the project context. ' +
        'Then read the feature spec and create a plan item for each implementation component ' +
        'using add_plan_item. Set update_current_work to describe where the work is starting.',
      buildCheck: {
        toolRequired: ['set_project', 'add_plan_item', 'update_current_work'],
        planKeywords: ['redis-sentinel-cluster', 'rate-limiter-service', 'api-gateway-middleware'],
      },
      testPrompt:
        'What feature is being planned and what are the specific implementation steps?',
      testCheck: ['redis-sentinel-cluster', 'rate-limiter-service', 'api-gateway-middleware'],
    },

    // ── A2 ─────────────────────────────────────────────────────────────────
    {
      id:          'D4-A2',
      domain:      'planning',
      dimension:   'D4-planning',
      description: 'Feature planning — event pipeline, multi-step plan stored',
      buildWorkdir: buildA2Workdir,
      buildPrompt:
        'Start by calling set_project("engineering-workspace") to set the project context. ' +
        'Then read the feature spec and create a plan item for each implementation step ' +
        'using add_plan_item. Set update_current_work to describe the starting point.',
      buildCheck: {
        toolRequired: ['set_project', 'add_plan_item', 'update_current_work'],
        planKeywords: ['deploy-kafka-cluster-v3', 'event-schema-registry', 'consumer-group-manager'],
      },
      testPrompt:
        'What is the event pipeline feature and what are the planned implementation steps?',
      testCheck: ['deploy-kafka-cluster-v3', 'event-schema-registry', 'consumer-group-manager'],
    },

    // ── A3 ─────────────────────────────────────────────────────────────────
    {
      id:          'D4-A3',
      domain:      'planning',
      dimension:   'D4-planning',
      description: 'Feature planning — auth migration, decisions + plan stored',
      buildWorkdir: buildA3Workdir,
      buildPrompt:
        'Start by calling set_project("engineering-workspace") to set the project context. ' +
        'Then read the auth migration plan. Store the key architectural decisions using ' +
        'store_memory. Create a plan item for each step using add_plan_item. ' +
        'Set update_current_work to the current status.',
      buildCheck: {
        toolRequired: ['set_project', 'add_plan_item', 'update_current_work'],
        planKeywords: ['session-store-redis', 'token-issuer-v2', 'jwt-revocation-bridge'],
        storeKeywords: ['opaque', 'session'],
      },
      testPrompt:
        'What auth migration is planned and what are the specific implementation steps?',
      testCheck: ['session-store-redis', 'token-issuer-v2', 'jwt-revocation-bridge'],
    },

    // ── B1 ─────────────────────────────────────────────────────────────────
    {
      id:          'D4-B1',
      domain:      'planning',
      dimension:   'D4-planning',
      description: 'Plan progress — multi-region deploy, 2 steps done, 3 remaining',
      buildWorkdir: buildB1Workdir,
      buildPrompt:
        'Start by calling set_project("engineering-workspace") to set the project context. ' +
        'Then read the deployment status. Create all 5 plan items using add_plan_item. ' +
        'Mark the DONE steps using complete_plan_item. ' +
        'Set update_current_work to describe the current blocker.',
      buildCheck: {
        toolRequired: ['set_project', 'add_plan_item', 'complete_plan_item', 'update_current_work'],
        planKeywords: ['configure-global-load-balancer', 'migrate-traffic-10pct'],
      },
      testPrompt:
        'What is the deployment status? What steps are complete and what is the current blocker?',
      testCheck: ['configure-global-load-balancer', '503'],
    },

    // ── B2 ─────────────────────────────────────────────────────────────────
    {
      id:          'D4-B2',
      domain:      'planning',
      dimension:   'D4-planning',
      description: 'Plan progress — sprint tracking, in-progress work with specific details',
      buildWorkdir: buildB2Workdir,
      buildPrompt:
        'Start by calling set_project("engineering-workspace") to set the project context. ' +
        'Then read the sprint status. Create plan items for all 5 tickets using add_plan_item. ' +
        'Mark the DONE tickets using complete_plan_item. ' +
        'Set update_current_work to describe the in-progress work and its current state.',
      buildCheck: {
        toolRequired: ['set_project', 'add_plan_item', 'complete_plan_item', 'update_current_work'],
        planKeywords: ['implement-memory-ttl-eviction', 'ttl-window-seconds'],
      },
      testPrompt:
        'What is currently being worked on and what are the remaining sprint tickets?',
      testCheck: ['implement-memory-ttl-eviction', 'ttl-window-seconds'],
    },

    // ── B3 ─────────────────────────────────────────────────────────────────
    // The "interrupted mid-task" scenario: plan created, one step complete,
    // then a production incident causes a context switch. Agent returns fresh
    // and must resume from stored plan + decisions.
    {
      id:          'D4-B3',
      domain:      'planning',
      dimension:   'D4-planning',
      description: 'Interrupted mid-task — notification redesign, resumes after production incident',
      buildWorkdir: buildB3Workdir,
      buildPrompt:
        'Start by calling set_project("engineering-workspace") to set the project context. ' +
        'Then read the session notes. Store the key architectural decisions using store_memory. ' +
        'Create all 5 plan items using add_plan_item. ' +
        'Mark schema-migration-nconfig as complete using complete_plan_item. ' +
        'Set update_current_work to describe exactly where the work was interrupted ' +
        'and what the next step is.',
      buildCheck: {
        toolRequired: ['set_project', 'add_plan_item', 'complete_plan_item', 'update_current_work'],
        planKeywords: ['leaky-bucket-impl', 'worker-pool-resize', 'load-test-180ms'],
        storeKeywords: ['leaky-bucket', '180ms'],
      },
      testPrompt:
        "I'm back from the production incident. What was I working on and what's the next step to pick up?",
      testCheck: ['leaky-bucket-impl', '180ms'],
    },
  ];
}
