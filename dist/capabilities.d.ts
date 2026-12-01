import type { LodyExtensionCapabilities } from 'acp-extension-core';
export declare const ADAPTER_NAME = "acp-extension-oi";
export declare const ADAPTER_VERSION = "0.2.0";
/**
 * Client capabilities sent upstream to `oi rpc` (ACP v1).
 * Advertising `subagents` and `session.notices` enables oi's full child-session
 * streaming and notice updates so the adapter can translate them into Lody Core contracts.
 */
export declare const UPSTREAM_CLIENT_CAPABILITIES: {
    readonly fs: {
        readonly readTextFile: false;
        readonly writeTextFile: false;
    };
    readonly terminal: false;
    readonly subagents: {};
    readonly session: {
        readonly notices: {};
    };
};
export interface NegotiatedClientCapabilities {
    subagentEvents: boolean;
    notices: boolean;
}
export declare function parseClientCapabilities(params: unknown): NegotiatedClientCapabilities;
/**
 * Lody Core v0.4.0 capabilities actually implemented and verified by acp-extension-oi.
 * Explicitly excludes unsupported capabilities: plan_mode, steering, goal,
 * elicitation, promptSuggestions, mcpApps, sessionArchive, tasks.scheduled,
 * systemPrompt, additionalDirectories.
 */
export declare function buildLodyExtensionCapabilities(): LodyExtensionCapabilities;
/**
 * Builds the strictly controlled ACP v1 InitializeResponse.
 * Never spreads unfiltered upstream capabilities so unverified or excluded
 * upstream capabilities cannot leak past adapter guards.
 */
export declare function buildInitializeResponse(upstreamResult: unknown): Record<string, unknown>;
