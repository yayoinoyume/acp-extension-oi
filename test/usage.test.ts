import { describe, expect, it } from 'vitest';
import { UsageTracker, extractUsageFromEvent, resolveEventModelId, resolveOiDbPath, tryReadUsageEventsFromSqlite } from '../src/usage.js';
import type { OiCheckpointDocument } from '../src/types.js';

describe('usage', () => {
  it('converts oi inclusive input_tokens into Lody disjoint buckets and resolves payload.src model key', () => {
    const op = extractUsageFromEvent(
      {
        id: 'e_1',
        parent_id: '',
        ts_ns: 1,
        kind: 'assistant',
        plugin_id: '',
        tokens_in: 160,
        tokens_out: 40,
        tainted: false,
        payload: {
          model: 'gpt-6.2-sol',
          src: 'responses|openai/gpt-6.2-sol',
          usage: {
            input_tokens: 160,
            output_tokens: 40,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 10,
          },
        },
      },
      'fallback/model'
    );
    expect(op).toEqual({
      eventId: 'e_1',
      model: 'openai/gpt-6.2-sol',
      usage: {
        inputTokens: 120,
        outputTokens: 40,
        cacheReadInputTokens: 30,
        cacheCreationInputTokens: 10,
      },
    });
    expect(op?.usage.costUSD).toBeUndefined();
  });

  it('keeps modelUsage key unified across bare assistant model and compaction fallback', () => {
    expect(resolveEventModelId({ model: 'claude-opus-5-5' }, 'anthropic/claude-opus-5-5')).toBe(
      'anthropic/claude-opus-5-5'
    );
    expect(resolveEventModelId({}, 'anthropic/claude-opus-5-5')).toBe('anthropic/claude-opus-5-5');
  });

  it('seeds baseline on restore so replayed events emit no duplicate delta', () => {
    const emitted: unknown[] = [];
    const tracker = new UsageTracker((_m, u) => emitted.push(u));

    const historicalDoc: OiCheckpointDocument = {
      format: 'oi-checkpoint',
      version: 3,
      session: {
        id: 's_1',
        cwd: '/tmp',
        head: 'e_1',
        title: '',
        created_ns: 1,
        parent_session: '',
        spawn_event: '',
        agent: '',
      },
      events: [
        {
          id: 'e_1',
          parent_id: '',
          ts_ns: 1,
          kind: 'assistant',
          plugin_id: '',
          tokens_in: 50,
          tokens_out: 20,
          tainted: false,
          payload: {
            model: 'claude-opus-5-5',
            src: 'anthropic-messages|anthropic/claude-opus-5-5',
            usage: { input_tokens: 50, output_tokens: 20, cost_usd: 0.01 },
          },
        },
      ],
    };

    tracker.seedBaselineFromCheckpoint('s_1', historicalDoc);
    tracker.syncFromCheckpoint('s_1', historicalDoc, 'anthropic/claude-opus-5-5');
    expect(emitted).toHaveLength(0);

    const updatedDoc: OiCheckpointDocument = {
      ...historicalDoc,
      events: [
        ...historicalDoc.events,
        {
          id: 'e_2',
          parent_id: 'e_1',
          ts_ns: 2,
          kind: 'assistant',
          plugin_id: '',
          tokens_in: 100,
          tokens_out: 30,
          tainted: false,
          payload: {
            model: 'claude-opus-5-5',
            src: 'anthropic-messages|anthropic/claude-opus-5-5',
            usage: { input_tokens: 100, output_tokens: 30, cache_read_input_tokens: 20, cost_usd: 0.02 },
          },
        },
      ],
    };

    tracker.syncFromCheckpoint('s_1', updatedDoc, 'anthropic/claude-opus-5-5');
    expect(emitted).toHaveLength(1);
    const first = emitted[0] as {
      usage: { inputTokens: number; cacheReadInputTokens: number; costUSD?: number };
      _meta?: { lody?: { usageScopeId?: string } };
    };
    expect(first.usage.inputTokens).toBe(80);
    expect(first.usage.cacheReadInputTokens).toBe(20);
    expect(first.usage.costUSD).toBe(0.02);
    expect(typeof first._meta?.lody?.usageScopeId).toBe('string');
  });

  it('resolves oi.db path with exact oi config precedence and falls back cleanly when unreadable', async () => {
    expect(resolveOiDbPath(['--db', '/cli/oi.db'], { OI_DB: '/env/oi.db' })).toBe('/cli/oi.db');
    expect(resolveOiDbPath(['--db=/cli2/oi.db'], { OI_DB: '/env/oi.db' })).toBe('/cli2/oi.db');
    expect(resolveOiDbPath([], { OI_DB: '/env/oi.db', XDG_DATA_HOME: '/xdg' })).toBe('/env/oi.db');
    expect(resolveOiDbPath([], { XDG_DATA_HOME: '/xdg' })).toBe('/xdg/oi/oi.db');
    expect(await tryReadUsageEventsFromSqlite('/nonexistent/path/oi.db', 's_1')).toBeNull();
  });

  it('sanitizes non-finite token counters and respects HOME override', () => {
    const op = extractUsageFromEvent(
      {
        id: 'e_nan',
        parent_id: '',
        ts_ns: 1,
        kind: 'assistant',
        plugin_id: '',
        tokens_in: Number.NaN,
        tokens_out: Number.POSITIVE_INFINITY,
        tainted: false,
        payload: {
          usage: {
            input_tokens: Number.NaN,
            output_tokens: Number.POSITIVE_INFINITY,
            cache_read_input_tokens: -5,
            cost_usd: Number.NaN,
          },
        },
      },
      'openai/gpt-x'
    );
    expect(op).toBeNull();
    expect(resolveOiDbPath([], { HOME: '/custom-home' })).toBe('/custom-home/.local/share/oi/oi.db');
  });
});
