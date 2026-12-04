import {
  supportsLodySubagentEvents,
  type LodyExtensionCapabilities,
} from 'acp-extension-core';
import { isRecord } from './types.js';

export const ADAPTER_NAME = 'acp-extension-oi';
export const ADAPTER_VERSION = '0.3.0';

/**
 * Client capabilities sent upstream to `oi rpc` (ACP v1).
 * Advertising `subagents` and `session.notices` enables oi's full child-session
 * streaming and notice updates so the adapter can translate them into Lody Core contracts.
 */
export const UPSTREAM_CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  subagents: {},
  session: {
    notices: {},
  },
} as const;

export interface NegotiatedClientCapabilities {
  subagentEvents: boolean;
  terminal: boolean;
}

export function parseClientCapabilities(params: unknown): NegotiatedClientCapabilities {
  const clientCapabilities = isRecord(params) ? params['clientCapabilities'] : undefined;
  return {
    subagentEvents: supportsLodySubagentEvents(clientCapabilities),
    terminal: isRecord(clientCapabilities) && clientCapabilities['terminal'] === true,
  };
}

/**
 * ACP terminal auth entry point for `oi`'s interactive TUI. Registry validation
 * requires at least one agent/terminal auth method; the registry client sends
 * `clientCapabilities.terminal = true`. Lody's own Machine RPC auth flow does
 * not support terminal auth, so users still run `--setup` manually.
 */
export function buildTerminalAuthMethods(): Array<Record<string, unknown>> {
  const argv0 = process.argv[0] ?? 'node';
  const argv1 = process.argv[1];
  const launch =
    argv1 && argv0.includes('node') && argv1.endsWith('.js')
      ? { command: argv0, args: [argv1, '--setup'] }
      : { command: 'acp-extension-oi', args: ['--setup'] };
  return [
    {
      id: 'oi-setup',
      name: 'Set up oi',
      description: 'Open the oi terminal UI to add a model provider or sign in',
      type: 'terminal',
      args: ['--setup'],
      env: {},
      _meta: { 'terminal-auth': { ...launch, label: 'Set up oi' } },
    },
  ];
}

/**
 * Lody Core v0.4.0 capabilities actually implemented and verified by acp-extension-oi.
 * Explicitly excludes unsupported capabilities: plan_mode, steering, goal,
 * elicitation, promptSuggestions, mcpApps, sessionArchive, sessionActivity,
 * tasks.scheduled, systemPrompt, additionalDirectories.
 */
export function buildLodyExtensionCapabilities(): LodyExtensionCapabilities {
  return {
    subagentEvents: { version: 1 },
    subagents: {
      version: 1,
      lifecycle: true,
      list: true,
      cancel: true,
    },
    sessionTitle: { version: 1 },
    usage: { version: 1 },
    forkAtTurn: { version: 1 },
    sessionHistory: { version: 1 },
  };
}

/**
 * Builds the strictly controlled ACP v1 InitializeResponse.
 * Never spreads unfiltered upstream capabilities so unverified or excluded
 * upstream capabilities cannot leak past adapter guards.
 */
export function buildInitializeResponse(
  upstreamResult: unknown,
  options: { terminalAuth?: boolean } = {}
): Record<string, unknown> {
  const upstream = isRecord(upstreamResult) ? upstreamResult : {};
  const upstreamInfo = isRecord(upstream['agentInfo']) ? upstream['agentInfo'] : {};
  const upstreamVersion =
    typeof upstreamInfo['version'] === 'string' ? upstreamInfo['version'] : 'unknown';

  return {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: {
        image: true,
        audio: false,
        embeddedContext: true,
      },
      mcpCapabilities: {
        http: true,
        sse: false,
      },
      sessionCapabilities: {
        list: {},
        resume: {},
        close: {},
        fork: {},
      },
      _meta: {
        lody: buildLodyExtensionCapabilities(),
      },
    },
    authMethods: options.terminalAuth === true ? buildTerminalAuthMethods() : [],
    agentInfo: {
      name: ADAPTER_NAME,
      title: 'oi (Lody ACP)',
      version: `${ADAPTER_VERSION} (oi ${upstreamVersion})`,
    },
  };
}
