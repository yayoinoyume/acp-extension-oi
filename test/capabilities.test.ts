import { describe, expect, it } from 'vitest';
import {
  buildInitializeResponse,
  buildLodyExtensionCapabilities,
  buildTerminalAuthMethods,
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

  it('parses bilateral client capabilities accurately and ignores tool-execution terminal flag', () => {
    expect(parseClientCapabilities({})).toEqual({
      subagentEvents: false,
      terminalAuth: false,
      legacyTerminalAuth: false,
    });
    // Tool-execution clientCapabilities.terminal MUST NOT enable terminal auth
    expect(
      parseClientCapabilities({
        clientCapabilities: {
          terminal: true,
          auth: { terminal: false },
        },
      })
    ).toEqual({
      subagentEvents: false,
      terminalAuth: false,
      legacyTerminalAuth: false,
    });
    expect(
      parseClientCapabilities({
        clientCapabilities: {
          auth: { terminal: true },
          _meta: {
            lody: { subagentEvents: { version: 1 } },
            'terminal-auth': true,
          },
        },
      })
    ).toEqual({
      subagentEvents: true,
      terminalAuth: true,
      legacyTerminalAuth: true,
    });
  });

  it('gates terminal authMethods on auth.terminal and omits legacy _meta for pure ACP v1 clients', () => {
    const v1 = buildInitializeResponse(
      { agentInfo: { version: '0.1.16' } },
      { terminalAuth: true, legacyTerminalAuth: false }
    );
    const v1Methods = v1['authMethods'] as Array<Record<string, unknown>>;
    expect(v1Methods).toHaveLength(1);
    expect(v1Methods[0]).toMatchObject({
      id: 'oi-setup',
      type: 'terminal',
      args: ['--setup'],
    });
    expect(v1Methods[0]!['_meta']).toBeUndefined();

    const legacy = buildTerminalAuthMethods({ legacyTerminalAuth: true });
    const legacyMeta = (legacy[0]!['_meta'] as Record<string, Record<string, unknown>>)['terminal-auth']!;
    expect(legacyMeta['label']).toBe('Set up oi');
    expect(typeof legacyMeta['command']).toBe('string');
    expect(Array.isArray(legacyMeta['args'])).toBe(true);
    expect((legacyMeta['args'] as string[]).at(-1)).toBe('--setup');
  });
});
