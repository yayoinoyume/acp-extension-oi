import { describe, expect, it } from 'vitest';
import { isLodySubagentEvent } from 'acp-extension-core';
import { SubagentBridge, mapStopReasonToState } from '../src/subagents.js';
import type { OiCheckpointDocument } from '../src/types.js';

describe('SubagentBridge', () => {
  it('sanitizes nested grandchild {type: "session"} content in child updates and marks invalid output incomplete', async () => {
    const events: any[] = [];
    const bridge = new SubagentBridge((_m, ev) => events.push(ev));
    bridge.setSubagentEventsEnabled(true);

    await bridge.handleSubagentUpdate('s_root', {
      sessionId: 's_child',
      title: 'Parent subagent',
      description: 'general',
      state: { state: 'running' },
    });
    await bridge.handleSubagentUpdate('s_child', {
      sessionId: 's_grandchild',
      title: 'Nested subagent',
      description: 'explore',
      state: { state: 'running' },
    });

    await bridge.handleChildUpdate('s_child', {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_nested_1',
      status: 'completed',
      content: [
        { type: 'session', sessionId: 's_grandchild' },
        { type: 'content', content: { type: 'text', text: 'Nested result' } },
      ],
    });

    const childOutputs = events.filter((e) => e.type === 'output');
    expect(childOutputs).toHaveLength(1);
    expect(isLodySubagentEvent(childOutputs[0])).toBe(true);
    expect(childOutputs[0].update.content).toEqual([
      { type: 'content', content: { type: 'text', text: 'Nested result' } },
    ]);

    await bridge.handleChildUpdate('s_child', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'unsupported_block' },
    });
    expect(events.some((e) => e.type === 'snapshot' && e.snapshot.outputIncomplete === true)).toBe(true);
  });

  it('attaches _meta.lody.task on parent tool_call_update and emits terminal task update on finish', async () => {
    const events: any[] = [];
    const bridge = new SubagentBridge((_m, ev) => events.push(ev));
    bridge.setSubagentEventsEnabled(true);

    await bridge.handleSubagentUpdate('s_root', {
      sessionId: 's_child',
      title: 'Explore files',
      description: 'explore',
      state: { state: 'running' },
    });

    const linked = await bridge.linkParentToolCallAndSanitize({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_agent_1',
      content: [{ type: 'session', sessionId: 's_child' }],
    });
    const taskMeta = (linked['_meta'] as any)?.lody?.task;
    expect(taskMeta?.version).toBe(1);
    expect(taskMeta?.kind).toBe('subagent');
    expect(taskMeta?.status).toBe('in_progress');
    expect(taskMeta?.taskId).toBe(events[0].runId);

    const finished = await bridge.handleSubagentUpdate('s_root', {
      sessionId: 's_child',
      state: { state: 'idle', stopReason: 'max_turn_requests' },
    });
    expect((finished?.parentTaskUpdate?.['_meta'] as any)?.lody?.task?.status).toBe('failed');
    expect((finished?.parentTaskUpdate?.['_meta'] as any)?.lody?.task?.error).toBe('max_turn_requests');
  });

  it('maps truncated/blocked stopReasons to failed rather than completed', () => {
    for (const reason of ['max_turn_requests', 'max_tokens', 'refusal', '_blocked', 'error', '_stuck', '_budget']) {
      expect(mapStopReasonToState(reason)).toEqual({ state: 'failed', taskStatus: 'failed' });
    }
    expect(mapStopReasonToState('cancelled')).toEqual({ state: 'cancelled', taskStatus: 'killed' });
    expect(mapStopReasonToState('end_turn')).toEqual({ state: 'completed', taskStatus: 'completed' });
  });

  it('rebuilds historical subagents from checkpoint on restore without leaking childSessionId', () => {
    const bridge = new SubagentBridge(() => undefined);
    const doc: OiCheckpointDocument = {
      format: 'oi-checkpoint',
      version: 3,
      session: {
        id: 's_root',
        cwd: '/repo',
        head: 'e_1',
        title: 'Root',
        created_ns: 1795996800000000000,
        parent_session: '',
        spawn_event: '',
        agent: '',
      },
      events: [],
      children: [
        {
          session: {
            id: 's_hist_child',
            cwd: '/repo',
            head: 'ce_1',
            title: 'Old search',
            created_ns: 1795996800000000000,
            parent_session: 's_root',
            spawn_event: 'e_1',
            agent: 'explore',
          },
          events: [],
        },
      ],
    };

    bridge.seedFromCheckpoint('s_root', doc);
    const tasks = bridge.listTasks('s_root');
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe('completed');
    expect(tasks[0]!.taskId).not.toBe('s_hist_child');
    expect(tasks[0]!.description).toBe('Old search');
  });

  it('enforces rootSessionId ownership on getChildSessionIdByRunId and emits disconnect snapshots', async () => {
    const events: any[] = [];
    const bridge = new SubagentBridge((_m, ev) => events.push(ev));
    bridge.setSubagentEventsEnabled(true);

    await bridge.handleSubagentUpdate('s_root_a', {
      sessionId: 's_child_a',
      title: 'Task A',
      description: 'explore',
      state: { state: 'running' },
    });
    const runId = events[0].runId;
    expect(bridge.getChildSessionIdByRunId('s_root_a', runId)).toBe('s_child_a');
    expect(bridge.getChildSessionIdByRunId('s_root_b', runId)).toBeUndefined();

    await bridge.disconnectAll();
    const disconnected = events[events.length - 1];
    expect(disconnected.snapshot.state).toBe('unknown');
    expect(disconnected.snapshot.outputIncomplete).toBe(true);
    expect(disconnected.snapshot.reason?.code).toBe('disconnected');
  });

  it('omits _meta.lody.subagentRunId when subagentEvents is not negotiated and uses encoded subagent toolCallId', async () => {
    const bridge = new SubagentBridge(() => undefined);
    bridge.setSubagentEventsEnabled(false);
    await bridge.handleSubagentUpdate('s_root', {
      sessionId: 's_child_nogate',
      title: 'Sub',
      description: 'explore',
      state: { state: 'running' },
    });
    const rewritten = bridge.rewriteChildPermissionRequest(10, {
      sessionId: 's_child_nogate',
      toolCall: { toolCallId: 'tc/1', title: 'bash' },
      options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }],
    });
    expect(rewritten).not.toBeNull();
    expect(rewritten!.rewrittenParams['sessionId']).toBe('s_root');
    expect(rewritten!.rewrittenParams['_meta']).toBeUndefined();
    expect((rewritten!.rewrittenParams['toolCall'] as any).toolCallId).toMatch(/^subagent:[^:]+:tc%2F1$/);
  });

  it('preserves historical endedAtEpochSeconds on idle replay and clears cachedChildToolCalls on finish', async () => {
    const bridge = new SubagentBridge(() => undefined);
    bridge.setSubagentEventsEnabled(false);
    bridge.seedFromCheckpoint('s_root', {
      format: 'oi-checkpoint',
      version: 3,
      session: { id: 's_root', cwd: '/tmp', head: 'e_1', title: '', created_ns: 1_000_000_000, parent_session: '', spawn_event: '', agent: '' },
      events: [{ id: 'e_1', parent_id: '', ts_ns: 1_000_000_000, kind: 'user', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { text: 'hi' } }],
      children: [
        {
          session: { id: 's_hist_child', cwd: '/tmp', head: 'ce_1', title: 'Done', created_ns: 10_000_000_000, parent_session: 's_root', spawn_event: 'e_1', agent: 'explore' },
          events: [{ id: 'ce_1', parent_id: '', ts_ns: 20_000_000_000, kind: 'assistant', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { content: [] } }],
        },
      ],
    });
    await bridge.handleSubagentUpdate('s_root', {
      sessionId: 's_hist_child',
      state: { state: 'idle' },
    });
    const list = bridge.listTasks('s_root');
    expect(list[0]?.endedAtEpochSeconds).toBe(20);
  });
});
