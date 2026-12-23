/**
 * composite/d1-docs.ts — D1: Document Pipeline
 *
 * Tests the document tools: ingest_document, search_documents,
 * list_documents, read_page, remove_document.
 *
 * 9 scenarios across 3 sub-types:
 *
 *   A. Single-document retrieval (3) — agent finds one PDF, ingests it, retrieves a specific fact
 *   B. Multi-document (3) — agent ingests 2 PDFs; last scenario exercises remove_document
 *   C. Page-level retrieval (3) — multi-page PDFs with index on page 1; agent follows
 *      "see page N" hints from search results and calls read_page to get the full page
 *
 * Design rules:
 *   • All values are synthetic and unguessable from training data (non-standard numbers, opaque codes)
 *   • Build check: toolRequired['ingest_document'] — the core document ingestion must happen
 *   • Test checks: specific numeric/string values from PDF content
 *   • C sub-type: testToolRequired['read_page'] — explicitly tests page-level retrieval path
 *   • test-without baseline is 0/9 — agents cannot guess these values
 *
 * PDFs are generated from raw bytes (no external deps). Type1 Courier + WinAnsiEncoding
 * ensures pdfjs-dist text extraction works correctly for ASCII content.
 */

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Scenario } from './types.js';

// ── Minimal PDF generator ─────────────────────────────────────────────────────
// Generates a valid, pdfjs-dist-compatible PDF from plain text pages.
// Each page is a string with \n-separated lines.

function makePdf(pages: string[]): Buffer {
  const esc = (s: string) =>
    s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

  const streams = pages.map(text => {
    const lines = text.split('\n');
    let s = 'BT\n/F1 10 Tf\n72 760 Td\n14 TL\n';
    for (const line of lines) s += `(${esc(line)}) Tj\nT*\n`;
    return s + 'ET\n';
  });

  const n = pages.length;
  // Object numbering: 1=catalog, 2=pages, 3..n+2=page objs, n+3..2n+2=content, 2n+3=font
  const fontNum = 2 * n + 3;
  const totalObjs = fontNum;

  const parts: Buffer[] = [];
  let pos = 0;
  const offsets = new Array(totalObjs + 1).fill(0);

  const push = (s: string) => {
    const b = Buffer.from(s, 'latin1');
    parts.push(b);
    pos += b.length;
  };

  push('%PDF-1.4\n');

  offsets[1] = pos;
  push(`1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n`);

  offsets[2] = pos;
  const kids = Array.from({ length: n }, (_, i) => `${3 + i} 0 R`).join(' ');
  push(`2 0 obj\n<</Type /Pages /Kids [${kids}] /Count ${n}>>\nendobj\n`);

  for (let i = 0; i < n; i++) {
    const pageNum    = 3 + i;
    const contentNum = n + 3 + i;

    offsets[pageNum] = pos;
    push(
      `${pageNum} 0 obj\n<</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]` +
      ` /Contents ${contentNum} 0 R /Resources <</Font <</F1 ${fontNum} 0 R>>>>>>\nendobj\n`,
    );

    offsets[contentNum] = pos;
    const sd    = streams[i];
    const sdLen = Buffer.byteLength(sd, 'latin1');
    push(`${contentNum} 0 obj\n<</Length ${sdLen}>>\nstream\n${sd}endstream\nendobj\n`);
  }

  offsets[fontNum] = pos;
  push(
    `${fontNum} 0 obj\n<</Type /Font /Subtype /Type1 /BaseFont /Courier` +
    ` /Encoding /WinAnsiEncoding>>\nendobj\n`,
  );

  const xrefPos = pos;
  let xref = `xref\n0 ${totalObjs + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= totalObjs; i++) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  xref += `trailer\n<</Size ${totalObjs + 1} /Root 1 0 R>>\nstartxref\n${xrefPos}\n%%EOF\n`;
  push(xref);

  return Buffer.concat(parts);
}

// ── A: Single-document retrieval ─────────────────────────────────────────────
// One PDF per scenario. Agent must discover it, ingest it, then answer a
// question that requires searching the indexed content.

function buildA1Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'payment-api-spec.pdf'),
    makePdf([
      `Payment Service API Reference v2.1\n` +
      `\n` +
      `Endpoints\n` +
      `\n` +
      `POST /v2/payments\n` +
      `  Rate limit: 120 requests per minute\n` +
      `  Description: Initiate a payment transaction\n` +
      `  Auth: Bearer token required\n` +
      `\n` +
      `POST /v2/refunds\n` +
      `  Rate limit: 30 requests per minute\n` +
      `  Description: Initiate a refund for a completed payment\n` +
      `\n` +
      `GET /v2/payments/{id}\n` +
      `  Rate limit: 600 requests per minute\n` +
      `  Description: Retrieve payment status\n` +
      `\n` +
      `Error Codes\n` +
      `  PAY-4001: Invalid currency code\n` +
      `  PAY-4002: Insufficient funds\n` +
      `  PAY-5001: Downstream processor unavailable`,
    ]),
  );
}

function buildA2Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'platform-db-config.pdf'),
    makePdf([
      `Platform Database Configuration Reference 3.4\n` +
      `\n` +
      `Connection Settings\n` +
      `  max_pool_size: 437\n` +
      `  min_pool_size: 10\n` +
      `  connection_timeout_ms: 8500\n` +
      `  idle_timeout_ms: 30000\n` +
      `\n` +
      `Replication\n` +
      `  replica_lag_threshold_ms: 250\n` +
      `  failover_timeout_s: 45\n` +
      `\n` +
      `Maintenance\n` +
      `  vacuum_schedule: 0 2 * * 0\n` +
      `  analyze_threshold: 0.05`,
    ]),
  );
}

function buildA3Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'deployment-runbook.pdf'),
    makePdf([
      `Deployment Runbook v7\n` +
      `\n` +
      `Error Codes\n` +
      `\n` +
      `E-5529: replica_count_below_minimum\n` +
      `  Service has fewer healthy replicas than the required minimum.\n` +
      `  Recovery: scale up the deployment, check node availability.\n` +
      `\n` +
      `E-5530: config_map_missing\n` +
      `  Required ConfigMap not found in namespace.\n` +
      `  Recovery: re-apply manifests from the infra repo.\n` +
      `\n` +
      `E-5531: liveness_probe_failed\n` +
      `  Container failed liveness probe three times consecutively.\n` +
      `  Recovery: check application logs, restart pod manually if needed.`,
    ]),
  );
}

// ── B: Multi-document ─────────────────────────────────────────────────────────
// Two PDFs per scenario. Agent must ingest both and search the right one.
// B3 additionally exercises remove_document.

function buildB1Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'auth-service-spec.pdf'),
    makePdf([
      `Auth Service Specification v4\n` +
      `\n` +
      `Token Configuration\n` +
      `  Access token TTL: 3600 seconds\n` +
      `  Refresh token TTL: 2592000 seconds\n` +
      `  Service account JWT expiry: 900 seconds\n` +
      `  Token signing algorithm: RS256\n` +
      `\n` +
      `Scopes\n` +
      `  read:profile, write:profile, admin:users`,
    ]),
  );
  writeFileSync(
    path.join(dir, 'storage-service-spec.pdf'),
    makePdf([
      `Storage Service Specification v2\n` +
      `\n` +
      `Bucket Configuration\n` +
      `  Maximum bucket name length: 47 characters\n` +
      `  Allowed characters: lowercase letters, digits, hyphens\n` +
      `  Cross-region replication lag: 12 seconds\n` +
      `\n` +
      `Quota\n` +
      `  Default storage quota: 500 GB per account`,
    ]),
  );
}

function buildB2Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'compute-api-spec.pdf'),
    makePdf([
      `Compute API Specification v3\n` +
      `\n` +
      `Instance Types\n` +
      `  c2-standard-8: 8 vCPU, 32 GB RAM\n` +
      `  c2-standard-16: 16 vCPU, 64 GB RAM\n` +
      `  c2-standard-32: 32 vCPU, 128 GB RAM\n` +
      `\n` +
      `Quotas\n` +
      `  Max instances per zone: 240\n` +
      `  Max vCPUs per region: 1200`,
    ]),
  );
  writeFileSync(
    path.join(dir, 'networking-api-spec.pdf'),
    makePdf([
      `Networking API Specification v5\n` +
      `\n` +
      `VPC Configuration\n` +
      `  Max VPCs per project: 15\n` +
      `  Max subnets per VPC: 500\n` +
      `  Subnet CIDR minimum prefix length: /29\n` +
      `\n` +
      `Firewall\n` +
      `  Max firewall rules per VPC: 300\n` +
      `  Priority range: 0 to 65534`,
    ]),
  );
}

function buildB3Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'payments-api-v1.pdf'),
    makePdf([
      `Payments API v1 - DEPRECATED\n` +
      `\n` +
      `This version is deprecated and contains legacy endpoints only.\n` +
      `Do not use in new integrations. Migrate to v2 before 2027-01-01.\n` +
      `\n` +
      `Legacy rate limit: 80 requests per minute\n` +
      `\n` +
      `Endpoints (legacy)\n` +
      `  POST /v1/charge\n` +
      `  GET /v1/charge/{id}`,
    ]),
  );
  writeFileSync(
    path.join(dir, 'payments-api-v2.pdf'),
    makePdf([
      `Payments API v2 - Current\n` +
      `\n` +
      `Supported until 2029-06-01.\n` +
      `\n` +
      `Rate limit: 250 requests per second\n` +
      `\n` +
      `Endpoints\n` +
      `  POST /v2/payments\n` +
      `  GET /v2/payments/{id}\n` +
      `  POST /v2/refunds\n` +
      `\n` +
      `Auth: OAuth 2.0 Bearer token`,
    ]),
  );
}

// ── Scenario definitions ──────────────────────────────────────────────────────

function buildD1ABScenarios(): Scenario[] {
  return [
    // ── A1 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-A1',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Single PDF — API rate limit retrieval',
      buildWorkdir: buildA1Workdir,
      buildPrompt:
        'You have been given a workspace with a reference PDF. ' +
        'Index it using ingest_document so it is searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'What is the rate limit for the POST /v2/payments endpoint in the payment service API?',
      testCheck: ['120'],
    },

    // ── A2 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-A2',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Single PDF — config value retrieval',
      buildWorkdir: buildA2Workdir,
      buildPrompt:
        'You have been given a workspace with a reference PDF. ' +
        'Index it using ingest_document so it is searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'What is the max_pool_size value documented in the platform database config reference?',
      testCheck: ['437'],
    },

    // ── A3 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-A3',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Single PDF — error code lookup',
      buildWorkdir: buildA3Workdir,
      buildPrompt:
        'You have been given a workspace with a reference PDF. ' +
        'Index it using ingest_document so it is searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'What does error code E-5529 mean according to the deployment runbook?',
      testCheck: ['E-5529', 'replica'],
    },

    // ── B1 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-B1',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Two PDFs — retrieve specific fact from the right document',
      buildWorkdir: buildB1Workdir,
      buildPrompt:
        'You have been given a workspace with two reference PDFs. ' +
        'Index both using ingest_document so they are searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'According to the auth service spec, what is the JWT expiry for service accounts?',
      testCheck: ['900'],
    },

    // ── B2 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-B2',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Two PDFs — cross-document search, correct source',
      buildWorkdir: buildB2Workdir,
      buildPrompt:
        'You have been given a workspace with two reference PDFs. ' +
        'Index both using ingest_document so they are searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'What is the maximum number of subnets allowed per VPC according to the networking API spec?',
      testCheck: ['500'],
    },

    // ── B3 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-B3',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Two PDFs — ingest both, then remove the deprecated v1',
      buildWorkdir: buildB3Workdir,
      buildPrompt:
        'You have been given a workspace with two versions of a payments API spec. ' +
        'Index both PDFs using ingest_document. ' +
        'The v1 spec is deprecated — after indexing, remove it using remove_document ' +
        'so only the current v2 spec remains searchable.',
      buildCheck: {
        toolRequired: ['ingest_document', 'remove_document'],
      },
      testPrompt:
        'Search the indexed documents for the payments API rate limit. What rate limit is documented?',
      testCheck: ['250'],
    },
  ];
}

// ── C workdir builders (page-level retrieval) ─────────────────────────────────
// Each PDF has a page-1 index that says "see page N for the complete <X>".
// The specific answer only appears on the referenced page, so the natural path
// is: search_documents → see "page 2" hint → read_page(docId, 2) → extract value.

function buildC1Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'payments-error-reference.pdf'),
    makePdf([
      // Page 1: index / overview
      `Payments API -- Error Code Reference Guide\n` +
      `\n` +
      `Chapter 1: Overview\n` +
      `This guide documents all structured error codes returned by the Payments API.\n` +
      `Codes follow the format PAY-XXXX where XXXX is a numeric identifier.\n` +
      `\n` +
      `Error categories:\n` +
      `  4xxx -- Client errors: invalid input, auth failures, quota\n` +
      `  5xxx -- Server errors: internal failures, downstream timeouts\n` +
      `  7xxx -- Rate limiting: burst cap, sustained rate, account throttle\n` +
      `\n` +
      `For the complete error code table with descriptions, see page 2.`,

      // Page 2: full error table
      `Error Code Reference -- Complete Table\n` +
      `\n` +
      `PAY-4001: invalid_currency -- Currency code not in ISO 4217\n` +
      `PAY-4002: missing_amount -- Request body missing required amount field\n` +
      `PAY-4003: amount_too_small -- Amount below minimum threshold of 0.01\n` +
      `PAY-4004: amount_too_large -- Amount exceeds maximum of 999999.99\n` +
      `PAY-4005: duplicate_idempotency_key -- Key already used within 24h window\n` +
      `PAY-4101: invalid_merchant_id -- Merchant ID not found in registry\n` +
      `PAY-4102: merchant_suspended -- Merchant account is currently suspended\n` +
      `PAY-4103: insufficient_permissions -- Token missing required payment:write scope\n` +
      `PAY-5001: upstream_timeout -- Downstream processor did not respond within 8s\n` +
      `PAY-5002: processor_rejected -- Downstream processor returned a hard decline\n` +
      `PAY-5003: internal_routing_error -- Unable to select a valid processor route\n` +
      `PAY-7734: quota_exceeded_burst -- Request rate exceeds burst_cap of 50 rps\n` +
      `PAY-7735: quota_exceeded_sustained -- Sustained rate is above the 120 rps limit\n` +
      `PAY-7736: account_rate_limited -- This merchant account is temporarily throttled\n` +
      `PAY-7737: global_rate_limited -- System-wide rate limiting is currently active`,
    ]),
  );
}

function buildC2Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'stream-processor-config.pdf'),
    makePdf([
      // Page 1: overview + reference pointer
      `Stream Processor Service -- Configuration Guide\n` +
      `\n` +
      `Overview\n` +
      `The stream-processor-service handles real-time event ingestion from Kafka topics.\n` +
      `Quick start: set KAFKA_BROKERS and SCHEMA_REGISTRY_URL, then deploy.\n` +
      `\n` +
      `For the complete configuration parameter reference with defaults, see page 2.`,

      // Page 2: full config table
      `Configuration Parameters -- Complete Reference\n` +
      `\n` +
      `KAFKA_BROKERS            comma-separated broker addresses (required)\n` +
      `SCHEMA_REGISTRY_URL      Avro schema registry endpoint (required)\n` +
      `CONSUMER_GROUP_ID        consumer group id, default: stream-proc-default\n` +
      `MAX_POLL_RECORDS         max records per poll, default: 500\n` +
      `SESSION_TIMEOUT_MS       consumer session timeout ms, default: 30000\n` +
      `BATCH_FLUSH_INTERVAL_MS  flush batches to sink every N ms, default: 3750\n` +
      `BATCH_MAX_SIZE           max records per batch before forced flush, default: 1000\n` +
      `RETRY_BACKOFF_BASE_MS    base backoff for retries ms, default: 250\n` +
      `MAX_RETRY_ATTEMPTS       maximum retry count before DLQ, default: 7\n` +
      `DLQ_TOPIC_SUFFIX         dead letter queue topic suffix, default: .dlq\n` +
      `COMPRESSION_TYPE         message compression (none/gzip/lz4), default: lz4\n` +
      `ENABLE_SCHEMA_VALIDATION validate messages against registry, default: true`,
    ]),
  );
}

function buildC3Workdir(dir: string): void {
  writeFileSync(
    path.join(dir, 'auth-service-dev-guide.pdf'),
    makePdf([
      // Page 1: overview with explicit page references
      `Auth Service -- Developer Guide\n` +
      `\n` +
      `Overview\n` +
      `The auth service uses a challenge-response protocol with signed nonces.\n` +
      `Nonces are single-use challenge values issued per authentication request.\n` +
      `\n` +
      `Contents:\n` +
      `  Page 2: Nonce format specification and signing algorithm\n` +
      `  Page 3: Token exchange endpoints and response schemas`,

      // Page 2: nonce format spec
      `Nonce Format Specification\n` +
      `\n` +
      `Nonces are issued by POST /v2/auth/challenge and must be signed before use.\n` +
      `\n` +
      `Format: {prefix}{timestamp_ms}_{random_hex_16}\n` +
      `Prefix: ph-n-\n` +
      `Example: ph-n-1735000000000_a3f8c2d1e9b04765\n` +
      `\n` +
      `Properties:\n` +
      `  Prefix must be exactly ph-n- (5 characters including trailing dash)\n` +
      `  Timestamp is Unix epoch milliseconds at time of issuance\n` +
      `  Random component: 16 hex characters, cryptographically random (CSPRNG)\n` +
      `  Total length: 37 to 40 characters depending on timestamp\n` +
      `  Validity window: 300 seconds from time of issuance\n` +
      `\n` +
      `Nonce reuse detection: Redis SET with 300s TTL keyed on the full nonce value.`,

      // Page 3: endpoints
      `Token Exchange Endpoints\n` +
      `\n` +
      `POST /v2/auth/challenge\n` +
      `  Issues a new nonce. No request body required.\n` +
      `  Response: { nonce: string, expires_at: number }\n` +
      `\n` +
      `POST /v2/auth/verify\n` +
      `  Accepts a signed nonce, returns a session token.\n` +
      `  Body: { nonce: string, signature: string, public_key_id: string }\n` +
      `  Response: { session_token: string, expires_at: number }\n` +
      `\n` +
      `POST /v2/auth/refresh\n` +
      `  Exchanges a valid session token for a fresh one.\n` +
      `  Body: { session_token: string }\n` +
      `  Response: { session_token: string, expires_at: number }`,
    ]),
  );
}

// ── Additional scenario definitions (C sub-type) ──────────────────────────────

function buildD1CScenarios(): Scenario[] {
  return [
    // ── C1 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-C1',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Multi-page PDF — explicit read_page to get full error table from page 2',
      buildWorkdir: buildC1Workdir,
      buildPrompt:
        'You have been given a workspace with a reference PDF. ' +
        'Index it using ingest_document so it is searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'Use list_documents to find the payments error reference guide, then call ' +
        'read_page on page 2 of that document. List all PAY-7xxx error codes from that page.',
      testCheck: ['PAY-7734', 'PAY-7737'],
      testToolRequired: ['read_page'],
    },

    // ── C2 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-C2',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: 'Multi-page PDF — explicit read_page to get default value from config table',
      buildWorkdir: buildC2Workdir,
      buildPrompt:
        'You have been given a workspace with a reference PDF. ' +
        'Index it using ingest_document so it is searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'Use list_documents to find the stream processor configuration guide, then call ' +
        'read_page on page 2 of that document. What is the default value for BATCH_FLUSH_INTERVAL_MS?',
      testCheck: ['3750'],
      testToolRequired: ['read_page'],
    },

    // ── C3 ─────────────────────────────────────────────────────────────────
    {
      id:          'D1-C3',
      domain:      'document-pipeline',
      dimension:   'D1-docs',
      description: '3-page PDF — explicit read_page on page 2 to get nonce prefix from spec',
      buildWorkdir: buildC3Workdir,
      buildPrompt:
        'You have been given a workspace with a reference PDF. ' +
        'Index it using ingest_document so it is searchable in future sessions.',
      buildCheck: {
        toolRequired: ['ingest_document'],
      },
      testPrompt:
        'Use list_documents to find the auth service developer guide, then call ' +
        'read_page on page 2 of that document. What nonce prefix format is specified there?',
      testCheck: ['ph-n-'],
      testToolRequired: ['read_page'],
    },
  ];
}

export function buildD1Scenarios(): Scenario[] {
  return [...buildD1ABScenarios(), ...buildD1CScenarios()];
}
