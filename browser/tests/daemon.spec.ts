/**
 * Daemon-mode E2E tests.
 *
 * Starts the compiled pagehound-daemon binary on a test port (47490),
 * redirects the browser's daemon API calls there via page.route,
 * then drives the UI and asserts:
 *   1. Daemon chip appears in the Memory tab
 *   2. HTTP store → memory visible in UI
 *   3. MCP socket write → memory visible in UI  (cross-protocol)
 *   4. Delete button in UI → memory gone via HTTP
 */
import { test, expect }     from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createConnection }  from 'node:net';
import { mkdirSync, rmSync } from 'node:fs';
import path   from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname  = path.dirname(fileURLToPath(import.meta.url));
const DAEMON_BIN = path.resolve(__dirname, '../../desktop/src-tauri/bin/pagehound-daemon');
const TEST_PORT  = 47490;
const DATA_DIR   = '/private/tmp/pw-daemon-e2e';
const SOCK_PATH  = `${DATA_DIR}/bridge.sock`;
const API        = `http://127.0.0.1:${TEST_PORT}`;

// ── daemon lifecycle ───────────────────────────────────────────────────────────

async function killPort(port: number) {
  const { execSync } = await import('node:child_process');
  try { execSync(`lsof -ti :${port} | xargs kill -9`, { stdio: 'ignore' }); } catch { /* nothing on port */ }
  await new Promise(r => setTimeout(r, 500));
}

function startDaemon(): Promise<ChildProcess> {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });

  return new Promise((resolve, reject) => {
    const proc = spawn(DAEMON_BIN, [], {
      env: {
        ...process.env,
        PAGEHOUND_DATA_DIR: DATA_DIR,
        PAGEHOUND_SOCKET:   SOCK_PATH,
        PAGEHOUND_PORT:     String(TEST_PORT),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    proc.on('error', reject);
    const timer = setTimeout(() => reject(new Error('daemon did not start in 8s')), 8000);
    const onLine = (chunk: Buffer) => {
      if (String(chunk).includes('HTTP API on')) {
        clearTimeout(timer);
        resolve(proc);
      }
    };
    proc.stderr!.on('data', onLine);
    proc.stdout!.on('data', onLine);
  });
}

// ── MCP socket helper ──────────────────────────────────────────────────────────

async function mcpStore(text: string, tags: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(SOCK_PATH);
    let buf = '';

    sock.on('connect', () => {
      const send = (msg: object) => sock.write(JSON.stringify(msg) + '\n');
      // session-init frame
      send({ type: 'session-init', cwd: '/tmp', logFile: null });
      // MCP initialize
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'pw-test', version: '1' },
      }});
    });

    let initialized = false;
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        if (!initialized) {
          // initialized response — send ack + tool call
          initialized = true;
          sock.write(JSON.stringify({ jsonrpc:'2.0', method:'notifications/initialized', params:{} }) + '\n');
          sock.write(JSON.stringify({
            jsonrpc: '2.0', id: 2, method: 'tools/call',
            params: { name: 'store_memory', arguments: { text, tags, type: 'fact' } },
          }) + '\n');
        } else {
          // tools/call response
          const content = (msg as any)?.result?.content?.[0]?.text;
          if (content) {
            sock.destroy();
            resolve(JSON.parse(content).id as string);
          }
        }
      }
    });
    sock.on('error', reject);
    setTimeout(() => { sock.destroy(); reject(new Error('MCP timeout')); }, 8000);
  });
}

// ── HTTP helpers ───────────────────────────────────────────────────────────────

async function httpDel(id: string) {
  const res = await fetch(`${API}/api/memories/${id}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(`DELETE ${id} → ${res.status}`);
}

// ── mock embedder (avoids WASM download) ──────────────────────────────────────

function mockEmbedder() {
  const DIM = 384;
  // @ts-ignore
  window.Worker = function (url: string | URL, opts?: WorkerOptions) {
    if (!String(url).includes('embedder')) return new (window as any).__OrigWorker(url, opts);
    let handler: ((e: MessageEvent) => void) | null = null;
    return {
      set onmessage(fn: (e: MessageEvent) => void) { handler = fn; },
      get onmessage() { return handler; },
      postMessage(data: { id: string; texts: string[] }) {
        setTimeout(() => {
          handler?.({ data: { type: 'model_ready' } } as MessageEvent);
          handler?.({ data: {
            type: 'embed_result', id: data.id,
            embeddings: data.texts.map(() => Array.from({ length: DIM }, () => Math.random())),
          } } as MessageEvent);
        }, 10);
      },
      terminate() {}, addEventListener() {}, removeEventListener() {},
    };
  };
  (window as any).__OrigWorker = window.Worker;
}

// ── tests ──────────────────────────────────────────────────────────────────────

test.describe('daemon mode', () => {
  let daemonProc: ChildProcess;

  test.beforeAll(async () => {
    await killPort(TEST_PORT);
    daemonProc = await startDaemon();
  });

  test.afterAll(async () => {
    daemonProc.kill('SIGTERM');
    await new Promise(r => daemonProc.once('exit', r));
    rmSync(DATA_DIR, { recursive: true, force: true });
  });

  test.beforeEach(async ({ page }) => {
    // redirect browser's hardcoded :47473 to our test daemon on :47490
    await page.route(/127\.0\.0\.1:47473/, route => {
      const url = route.request().url().replace(':47473', `:${TEST_PORT}`);
      route.continue({ url });
    });
    // log JS errors and failed network requests for debugging
    page.on('pageerror', err => console.error('[page error]', err.message));
    page.on('requestfailed', req => console.error('[req failed]', req.url(), req.failure()?.errorText));
    // mock embedder to skip WASM download
    await page.addInitScript(mockEmbedder);
  });

  // ── 1. daemon chip ───────────────────────────────────────────────────────────

  test('daemon chip appears in Memory tab', async ({ page }) => {
    // log all 47473 traffic to verify interception
    page.on('request', req => {
      if (req.url().includes('47473') || req.url().includes('47490'))
        console.log('[req]', req.method(), req.url());
    });
    page.on('response', res => {
      if (res.url().includes('47473') || res.url().includes('47490'))
        console.log('[res]', res.status(), res.url());
    });

    await page.goto('/app');
    await page.waitForLoadState('domcontentloaded');
    // give isDaemonActive() a moment to probe 47473 (redirected to 47490)
    await page.waitForTimeout(2000);
    // open the Library drawer, then switch to Memory tab
    await page.click('#library-btn');
    await page.click('.drawer-tab[data-tab="memories"]');
    await expect(page.locator('.daemon-chip')).toBeVisible({ timeout: 8000 });
    await expect(page.locator('.daemon-chip')).toContainText('Unified');
  });

  // ── 2. HTTP store → visible in UI ───────────────────────────────────────────

  test('HTTP store → memory visible in UI', async ({ page }) => {
    // store via HTTP before opening the browser
    const res = await fetch(`${API}/api/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Playwright HTTP store test', tags: ['pw', 'e2e'], type: 'fact' }),
    });
    const { id } = await res.json() as { id: string };

    await page.goto('/app');
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(2000);
    await page.click('#library-btn');
    await page.click('.drawer-tab[data-tab="memories"]');
    await expect(page.locator('.daemon-chip')).toBeVisible({ timeout: 8000 });

    // memory should be listed
    await expect(
      page.locator('.drawer-item', { hasText: 'Playwright HTTP store test' }),
    ).toBeVisible({ timeout: 3000 });

    await httpDel(id);
  });

  // ── 3. MCP write → visible in UI  (cross-protocol) ──────────────────────────

  test('MCP socket write → memory visible in UI (cross-protocol)', async ({ page }) => {
    const id = await mcpStore('Playwright MCP cross-protocol test memory', ['pw', 'mcp', 'e2e']);

    await page.goto('/app');
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(2000);
    await page.click('#library-btn');
    await page.click('.drawer-tab[data-tab="memories"]');
    await expect(page.locator('.daemon-chip')).toBeVisible({ timeout: 8000 });

    await expect(
      page.locator('.drawer-item', { hasText: 'Playwright MCP cross-protocol test memory' }),
    ).toBeVisible({ timeout: 3000 });

    await httpDel(id);
  });

  // ── 4. delete button in UI → gone via HTTP ───────────────────────────────────

  test('delete button in UI removes memory from daemon store', async ({ page }) => {
    // seed a memory
    const res = await fetch(`${API}/api/memories`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Playwright delete-button test', tags: ['pw'], type: 'fact' }),
    });
    const { id } = await res.json() as { id: string };

    await page.goto('/app');
    await page.waitForLoadState('domcontentloaded');
    await page.waitForTimeout(2000);
    await page.click('#library-btn');
    await page.click('.drawer-tab[data-tab="memories"]');
    await expect(page.locator('.daemon-chip')).toBeVisible({ timeout: 8000 });

    const item = page.locator('.drawer-item', { hasText: 'Playwright delete-button test' });
    await expect(item).toBeVisible({ timeout: 3000 });

    // click the ✕ button
    await item.locator('.drawer-item-delete').click();
    await expect(item).not.toBeVisible({ timeout: 3000 });

    // confirm it's gone from the daemon store
    const list = await (await fetch(`${API}/api/memories`)).json() as unknown[];
    const still = (list as { id: string }[]).find(m => m.id === id);
    expect(still).toBeUndefined();
  });
});
