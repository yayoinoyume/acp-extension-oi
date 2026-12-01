import { isRecord } from './types.js';
export const ADAPTER_NAME = 'acp-extension-oi';
export const ADAPTER_VERSION = '0.2.0';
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
};
export function parseClientCapabilities(params) {
    if (!isRecord(params) || !isRecord(params['clientCapabilities'])) {
        return { subagentEvents: false, notices: false };
    }
    const caps = params['clientCapabilities'];
    const meta = isRecord(caps['_meta']) ? caps['_meta'] : undefined;
    const lody = meta && isRecord(meta['lody']) ? meta['lody'] : undefined;
    const subagentEvents = !!lody && isRecord(lody['subagentEvents']) && lody['subagentEvents']['version'] === 1;
    const session = isRecord(caps['session']) ? caps['session'] : undefined;
    const notices = !!session && isRecord(session['notices']);
    return { subagentEvents, notices };
}
/**
 * Lody Core v0.4.0 capabilities actually implemented and verified by acp-extension-oi.
 * Explicitly excludes unsupported capabilities: plan_mode, steering, goal,
 * elicitation, promptSuggestions, mcpApps, sessionArchive, tasks.scheduled,
 * systemPrompt, additionalDirectories.
 */
export function buildLodyExtensionCapabilities() {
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
        sessionActivity: { version: 1 },
    };
}
/**
 * Builds the strictly controlled ACP v1 InitializeResponse.
 * Never spreads unfiltered upstream capabilities so unverified or excluded
 * upstream capabilities cannot leak past adapter guards.
 */
export function buildInitializeResponse(upstreamResult) {
    const upstream = isRecord(upstreamResult) ? upstreamResult : {};
    const upstreamInfo = isRecord(upstream['agentInfo']) ? upstream['agentInfo'] : {};
    const upstreamVersion = typeof upstreamInfo['version'] === 'string' ? upstreamInfo['version'] : 'unknown';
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
        authMethods: [],
        agentInfo: {
            name: ADAPTER_NAME,
            title: 'oi (Lody ACP)',
            version: `${ADAPTER_VERSION} (oi ${upstreamVersion})`,
        },
    };
}
//# sourceMappingURL=capabilities.js.map