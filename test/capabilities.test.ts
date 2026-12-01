import { describe, expect, it } from 'vitest';
import {
  buildInitializeResponse,
  buildLodyExtensionCapabilities,
  parseClientCapabilities,
} from '../src/capabilities.js';

describe('capabilities', () => {
  it('advertises only verified Lody Core capabilities and excludes unsupported ones', () => {
    const lody = buildLodyExtensionCapabilities();
    expect(lody.subagentEvents).toEqual({ version: 1 });
    expect(lody.subagents).toEqual({ version: 1, lifecycle: true, list: true, cancel: true });
    expect(lody.sessionTitle).toEqual({ version: 1 });
    expect(lody.usage).toEqual({ version: 1 });
    expect(lody.forkAtTurn).toEqual({ version: 1 });
    expect(lody.sessionHistory).toEqual({ version: 1 });
    expect(lody.sessionActivity).toEqual({ version: 1 });

    // Strict exclusions
    expect(lody.steering).toBeUndefined();
    expect(lody.goal).toBeUndefined();
    expect(lody.promptSuggestions).toBeUndefined();
    expect(lody.mcpApps).toBeUndefined();
    expect(lody.sessionArchive).toBeUndefined();
    expect(lody.tasks).toBeUndefined();
    expect(lody.rateLimits).toBeUndefined();
    expect(lody.compaction).toBeUndefined();
  });

  it('builds a valid ACP v1 initialize response', () => {
    const res = buildInitializeResponse({ agentInfo: { version: '1.2.3' } });
    expect(res['protocolVersion']).toBe(1);
    expect(res['authMethods']).toEqual([]);
    const caps = res['agentCapabilities'] as Record<string, unknown>;
    expect(caps['loadSession']).toBe(true);
    expect(caps['mcpCapabilities']).toEqual({ http: true, sse: false });
    expect(caps['sessionCapabilities']).toEqual({ list: {}, resume: {}, close: {}, fork: {} });
  });

  it('parses bilateral client capabilities accurately', () => {
    expect(parseClientCapabilities({})).toEqual({ subagentEvents: false, notices: false });
    expect(
      parseClientCapabilities({
        clientCapabilities: {
          session: { notices: {} },
          _meta: { lody: { subagentEvents: { version: 1 } } },
        },
      })
    ).toEqual({ subagentEvents: true, notices: true });
  });
});
