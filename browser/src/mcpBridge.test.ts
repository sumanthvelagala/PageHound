/**
 * Tests for mcpBridge dispatch layer:
 *   update_memory — validates args, extracts id/text/tags/agent, calls handler
 *   store_memory  — passes agent through
 *   delete_memory — passes agent through
 */

import { describe, it, expect, vi } from 'vitest';
import { createMcpBridge } from './mcpBridge';
import type { BridgeHandlers } from './mcpBridge';

// ── minimal handler stubs ─────────────────────────────────────────────────────
function makeHandlers(overrides: Partial<BridgeHandlers> = {}): BridgeHandlers {
  return {
    search:        vi.fn().mockResolvedValue([]),
    list:          vi.fn().mockReturnValue({}),
    readPage:      vi.fn().mockReturnValue({}),
    storeMemory:   vi.fn().mockResolvedValue({}),
    searchMemory:  vi.fn().mockResolvedValue([]),
    listMemories:  vi.fn().mockReturnValue([]),
    deleteMemory:        vi.fn().mockResolvedValue({}),
    updateMemory:        vi.fn().mockResolvedValue({}),
    getMemoryHistory:    vi.fn().mockResolvedValue([]),
    listProjects:        vi.fn().mockResolvedValue([]),
    setProject:          vi.fn().mockResolvedValue({}),
    relateMemories:      vi.fn().mockResolvedValue({}),
    getRelatedMemories:  vi.fn().mockResolvedValue([]),
    getMemorySummary:    vi.fn().mockResolvedValue({}),
    getProjectContext:   vi.fn().mockResolvedValue({}),
    updateCurrentWork:   vi.fn().mockResolvedValue({}),
    addPlanItem:         vi.fn().mockResolvedValue({}),
    completePlanItem:    vi.fn().mockResolvedValue({}),
    ...overrides,
  };
}

// ── helper: send a message directly to the WebSocket onmessage handler ───────
// Captures the socket *instance* the bridge constructs so we can trigger its callbacks.
function makeBridgeAndSocket(handlers: BridgeHandlers) {
  const sentMessages: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let socketInstance: any = null;

  vi.stubGlobal('WebSocket', vi.fn(function (this: Record<string, unknown>) {
    socketInstance = this;
    this['send']  = vi.fn((data: string) => { sentMessages.push(data); });
    this['close'] = vi.fn();
  }));

  const bridge = createMcpBridge(handlers, vi.fn());
  bridge.enable();

  async function inject(msg: object) {
    // Let the constructor + enable() run, then fire onopen so the bridge marks itself connected
    await new Promise(r => setTimeout(r, 0));
    socketInstance?.onopen?.();
    await new Promise(r => setTimeout(r, 0));
    socketInstance?.onmessage?.({ data: JSON.stringify(msg) });
    // Let async dispatch (embedding, storage) settle
    await new Promise(r => setTimeout(r, 20));
  }

  return { bridge, inject, sentMessages };
}

// ── search_documents ──────────────────────────────────────────────────────────
describe('dispatch: search_documents', () => {
  it('calls search handler with query and k', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'search_documents', args: { query: 'attention mechanism', k: 5 } });

    expect(handlers.search).toHaveBeenCalledWith('attention mechanism', 5);
  });

  it('defaults k to 8 when not provided', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'search_documents', args: { query: 'transformers' } });

    expect(handlers.search).toHaveBeenCalledWith('transformers', 8);
  });

  it('sends error when query is empty', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'search_documents', args: { query: '   ' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.search).not.toHaveBeenCalled();
  });

  it('clamps k to max 20', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'search_documents', args: { query: 'q', k: 999 } });

    expect(handlers.search).toHaveBeenCalledWith('q', 20);
  });
});

// ── list_documents ────────────────────────────────────────────────────────────
describe('dispatch: list_documents', () => {
  it('calls list handler', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'list_documents', args: {} });

    expect(handlers.list).toHaveBeenCalledOnce();
  });
});

// ── read_page ─────────────────────────────────────────────────────────────────
describe('dispatch: read_page', () => {
  it('calls readPage handler with file and page', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'read_page', args: { file: 'paper.pdf', page: 3 } });

    expect(handlers.readPage).toHaveBeenCalledWith('paper.pdf', 3);
  });

  it('calls readPage with empty string when file is missing', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'read_page', args: { page: 1 } });

    expect(handlers.readPage).toHaveBeenCalledWith('', 1);
  });
});

// ── search_memory ─────────────────────────────────────────────────────────────
describe('dispatch: search_memory', () => {
  it('calls searchMemory handler with query and k', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'search_memory', args: { query: 'database choice', k: 3 } });

    expect(handlers.searchMemory).toHaveBeenCalledWith('database choice', 3);
  });

  it('defaults k to 5 when not provided', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'search_memory', args: { query: 'architecture' } });

    expect(handlers.searchMemory).toHaveBeenCalledWith('architecture', 5);
  });

  it('sends error when query is empty', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'search_memory', args: { query: '' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.searchMemory).not.toHaveBeenCalled();
  });
});

// ── list_memories ─────────────────────────────────────────────────────────────
describe('dispatch: list_memories', () => {
  it('calls listMemories handler', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'list_memories', args: {} });

    expect(handlers.listMemories).toHaveBeenCalledOnce();
  });
});

// ── store_memory validation ───────────────────────────────────────────────────
describe('dispatch: store_memory validation', () => {
  it('sends error when text is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'store_memory', args: {} });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.storeMemory).not.toHaveBeenCalled();
  });

  it('sends error when text is whitespace only', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'store_memory', args: { text: '   ' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.storeMemory).not.toHaveBeenCalled();
  });
});

// ── update_memory ─────────────────────────────────────────────────────────────
describe('dispatch: update_memory', () => {
  it('calls updateMemory handler with id, text, tags, agent, and type', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_memory',
                   args: { id: 'mem-1', text: 'new text', tags: ['a'], type: 'lesson' },
                   agent: 'claude' });

    expect(handlers.updateMemory).toHaveBeenCalledWith('mem-1', 'new text', ['a'], 'claude', 'lesson');
  });

  it('passes undefined type when not provided', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_memory',
                   args: { id: 'mem-1', text: 'new text' },
                   agent: 'codex' });

    expect(handlers.updateMemory).toHaveBeenCalledWith('mem-1', 'new text', [], 'codex', undefined);
  });

  it('defaults agent to "agent" when not provided', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_memory',
                   args: { id: 'mem-1', text: 'text' } });

    expect(handlers.updateMemory).toHaveBeenCalledWith('mem-1', 'text', [], 'agent', undefined);
  });

  it('sends error response when id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_memory', args: { text: 'text' }, agent: 'claude' });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.updateMemory).not.toHaveBeenCalled();
  });

  it('sends error response when text is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_memory', args: { id: 'mem-1' }, agent: 'claude' });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.updateMemory).not.toHaveBeenCalled();
  });
});

// ── get_memory_history ────────────────────────────────────────────────────────
describe('dispatch: get_memory_history', () => {
  it('calls getMemoryHistory handler with the id', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_memory_history', args: { id: 'mem-5' } });

    expect(handlers.getMemoryHistory).toHaveBeenCalledWith('mem-5');
  });

  it('sends error response when id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_memory_history', args: {} });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.getMemoryHistory).not.toHaveBeenCalled();
  });

  it('does not require agent (history is read-only)', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_memory_history', args: { id: 'mem-5' } });

    expect(handlers.getMemoryHistory).toHaveBeenCalledTimes(1);
  });
});

// ── relate_memories ───────────────────────────────────────────────────────────
describe('dispatch: relate_memories', () => {
  it('calls relateMemories with from_id, to_id, type, agent', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'relate_memories',
                   args: { from_id: 'mem-new', to_id: 'mem-old', relation_type: 'SUPERSEDES' },
                   agent: 'claude' });

    expect(handlers.relateMemories).toHaveBeenCalledWith('mem-new', 'mem-old', 'SUPERSEDES', 'claude');
  });

  it('sends error when from_id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'relate_memories',
                   args: { to_id: 'mem-old', relation_type: 'SUPERSEDES' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.relateMemories).not.toHaveBeenCalled();
  });

  it('sends error when relation_type is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'relate_memories',
                   args: { from_id: 'mem-a', to_id: 'mem-b' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
  });

  it('defaults agent to "agent" when not provided', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'relate_memories',
                   args: { from_id: 'a', to_id: 'b', relation_type: 'RELATES_TO' } });

    expect(handlers.relateMemories).toHaveBeenCalledWith('a', 'b', 'RELATES_TO', 'agent');
  });
});

// ── get_related_memories ──────────────────────────────────────────────────────
describe('dispatch: get_related_memories', () => {
  it('calls getRelatedMemories with the id', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_related_memories', args: { id: 'mem-5' } });

    expect(handlers.getRelatedMemories).toHaveBeenCalledWith('mem-5');
  });

  it('sends error when id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_related_memories', args: {} });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.getRelatedMemories).not.toHaveBeenCalled();
  });
});

// ── list_projects ─────────────────────────────────────────────────────────────
describe('dispatch: list_projects', () => {
  it('calls listProjects handler', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'list_projects', args: {} });

    expect(handlers.listProjects).toHaveBeenCalledOnce();
  });
});

// ── set_project ───────────────────────────────────────────────────────────────
describe('dispatch: set_project', () => {
  it('calls setProject with id and name', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'set_project', args: { id: 'my-app', name: 'My App' } });

    expect(handlers.setProject).toHaveBeenCalledWith('my-app', 'My App');
  });

  it('passes undefined name when not provided', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'set_project', args: { id: 'my-app' } });

    expect(handlers.setProject).toHaveBeenCalledWith('my-app', undefined);
  });

  it('passes empty string id to clear active project', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'set_project', args: { id: '' } });

    expect(handlers.setProject).toHaveBeenCalledWith('', undefined);
  });
});

// ── get_memory_summary ────────────────────────────────────────────────────────
describe('dispatch: get_memory_summary', () => {
  it('calls getMemorySummary handler', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_memory_summary', args: {} });

    expect(handlers.getMemorySummary).toHaveBeenCalledOnce();
  });

  it('does not require agent (read-only)', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_memory_summary', args: {} });

    expect(handlers.getMemorySummary).toHaveBeenCalledTimes(1);
  });
});

// ── store_memory agent + type passthrough ─────────────────────────────────────
describe('dispatch: store_memory agent passthrough', () => {
  it('passes agent name to storeMemory handler', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'store_memory',
                   args: { text: 'remember this' },
                   agent: 'cursor' });

    expect(handlers.storeMemory).toHaveBeenCalledWith('remember this', [], 'cursor', undefined);
  });

  it('passes type to storeMemory handler', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'store_memory',
                   args: { text: 'use tabs', type: 'preference' },
                   agent: 'claude' });

    expect(handlers.storeMemory).toHaveBeenCalledWith('use tabs', [], 'claude', 'preference');
  });
});

// ── delete_memory agent passthrough ──────────────────────────────────────────
describe('dispatch: delete_memory agent passthrough', () => {
  it('passes agent name to deleteMemory handler', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'delete_memory',
                   args: { id: 'mem-99' },
                   agent: 'codex' });

    expect(handlers.deleteMemory).toHaveBeenCalledWith('mem-99', 'codex');
  });
});

// ── get_project_context ───────────────────────────────────────────────────────
describe('dispatch: get_project_context', () => {
  it('calls getProjectContext with project_id only (Tier 1)', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_project_context', args: { project_id: 'my-app' } });

    expect(handlers.getProjectContext).toHaveBeenCalledWith('my-app', undefined);
  });

  it('calls getProjectContext with project_id and type (Tier 2)', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_project_context',
                   args: { project_id: 'my-app', type: 'decision' } });

    expect(handlers.getProjectContext).toHaveBeenCalledWith('my-app', 'decision');
  });

  it('sends error when project_id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'get_project_context', args: {} });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.getProjectContext).not.toHaveBeenCalled();
  });
});

// ── update_current_work ───────────────────────────────────────────────────────
describe('dispatch: update_current_work', () => {
  it('calls updateCurrentWork with project_id, text, agent', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_current_work',
                   args: { project_id: 'my-app', text: 'building the UI' },
                   agent: 'claude' });

    expect(handlers.updateCurrentWork).toHaveBeenCalledWith('my-app', 'building the UI', 'claude');
  });

  it('defaults agent to "agent" when not provided', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_current_work',
                   args: { project_id: 'my-app', text: 'writing tests' } });

    expect(handlers.updateCurrentWork).toHaveBeenCalledWith('my-app', 'writing tests', 'agent');
  });

  it('sends error when project_id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_current_work', args: { text: 'work' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.updateCurrentWork).not.toHaveBeenCalled();
  });

  it('sends error when text is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'update_current_work', args: { project_id: 'my-app' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.updateCurrentWork).not.toHaveBeenCalled();
  });
});

// ── add_plan_item ─────────────────────────────────────────────────────────────
describe('dispatch: add_plan_item', () => {
  it('calls addPlanItem with project_id, text, agent', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'add_plan_item',
                   args: { project_id: 'my-app', text: 'wire new tools' },
                   agent: 'claude' });

    expect(handlers.addPlanItem).toHaveBeenCalledWith('my-app', 'wire new tools', 'claude');
  });

  it('sends error when project_id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'add_plan_item', args: { text: 'do something' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.addPlanItem).not.toHaveBeenCalled();
  });

  it('sends error when text is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'add_plan_item', args: { project_id: 'my-app' } });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.addPlanItem).not.toHaveBeenCalled();
  });
});

// ── complete_plan_item ────────────────────────────────────────────────────────
describe('dispatch: complete_plan_item', () => {
  it('calls completePlanItem with the id', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'complete_plan_item', args: { id: 'mem-plan-1' } });

    expect(handlers.completePlanItem).toHaveBeenCalledWith('mem-plan-1');
  });

  it('does not require agent (completion is not attributed)', async () => {
    const handlers = makeHandlers();
    const { inject } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'complete_plan_item', args: { id: 'mem-plan-2' } });

    expect(handlers.completePlanItem).toHaveBeenCalledTimes(1);
  });

  it('sends error when id is missing', async () => {
    const handlers = makeHandlers();
    const { inject, sentMessages } = makeBridgeAndSocket(handlers);

    await inject({ id: '1', tool: 'complete_plan_item', args: {} });

    const reply = JSON.parse(sentMessages.at(-1)!);
    expect(reply.error).toBeDefined();
    expect(handlers.completePlanItem).not.toHaveBeenCalled();
  });
});
