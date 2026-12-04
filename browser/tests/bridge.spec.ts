/**
 * MCP bridge round-trip tests.
 *
 * Starts the real bridge process on port 9335 (avoiding the default 9334),
 * connects the browser tab to it, then drives JSON-RPC messages over the
 * bridge's stdio and asserts both the protocol responses and UI side-effects.
 */
import { test, expect, type Page } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE_CLI = path.resolve(__dirname, '../../bridge/src/cli.mjs');
const BRIDGE_PORT = 9335; // avoid conflict with the default 9334

// ── bridge process ────────────────────────────────────────────────────────────

function startBridge(): Promise<ChildProcess> {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', [BRIDGE_CLI, '--port', String(BRIDGE_PORT)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    proc.on('error', reject);
    const timer = setTimeout(() => reject(new Error('Bridge did not start in 5s')), 5000);
    proc.stderr!.on('data', (chunk: Buffer) => {
      if (String(chunk).includes('listening')) {
        clearTimeout(timer);
        resolve(proc);
      }
    });
  });
}

// ── line-buffered JSON-RPC client ─────────────────────────────────────────────

class RpcClient {
  private buf = '';
  private waiting: Array<(msg: Record<string, unknown>) => void> = [];

  constructor(private proc: ChildProcess) {
    proc.stdout!.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString();
      const lines = this.buf.split('\n');
      this.buf = lines.pop()!; // keep any incomplete trailing line
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as Record<string, unknown>;
        const handler = this.waiting.shift();
        if (handler) handler(msg);
      }
    });
  }

  send(msg: object): void {
    this.proc.stdin!.write(JSON.stringify(msg) + '\n');
  }

  recv(): Promise<Record<string, unknown>> {
    return new Promise(resolve => this.waiting.push(resolve));
  }

  /** Send a request and await its response (skips any notifications). */
  async call(id: number, method: string, params?: object): Promise<Record<string, unknown>> {
    const p = this.recv();
    this.send({ jsonrpc: '2.0', id, method, params: params ?? {} });
    // skip notifications (no id) while waiting for our response
    let res = await p;
    while (res.id === undefined) res = await this.recv();
    return res;
  }
}

// ── mock embedder (same as in app.spec.ts) ────────────────────────────────────

async function injectMockEmbedder(page: Page) {
  await page.addInitScript(() => {
    const DIM = 384;
    const OrigWorker = window.Worker;
    // @ts-ignore
    window.Worker = function (url: string | URL, opts?: WorkerOptions) {
      if (String(url).includes('embedder')) {
        let msgHandler: ((e: MessageEvent) => void) | null = null;
        const mock = {
          set onmessage(fn: (e: MessageEvent) => void) { msgHandler = fn; },
          get onmessage() { return msgHandler; },
          postMessage(data: { id: string; texts: string[] }) {
            setTimeout(() => {
              msgHandler?.({ data: { type: 'model_ready' } } as MessageEvent);
              const embeddings = data.texts.map(() =>
                Array.from({ length: DIM }, () => Math.random()),
              );
              msgHandler?.({ data: { type: 'embed_result', id: data.id, embeddings } } as MessageEvent);
            }, 10);
          },
          terminate() {},
          addEventListener() {},
          removeEventListener() {},
        };
        return mock;
      }
      // @ts-ignore
      return new OrigWorker(url, opts);
    };
  });
}

// ── tests ─────────────────────────────────────────────────────────────────────

test.describe.serial('MCP bridge round-trip', () => {
  let bridge: ChildProcess;
  let rpc: RpcClient;
  let page: Page;
  let rpcId = 1;

  test.beforeAll(async ({ browser }) => {
    // 1. Start the bridge on the test port
    bridge = await startBridge();
    rpc = new RpcClient(bridge);

    // 2. MCP initialize handshake (required before tools/call)
    await rpc.call(rpcId++, 'initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: 'e2e-test', version: '1.0' },
      capabilities: {},
    });
    rpc.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    // 3. Create a browser page, inject mock embedder, point it at the test bridge
    page = await browser.newPage();
    await injectMockEmbedder(page);
    await page.addInitScript((wsUrl: string) => {
      (window as any).__bridgeWsUrl = wsUrl;
    }, `ws://127.0.0.1:${BRIDGE_PORT}`);
    await page.goto('http://localhost:5173/app');

    // 4. Enable the bridge via the chip
    await page.click('#claude-chip');
    await page.waitForFunction(
      () => document.getElementById('claude-chip')?.dataset.status === 'connected',
      { timeout: 10_000 },
    );
  });

  test.afterAll(async () => {
    bridge?.kill('SIGTERM');
    await page?.close();
  });

  // ── connection ──────────────────────────────────────────────────────────────

  test('chip shows "connected" when bridge is running', async () => {
    await expect(page.locator('#claude-chip')).toHaveAttribute('data-status', 'connected');
  });

  // ── list_documents ──────────────────────────────────────────────────────────

  test('list_documents returns a text result with no PDFs loaded', async () => {
    const res = await rpc.call(rpcId++, 'tools/call', {
      name: 'list_documents',
      arguments: {},
    });
    const content = (res.result as any)?.content;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]?.type).toBe('text');
    // No PDFs loaded — result should mention indexing or passage counts
    expect(typeof content[0]?.text).toBe('string');
  });

  // ── store_memory + UI ───────────────────────────────────────────────────────

  test('store_memory via bridge persists to the Memories UI', async () => {
    const res = await rpc.call(rpcId++, 'tools/call', {
      name: 'store_memory',
      arguments: { text: 'TypeScript is used for the browser app', tags: ['tech'] },
    });
    const content = (res.result as any)?.content;
    expect(content?.[0]?.type).toBe('text');

    // Memory should appear in the drawer
    await page.click('#library-btn');
    await page.click('[data-tab="memories"]');
    await expect(page.locator('.drawer-item-name').first()).toContainText(
      'TypeScript is used for the browser app',
    );
    await page.click('#drawer-close');
  });

  // ── list_memories ───────────────────────────────────────────────────────────

  test('list_memories returns the memory stored above', async () => {
    const res = await rpc.call(rpcId++, 'tools/call', {
      name: 'list_memories',
      arguments: {},
    });
    const text = (res.result as any)?.content?.[0]?.text as string;
    expect(text).toContain('TypeScript is used for the browser app');
  });

  // ── search_memory ───────────────────────────────────────────────────────────

  test('search_memory finds the stored memory by keyword', async () => {
    const res = await rpc.call(rpcId++, 'tools/call', {
      name: 'search_memory',
      arguments: { query: 'TypeScript browser', k: 3 },
    });
    const text = (res.result as any)?.content?.[0]?.text as string;
    expect(text).toContain('TypeScript');
  });

  // ── activity feed ───────────────────────────────────────────────────────────

  test('activity tab appears when bridge connected and shows tool calls', async () => {
    // Wait for activity tab to be shown (shown when bridge transitions to connected)
    await page.waitForFunction(
      () => !document.getElementById('activity-tab')?.hasAttribute('hidden'),
      { timeout: 10_000 },
    );

    // Trigger a tool call so the feed has at least one entry
    await rpc.call(rpcId++, 'tools/call', { name: 'list_memories', arguments: {} });

    await page.click('#library-btn');
    await page.click('#activity-tab');
    // renderActivityTab() fires when the tab is clicked; if the WS message
    // arrives slightly later, onActivity() calls renderActivityTab() again
    await expect(page.locator('.activity-item').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('.activity-tool').first()).toContainText('list_memories');
    await page.click('#drawer-close');
  });

  // ── delete_memory ───────────────────────────────────────────────────────────

  test('delete_memory removes the memory from the UI', async () => {
    // list_memories result is JSON.stringify'd — id appears as: "id": "uuid"
    const listRes = await rpc.call(rpcId++, 'tools/call', {
      name: 'list_memories',
      arguments: {},
    });
    const listText = (listRes.result as any)?.content?.[0]?.text as string;
    const idMatch = listText.match(/"id":\s*"([0-9a-f-]{36})"/i);
    expect(idMatch).not.toBeNull();
    const memId = idMatch![1];

    const delRes = await rpc.call(rpcId++, 'tools/call', {
      name: 'delete_memory',
      arguments: { id: memId },
    });
    expect((delRes.result as any)?.content?.[0]?.type).toBe('text');

    // Memories tab should now show the empty state
    await page.click('#library-btn');
    await page.click('[data-tab="memories"]');
    await expect(page.locator('.drawer-empty').first()).toContainText('No memories stored yet');
    await page.click('#drawer-close');
  });
});
