import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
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
  assert.deepEqual(list.result.tools.map(t => t.name), ['search_documents', 'list_documents', 'read_page']);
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
