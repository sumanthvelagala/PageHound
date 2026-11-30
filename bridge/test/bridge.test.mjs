import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../src/index.mjs';

const ORIGIN = 'http://localhost:5173';

function start(opts = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines = [];
  const waiters = [];
  let buf = '';
  output.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      const w = waiters.shift();
      w ? w(msg) : lines.push(msg);
    }
  });
  const bridge = createBridge({ port: 0, input, output, log: () => {}, ...opts });
  const next = () => new Promise(res => (lines.length ? res(lines.shift()) : waiters.push(res)));
  const rpc = async (id, method, params) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    return next();
  };
  return { bridge, rpc, input };
}

function connectTab(bridge, origin = ORIGIN) {
  const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}`, { headers: { Origin: origin } });
  return new Promise((resolve, reject) => {
    ws.onopen = () => resolve(ws);
    ws.onerror = () => reject(new Error('connect failed'));
  });
}

test('initialize and tools/list', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'pdf-search-bridge');
  const list = await rpc(2, 'tools/list');
  assert.equal(list.result.tools.length, 18);
  assert.deepEqual(list.result.tools.slice(0, 3).map(t => t.name), ['search_documents', 'list_documents', 'read_page']);
  assert.equal((await rpc(3, 'nope')).error.code, -32601);
  bridge.close();
});

test('tool call without a tab explains what to do', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const r = await rpc(1, 'tools/call', { name: 'list_documents', arguments: {} });
  assert.equal(r.result.isError, true);
  assert.match(r.result.content[0].text, /No browser tab/);
  bridge.close();
});

test('relays a call to the tab and returns its result', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.send(JSON.stringify({ type: 'hello', app: 'pdf-search', version: '1' }));
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'search_documents');
    assert.deepEqual(m.args, { query: 'attention', k: 3 });
    tab.send(JSON.stringify({ id: m.id, result: [{ file: 'a.pdf', page: 2, text: 'hello' }] }));
  };
  const r = await rpc(1, 'tools/call', { name: 'search_documents', arguments: { query: 'attention', k: 3 } });
  assert.equal(r.result.isError, undefined);
  assert.deepEqual(JSON.parse(r.result.content[0].text), [{ file: 'a.pdf', page: 2, text: 'hello' }]);
  assert.equal(bridge.tabInfo.app, 'pdf-search');
  tab.close();
  bridge.close();
});

test('tab errors become isError results; bad args never reach the tab', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  let calls = 0;
  tab.onmessage = e => { calls++; tab.send(JSON.stringify({ id: JSON.parse(e.data).id, error: 'still indexing' })); };
  const r = await rpc(1, 'tools/call', { name: 'read_page', arguments: { file: 'a.pdf', page: 1 } });
  assert.equal(r.result.isError, true);
  assert.equal(r.result.content[0].text, 'still indexing');
  const bad = await rpc(2, 'tools/call', { name: 'search_documents', arguments: { query: '' } });
  assert.match(bad.result.content[0].text, /Invalid arguments/);
  assert.equal(calls, 1);
  tab.close();
  bridge.close();
});

test('wrong origin is rejected', async () => {
  const { bridge } = start();
  await bridge.ready;
  await assert.rejects(connectTab(bridge, 'https://evil.example'));
  bridge.close();
});

test('times out when the tab never answers', async () => {
  const { bridge, rpc } = start({ timeoutMs: 100 });
  await bridge.ready;
  const tab = await connectTab(bridge);
  const r = await rpc(1, 'tools/call', { name: 'list_documents', arguments: {} });
  assert.match(r.result.content[0].text, /did not answer/);
  tab.close();
  bridge.close();
});

test('pending call fails fast if the tab disconnects; newer tab replaces older', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab1 = await connectTab(bridge);
  tab1.onmessage = () => tab1.close();
  const r = await rpc(1, 'tools/call', { name: 'list_documents', arguments: {} });
  assert.match(r.result.content[0].text, /disconnected/);

  const a = await connectTab(bridge);
  const closed = new Promise(res => (a.onclose = e => res(e.code)));
  const b = await connectTab(bridge);
  assert.equal(await closed, 4000);
  b.onmessage = e => b.send(JSON.stringify({ id: JSON.parse(e.data).id, result: 'ok' }));
  const ok = await rpc(2, 'tools/call', { name: 'list_documents', arguments: {} });
  assert.equal(ok.result.content[0].text, 'ok');
  b.close();
  bridge.close();
});

test('large results are truncated; large tab frames (>64KB) parse', async () => {
  const { bridge, rpc } = start({ maxResultChars: 1000 });
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => tab.send(JSON.stringify({ id: JSON.parse(e.data).id, result: 'x'.repeat(200_000) }));
  const r = await rpc(1, 'tools/call', { name: 'list_documents', arguments: {} });
  assert.match(r.result.content[0].text, /truncated/);
  assert.ok(r.result.content[0].text.length < 1200);
  tab.close();
  bridge.close();
});

// ── arg validation for new project tools ─────────────────────────────────────

test('new project tools reject bad args before reaching the tab', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  let tabCallCount = 0;
  tab.onmessage = () => tabCallCount++;

  const badCalls = [
    { name: 'get_project_context',  arguments: {} },                            // missing project_id
    { name: 'get_project_context',  arguments: { project_id: '' } },           // empty project_id
    { name: 'update_current_work',  arguments: { project_id: 'x' } },          // missing text
    { name: 'update_current_work',  arguments: { text: 'do it' } },            // missing project_id
    { name: 'add_plan_item',        arguments: { project_id: 'x' } },          // missing text
    { name: 'add_plan_item',        arguments: { text: 'do it' } },            // missing project_id
    { name: 'complete_plan_item',   arguments: {} },                            // missing id
    { name: 'complete_plan_item',   arguments: { id: '' } },                   // empty id
  ];

  for (const call of badCalls) {
    const r = await rpc(1, 'tools/call', call);
    assert.equal(r.result.isError, true, `${call.name} should fail: ${JSON.stringify(call.arguments)}`);
    assert.match(r.result.content[0].text, /Invalid arguments/);
  }
  assert.equal(tabCallCount, 0, 'no bad call should reach the tab');
  tab.close();
  bridge.close();
});

// ── CLAUDE.md injection ───────────────────────────────────────────────────────

test('set_project writes CLAUDE.md when claudeMdBlock is returned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pagehound-test-'));
  try {
    const { bridge, rpc } = start({ claudeMdDir: dir });
    await bridge.ready;
    const tab = await connectTab(bridge);
    tab.onmessage = e => {
      const m = JSON.parse(e.data);
      tab.send(JSON.stringify({
        id: m.id,
        result: { active: 'my-app', claudeMdBlock: '## PageHound memory · my-app\nNOW: testing\n' },
      }));
    };
    await rpc(1, 'tools/call', { name: 'set_project', arguments: { id: 'my-app' } });
    const content = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(content.includes('<!-- PageHound:start -->'));
    assert.ok(content.includes('## PageHound memory · my-app'));
    assert.ok(content.includes('NOW: testing'));
    assert.ok(content.includes('<!-- PageHound:end -->'));
    tab.close();
    bridge.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('replaces existing PageHound block without touching surrounding content', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pagehound-test-'));
  try {
    const existing = '# My Project\n\n<!-- PageHound:start -->\n## OLD\n<!-- PageHound:end -->\n\n## Other section\n';
    writeFileSync(join(dir, 'CLAUDE.md'), existing, 'utf8');
    const { bridge, rpc } = start({ claudeMdDir: dir });
    await bridge.ready;
    const tab = await connectTab(bridge);
    tab.onmessage = e => {
      const m = JSON.parse(e.data);
      tab.send(JSON.stringify({ id: m.id, result: { active: 'x', claudeMdBlock: '## PageHound memory · x\n' } }));
    };
    await rpc(1, 'tools/call', { name: 'set_project', arguments: { id: 'x' } });
    const content = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(content.includes('# My Project'));
    assert.ok(content.includes('## Other section'));
    assert.ok(content.includes('## PageHound memory · x'));
    assert.ok(!content.includes('## OLD'));
    tab.close();
    bridge.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('update_current_work also writes CLAUDE.md', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pagehound-test-'));
  try {
    const { bridge, rpc } = start({ claudeMdDir: dir });
    await bridge.ready;
    const tab = await connectTab(bridge);
    tab.onmessage = e => {
      const m = JSON.parse(e.data);
      tab.send(JSON.stringify({
        id: m.id,
        result: { id: 'mem-1', projectId: 'x', text: 'working on tests',
                  claudeMdBlock: '## PageHound memory · x\nNOW: working on tests\n' },
      }));
    };
    await rpc(1, 'tools/call', { name: 'update_current_work', arguments: { project_id: 'x', text: 'working on tests' } });
    const content = readFileSync(join(dir, 'CLAUDE.md'), 'utf8');
    assert.ok(content.includes('NOW: working on tests'));
    tab.close();
    bridge.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('no CLAUDE.md written when claudeMdBlock is absent (e.g. clear project)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pagehound-test-'));
  try {
    const { bridge, rpc } = start({ claudeMdDir: dir });
    await bridge.ready;
    const tab = await connectTab(bridge);
    tab.onmessage = e => {
      const m = JSON.parse(e.data);
      tab.send(JSON.stringify({ id: m.id, result: { active: null } }));
    };
    await rpc(1, 'tools/call', { name: 'set_project', arguments: { id: '' } });
    assert.throws(() => readFileSync(join(dir, 'CLAUDE.md'), 'utf8'));
    tab.close();
    bridge.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});
