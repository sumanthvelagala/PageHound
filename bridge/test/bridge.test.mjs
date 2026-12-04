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
  return { bridge, rpc, next, input };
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
  assert.equal(list.result.tools.length, 19);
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

// ── Core tool relay tests ─────────────────────────────────────────────────────

test('list_documents relays and returns doc list', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  const mockDocs = [
    { name: 'report.pdf', pages: 10, passages: 42 },
    { name: 'spec.pdf', pages: 5, passages: 20 },
  ];
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'list_documents');
    tab.send(JSON.stringify({ id: m.id, result: mockDocs }));
  };
  const r = await rpc(1, 'tools/call', { name: 'list_documents', arguments: {} });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.length, 2);
  assert.equal(result[0].name, 'report.pdf');
  assert.equal(result[1].passages, 20);
  tab.close();
  bridge.close();
});

test('read_page relays file and page, returns text', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'read_page');
    assert.equal(m.args.file, 'spec.pdf');
    assert.equal(m.args.page, 3);
    tab.send(JSON.stringify({ id: m.id, result: 'Page 3 full text content.' }));
  };
  const r = await rpc(1, 'tools/call', { name: 'read_page', arguments: { file: 'spec.pdf', page: 3 } });
  assert.equal(r.result.isError, undefined);
  assert.equal(r.result.content[0].text, 'Page 3 full text content.');
  tab.close();
  bridge.close();
});

test('store_memory sends text and type, returns stored memory', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'store_memory');
    assert.equal(m.args.text, 'We use PostgreSQL for the main DB.');
    assert.equal(m.args.type, 'architectural_decision');
    tab.send(JSON.stringify({ id: m.id, result: { id: 'mem-abc', text: 'We use PostgreSQL for the main DB.' } }));
  };
  const r = await rpc(1, 'tools/call', {
    name: 'store_memory',
    arguments: { text: 'We use PostgreSQL for the main DB.', type: 'architectural_decision' },
  });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.id, 'mem-abc');
  tab.close();
  bridge.close();
});

test('search_memory relays query and returns ranked results', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'search_memory');
    assert.equal(m.args.query, 'database choice');
    tab.send(JSON.stringify({ id: m.id, result: [
      { id: 'mem-1', text: 'We use PostgreSQL.', score: 0.95 },
      { id: 'mem-2', text: 'We use Redis for cache.', score: 0.72 },
    ]}));
  };
  const r = await rpc(1, 'tools/call', { name: 'search_memory', arguments: { query: 'database choice' } });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.length, 2);
  assert.equal(result[0].id, 'mem-1');
  tab.close();
  bridge.close();
});

test('update_memory sends correct id and text, returns new memory id', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'update_memory');
    assert.equal(m.args.id, 'mem-abc');
    assert.equal(m.args.text, 'Updated: we use PostgreSQL 16.');
    tab.send(JSON.stringify({ id: m.id, result: { id: 'mem-def', parentId: 'mem-abc' } }));
  };
  const r = await rpc(1, 'tools/call', {
    name: 'update_memory',
    arguments: { id: 'mem-abc', text: 'Updated: we use PostgreSQL 16.' },
  });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.parentId, 'mem-abc');
  tab.close();
  bridge.close();
});

test('get_project_context Tier 1 (no type) forwards project_id only', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'get_project_context');
    assert.equal(m.args.project_id, 'my-app');
    assert.equal(m.args.type, undefined);
    tab.send(JSON.stringify({ id: m.id, result: 'decision(2) · plan(3)\n[1] Use PostgreSQL\n[2] Use Vite' }));
  };
  const r = await rpc(1, 'tools/call', {
    name: 'get_project_context',
    arguments: { project_id: 'my-app' },
  });
  assert.equal(r.result.isError, undefined);
  assert.match(r.result.content[0].text, /decision/);
  tab.close();
  bridge.close();
});

test('get_project_context Tier 2 (with type) forwards type to tab', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'get_project_context');
    assert.equal(m.args.project_id, 'my-app');
    assert.equal(m.args.type, 'decision');
    tab.send(JSON.stringify({ id: m.id, result: [{ id: 'mem-1', text: 'Use PostgreSQL.', type: 'decision' }] }));
  };
  const r = await rpc(1, 'tools/call', {
    name: 'get_project_context',
    arguments: { project_id: 'my-app', type: 'decision' },
  });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result[0].type, 'decision');
  tab.close();
  bridge.close();
});

test('add_plan_item relays and returns new item id', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'add_plan_item');
    assert.equal(m.args.project_id, 'my-app');
    assert.equal(m.args.text, 'Add OAuth login');
    tab.send(JSON.stringify({ id: m.id, result: { id: 'plan-1', text: 'Add OAuth login' } }));
  };
  const r = await rpc(1, 'tools/call', {
    name: 'add_plan_item',
    arguments: { project_id: 'my-app', text: 'Add OAuth login' },
  });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.id, 'plan-1');
  tab.close();
  bridge.close();
});

test('complete_plan_item marks item done with completed_at', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'complete_plan_item');
    assert.equal(m.args.id, 'plan-1');
    tab.send(JSON.stringify({ id: m.id, result: { id: 'plan-1', completed_at: 1700000000000 } }));
  };
  const r = await rpc(1, 'tools/call', {
    name: 'complete_plan_item',
    arguments: { id: 'plan-1' },
  });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.ok(result.completed_at > 0);
  tab.close();
  bridge.close();
});

test('list_projects returns project list', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'list_projects');
    tab.send(JSON.stringify({ id: m.id, result: [
      { id: 'my-app', name: 'My App', memory_count: 5 },
      { id: 'other', name: 'Other Project', memory_count: 2 },
    ]}));
  };
  const r = await rpc(1, 'tools/call', { name: 'list_projects', arguments: {} });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.length, 2);
  assert.equal(result[0].id, 'my-app');
  tab.close();
  bridge.close();
});

test('relate_memories relays from_id, to_id, relation_type and returns ok', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'relate_memories');
    assert.equal(m.args.from_id, 'mem-new');
    assert.equal(m.args.to_id, 'mem-old');
    assert.equal(m.args.relation_type, 'SUPERSEDES');
    tab.send(JSON.stringify({ id: m.id, result: { ok: true, from_id: 'mem-new', to_id: 'mem-old', relation_type: 'SUPERSEDES' } }));
  };
  const r = await rpc(1, 'tools/call', {
    name: 'relate_memories',
    arguments: { from_id: 'mem-new', to_id: 'mem-old', relation_type: 'SUPERSEDES' },
  });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.ok, true);
  tab.close();
  bridge.close();
});

test('get_related_memories relays id and returns relation list', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'get_related_memories');
    assert.equal(m.args.id, 'mem-abc');
    tab.send(JSON.stringify({ id: m.id, result: [
      { memory: { id: 'mem-xyz', text: 'related fact' }, relation_type: 'PART_OF', direction: 'outgoing' },
    ]}));
  };
  const r = await rpc(1, 'tools/call', { name: 'get_related_memories', arguments: { id: 'mem-abc' } });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result[0].relation_type, 'PART_OF');
  assert.equal(result[0].memory.id, 'mem-xyz');
  tab.close();
  bridge.close();
});

test('delete_memory relays id and returns deleted confirmation', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'delete_memory');
    assert.equal(m.args.id, 'mem-abc');
    tab.send(JSON.stringify({ id: m.id, result: { ok: true, deleted: 'mem-abc' } }));
  };
  const r = await rpc(1, 'tools/call', { name: 'delete_memory', arguments: { id: 'mem-abc' } });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.deleted, 'mem-abc');
  tab.close();
  bridge.close();
});

test('list_memories relays and returns all memories', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  const mockMems = [
    { id: 'mem-1', text: 'Use PostgreSQL.', type: 'architectural_decision' },
    { id: 'mem-2', text: 'Prefer TypeScript.', type: 'preference' },
  ];
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'list_memories');
    tab.send(JSON.stringify({ id: m.id, result: mockMems }));
  };
  const r = await rpc(1, 'tools/call', { name: 'list_memories', arguments: {} });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.length, 2);
  assert.equal(result[1].type, 'preference');
  tab.close();
  bridge.close();
});

test('get_memory_summary relays and returns breakdown', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'get_memory_summary');
    tab.send(JSON.stringify({ id: m.id, result: {
      total: 7,
      by_type: { fact: 3, preference: 2, lesson: 1, decision: 1 },
      by_project: { 'my-app': 5, '(global)': 2 },
      top_tags: [{ tag: 'auth', count: 3 }],
    }}));
  };
  const r = await rpc(1, 'tools/call', { name: 'get_memory_summary', arguments: {} });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.total, 7);
  assert.equal(result.by_type.fact, 3);
  tab.close();
  bridge.close();
});

test('get_memory_history relays id and returns version chain', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    assert.equal(m.tool, 'get_memory_history');
    assert.equal(m.args.id, 'mem-abc');
    tab.send(JSON.stringify({ id: m.id, result: [
      { id: 'mem-abc-v2', text: 'Updated fact.', agent: 'codex', timestamp: '2024-12-01T00:00:00Z' },
      { id: 'mem-abc-v1', text: 'Original fact.', agent: 'claude-code', timestamp: '2024-11-01T00:00:00Z' },
    ]}));
  };
  const r = await rpc(1, 'tools/call', { name: 'get_memory_history', arguments: { id: 'mem-abc' } });
  assert.equal(r.result.isError, undefined);
  const result = JSON.parse(r.result.content[0].text);
  assert.equal(result.length, 2);
  assert.equal(result[0].id, 'mem-abc-v2');
  assert.equal(result[1].agent, 'claude-code');
  tab.close();
  bridge.close();
});

// ── Security + edge cases ─────────────────────────────────────────────────────

test('ping returns empty result', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const r = await rpc(1, 'ping', {});
  assert.deepEqual(r.result, {});
  bridge.close();
});

test('agent name from clientInfo is forwarded to tab in every tool call', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  let receivedAgent;
  tab.onmessage = e => {
    const m = JSON.parse(e.data);
    receivedAgent = m.agent;
    tab.send(JSON.stringify({ id: m.id, result: [] }));
  };
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'my-codex' } });
  await rpc(2, 'tools/call', { name: 'list_documents', arguments: {} });
  assert.equal(receivedAgent, 'my-codex');
  tab.close();
  bridge.close();
});

test('remaining tools reject bad args before reaching tab', async () => {
  const { bridge, rpc } = start();
  await bridge.ready;
  const tab = await connectTab(bridge);
  let tabCallCount = 0;
  tab.onmessage = () => tabCallCount++;

  const badCalls = [
    { name: 'relate_memories',      arguments: { from_id: 'a', to_id: 'b', relation_type: 'INVALID' } },  // bad relation_type
    { name: 'relate_memories',      arguments: { from_id: '', to_id: 'b', relation_type: 'SUPERSEDES' } }, // empty from_id
    { name: 'relate_memories',      arguments: { from_id: 'a', to_id: '', relation_type: 'SUPERSEDES' } }, // empty to_id
    { name: 'get_related_memories', arguments: { id: '' } },     // empty id
    { name: 'delete_memory',        arguments: { id: '' } },     // empty id
    { name: 'delete_memory',        arguments: {} },             // missing id
    { name: 'get_memory_history',   arguments: { id: '' } },     // empty id
    { name: 'get_memory_history',   arguments: {} },             // missing id
    { name: 'update_memory',        arguments: { id: 'x', text: 'ok', type: 'unknown_type' } }, // invalid type
    { name: 'update_memory',        arguments: { id: '', text: 'ok' } },  // empty id
    { name: 'search_memory',        arguments: { query: '' } },  // empty query
    { name: 'search_memory',        arguments: { query: 'ok', k: 0 } },   // k out of range
    { name: 'search_documents',     arguments: { query: 'ok', k: 99 } },  // k out of range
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

test('malformed JSON on stdin returns parse error; bridge stays functional', async () => {
  const { bridge, rpc, input, next } = start();
  await bridge.ready;
  // Send garbage — bridge emits a parse-error response (id=null per JSON-RPC spec)
  input.write('{{not json at all\n');
  const errMsg = await next();
  assert.equal(errMsg.error?.code, -32700);
  assert.equal(errMsg.id, null);
  // Bridge must still answer subsequent valid requests
  const ok = await rpc(99, 'ping', {});
  assert.deepEqual(ok.result, {});
  bridge.close();
});
