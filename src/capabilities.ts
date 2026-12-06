import {
  supportsLodySubagentEvents,
  type LodyExtensionCapabilities,
} from 'acp-extension-core';
import { realpathSync } from 'node:fs';
import path from 'node:path';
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
  terminalAuth: boolean;
  legacyTerminalAuth: boolean;
}

export function parseClientCapabilities(params: unknown): NegotiatedClientCapabilities {
  const clientCapabilities = isRecord(params) ? params['clientCapabilities'] : undefined;
  const auth =
    isRecord(clientCapabilities) && isRecord(clientCapabilities['auth'])
      ? clientCapabilities['auth']
      : undefined;
  const meta =
    isRecord(clientCapabilities) && isRecord(clientCapabilities['_meta'])
      ? clientCapabilities['_meta']
      : undefined;

  return {
    subagentEvents: supportsLodySubagentEvents(clientCapabilities),
    terminalAuth: auth?.['terminal'] === true,
    legacyTerminalAuth: meta?.['terminal-auth'] === true,
  };
}

function resolveSelfSetupLaunch(): { command: string; args: string[] } {
  const execPath = process.execPath;
  const argv1 = process.argv[1];
  if (argv1 && path.basename(execPath).toLowerCase().includes('node')) {
    let script = argv1;
    try {
      script = realpathSync(argv1);
    } catch {
      // Keep argv1 as-is if it cannot be resolved
    }
    return { command: execPath, args: [script, '--setup'] };
  }
  return { command: ADAPTER_NAME, args: ['--setup'] };
}

/**
 * ACP terminal auth entry point for `oi`'s interactive TUI.
 * Advertised only when the client enables `clientCapabilities.auth.terminal === true`
 * (or legacy `clientCapabilities._meta['terminal-auth'] === true`). Legacy `_meta`
 * launch metadata is included only for clients requesting `_meta['terminal-auth']`.
 */
export function buildTerminalAuthMethods(
  options: { legacyTerminalAuth?: boolean } = {}
): Array<Record<string, unknown>> {
  const method: Record<string, unknown> = {
    id: 'oi-setup',
    name: 'Set up oi',
    description: 'Open the oi terminal UI to add a model provider or sign in',
    type: 'terminal',
    args: ['--setup'],
  };
  if (options.legacyTerminalAuth === true) {
    method['_meta'] = {
      'terminal-auth': { ...resolveSelfSetupLaunch(), label: 'Set up oi' },
    };
  }
  return [method];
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
  options: { terminalAuth?: boolean; legacyTerminalAuth?: boolean } = {}
): Record<string, unknown> {
  const upstream = isRecord(upstreamResult) ? upstreamResult : {};
  const upstreamInfo = isRecord(upstream['agentInfo']) ? upstream['agentInfo'] : {};
  const upstreamVersion =
    typeof upstreamInfo['version'] === 'string' ? upstreamInfo['version'] : 'unknown';

  const advertiseTerminalAuth =
    options.terminalAuth === true || options.legacyTerminalAuth === true;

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
    authMethods: advertiseTerminalAuth
      ? buildTerminalAuthMethods({ legacyTerminalAuth: options.legacyTerminalAuth === true })
      : [],
    agentInfo: {
      name: ADAPTER_NAME,
      title: 'oi (Lody ACP)',
      version: `${ADAPTER_VERSION} (oi ${upstreamVersion})`,
    },
  };
}
