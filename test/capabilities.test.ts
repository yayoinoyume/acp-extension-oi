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

    // Strict exclusions
    expect(lody.sessionActivity).toBeUndefined();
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

  it('parses bilateral client capabilities via acp-extension-core', () => {
    expect(parseClientCapabilities({})).toEqual({ subagentEvents: false, terminal: false });
    expect(
      parseClientCapabilities({
        clientCapabilities: {
          _meta: { lody: { subagentEvents: { version: 1 } } },
        },
      })
    ).toEqual({ subagentEvents: true, terminal: false });
  });

  it('advertises terminal auth for oi setup when the client supports it', () => {
    const noTerminal = buildInitializeResponse({}, { terminalAuth: false });
    expect(noTerminal['authMethods']).toEqual([]);

    const res = buildInitializeResponse({}, { terminalAuth: true });
    const methods = res['authMethods'] as Array<Record<string, unknown>>;
    expect(methods).toHaveLength(1);
    expect(methods[0]).toMatchObject({
      id: 'oi-setup',
      name: 'Set up oi',
      type: 'terminal',
      args: ['--setup'],
    });
    expect(
      parseClientCapabilities({ clientCapabilities: { terminal: true } })
    ).toEqual({ subagentEvents: false, terminal: true });
  });
});
