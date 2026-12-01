import { describe, expect, it } from 'vitest';
import { isLodySubagentEvent } from 'acp-extension-core';
import { SubagentBridge } from '../src/subagents.js';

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

    // Nested child emits tool_call_update carrying { type: "session", sessionId: "s_grandchild" }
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

    // Malformed output triggers outputIncomplete: true via emitter.output()
    await bridge.handleChildUpdate('s_child', {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'unsupported_block' },
    });
    expect(events.some((e) => e.type === 'snapshot' && e.snapshot.outputIncomplete === true)).toBe(true);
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
});
