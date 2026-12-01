import { describe, expect, it } from 'vitest';
import { formatTurnId, parseForkAtTurnId, remapCheckpointForFork } from '../src/fork.js';
import { buildHistoryReplayUpdates } from '../src/history.js';
import { JSON_RPC_ERROR_CODES, RpcError, type OiCheckpointDocument } from '../src/types.js';

const sampleDoc: OiCheckpointDocument = {
  format: 'oi-checkpoint',
  version: 3,
  session: {
    id: 's_src',
    cwd: '/repo',
    head: 'e_4',
    title: 'Original',
    created_ns: 100,
    parent_session: '',
    spawn_event: '',
    agent: '',
  },
  events: [
    { id: 'e_1', parent_id: '', ts_ns: 1, kind: 'user', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { text: 'turn 1' } },
    { id: 'e_2', parent_id: 'e_1', ts_ns: 2, kind: 'compaction', plugin_id: '', tokens_in: 10, tokens_out: 5, tainted: false, payload: { summary: 's', keep_from: 'e_1' } },
    { id: 'e_3', parent_id: 'e_2', ts_ns: 3, kind: 'agent_report', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { agent_id: 's_child' } },
    { id: 'e_4', parent_id: 'e_3', ts_ns: 4, kind: 'assistant', plugin_id: '', tokens_in: 10, tokens_out: 5, tainted: false, payload: { content: [{ type: 'tool_use', id: 'tc_1', name: 'read', input: {} }] } },
  ],
  children: [
    {
      session: { id: 's_child', cwd: '/repo', head: 'ce_1', title: '', created_ns: 2, parent_session: 's_src', spawn_event: 'e_1', agent: 'explore' },
      events: [{ id: 'ce_1', parent_id: '', ts_ns: 2, kind: 'agent_spawn', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { child: 's_grandchild' } }],
    },
    {
      session: { id: 's_grandchild', cwd: '/repo', head: 'ge_1', title: '', created_ns: 3, parent_session: 's_child', spawn_event: 'ce_1', agent: 'explore' },
      events: [{ id: 'ge_1', parent_id: '', ts_ns: 3, kind: 'user', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { text: 'grandchild' } }],
    },
  ],
  blobs: { abcdef: 'aGVsbG8=' },
};

describe('fork & history', () => {
  it('uses monotonic lexicographically ordered IDs and remaps compaction.keep_from, agent_report.agent_id, and grandchildren', () => {
    const { document, forkedSessionId } = remapCheckpointForFork(sampleDoc, { cwd: '/repo-fork' });
    expect(forkedSessionId).not.toBe('s_src');
    expect(document.events).toHaveLength(4);
    for (let i = 1; i < document.events.length; i += 1) {
      expect(document.events[i - 1]!.id < document.events[i]!.id).toBe(true);
    }
    // Verify compaction.keep_from remapped to new e_1
    expect(document.events[1]!.payload['keep_from']).toBe(document.events[0]!.id);
    // Verify agent_report.agent_id remapped to new child session ID
    expect(document.events[2]!.payload['agent_id']).toBe(document.children![0]!.session.id);
    // Verify grandchild preserved and linked
    expect(document.children).toHaveLength(2);
    expect(document.children![1]!.session.parent_session).toBe(document.children![0]!.session.id);
    expect(document.children![1]!.session.spawn_event).toBe(document.children![0]!.events[0]!.id);
  });

  it('prunes branch accurately for forkAtTurn including nested grandchildren and rejects unknown targets', () => {
    const turnId = parseForkAtTurnId({
      _meta: { lody: { forkAtTurn: { version: 1, turnId: formatTurnId('e_2') } } },
    });
    expect(turnId).toBe('e_2');

    const { document } = remapCheckpointForFork(sampleDoc, { targetEventId: turnId });
    expect(document.events).toHaveLength(2);
    expect(document.children).toHaveLength(2);

    expect(() =>
      remapCheckpointForFork(sampleDoc, { targetEventId: 'e_missing' })
    ).toThrow(RpcError);
    try {
      parseForkAtTurnId({ _meta: { lody: { forkAtTurn: { version: 1, turnId: 'bad-prefix' } } } });
      expect.unreachable('expected invalid turnId prefix to throw');
    } catch (err) {
      expect((err as RpcError).code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS);
    }
  });

  it('emits _meta.lody.turnId even for tool-only assistant turns during history replay', () => {
    const updates = buildHistoryReplayUpdates(sampleDoc);
    const turnUpdates = updates.filter(
      (u) => u['sessionUpdate'] === 'session_info_update' && (u['_meta'] as any)?.lody?.turnId
    );
    expect(turnUpdates).toHaveLength(1);
    expect((turnUpdates[0]!['_meta'] as any).lody.turnId).toBe('oi-event:e_4');
  });

  it('emits one turnId per multi-step turn (on the last assistant event before next user/end)', () => {
    const multiStepDoc: OiCheckpointDocument = {
      format: 'oi-checkpoint',
      version: 3,
      session: { id: 's_ms', cwd: '/repo', head: 'e_5', title: '', created_ns: 1, parent_session: '', spawn_event: '', agent: '' },
      events: [
        { id: 'e_1', parent_id: '', ts_ns: 1, kind: 'user', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { text: 'run tool' } },
        { id: 'e_2', parent_id: 'e_1', ts_ns: 2, kind: 'assistant', plugin_id: '', tokens_in: 10, tokens_out: 5, tainted: false, payload: { content: [{ type: 'tool_use', id: 'tc_1', name: 'read', input: {} }] } },
        { id: 'e_3', parent_id: 'e_2', ts_ns: 3, kind: 'tool_result', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { tool_use_id: 'tc_1', content: 'ok', is_error: false } },
        { id: 'e_4', parent_id: 'e_3', ts_ns: 4, kind: 'assistant', plugin_id: '', tokens_in: 10, tokens_out: 5, tainted: false, payload: { content: [{ type: 'text', text: 'done' }] } },
        { id: 'e_5', parent_id: 'e_4', ts_ns: 5, kind: 'user', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { text: 'next' } },
      ],
    };
    const updates = buildHistoryReplayUpdates(multiStepDoc);
    const turnIds = updates
      .filter((u) => u['sessionUpdate'] === 'session_info_update' && (u['_meta'] as any)?.lody?.turnId)
      .map((u) => (u['_meta'] as any).lody.turnId);
    expect(turnIds).toEqual(['oi-event:e_4']);
  });

  it('deletes dangling agent_id/child references when target subagent was pruned', () => {
    const docWithPrunedRef: OiCheckpointDocument = {
      ...sampleDoc,
      events: [
        ...sampleDoc.events.slice(0, 3),
        { id: 'e_4', parent_id: 'e_3', ts_ns: 4, kind: 'agent_spawn', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { child: 's_pruned_missing', note: 'spawn' } },
        { id: 'e_5', parent_id: 'e_4', ts_ns: 5, kind: 'agent_report', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { agent_id: 's_pruned_missing', note: 'report' } },
      ],
    };
    const { document } = remapCheckpointForFork(docWithPrunedRef, {});
    expect(document.events[3]!.payload['child']).toBeUndefined();
    expect(document.events[3]!.payload['note']).toBe('spawn');
    expect(document.events[4]!.payload['agent_id']).toBeUndefined();
    expect(document.events[4]!.payload['note']).toBe('report');
  });

  it('replays array-shaped tool_result content blocks cleanly', () => {
    const arrayToolDoc: OiCheckpointDocument = {
      format: 'oi-checkpoint',
      version: 3,
      session: { id: 's_arr', cwd: '/repo', head: 'e_2', title: '', created_ns: 1, parent_session: '', spawn_event: '', agent: '' },
      events: [
        { id: 'e_1', parent_id: '', ts_ns: 1, kind: 'assistant', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { content: [{ type: 'tool_use', id: 'tc_arr', name: 'read', input: {} }] } },
        { id: 'e_2', parent_id: 'e_1', ts_ns: 2, kind: 'tool_result', plugin_id: '', tokens_in: 0, tokens_out: 0, tainted: false, payload: { tool_use_id: 'tc_arr', content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }], is_error: false } },
      ],
    };
    const updates = buildHistoryReplayUpdates(arrayToolDoc);
    const resultUpdate = updates.find((u) => u['sessionUpdate'] === 'tool_call_update') as any;
    expect(resultUpdate?.content?.[0]?.content?.text).toBe('line1\nline2');
  });
});
