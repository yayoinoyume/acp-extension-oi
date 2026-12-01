import { LODY_EXTENSION_METHODS, type LodySubagentEvent, type LodySubagentTask } from 'acp-extension-core';
import { type JsonRpcId } from './types.js';
export interface RewrittenPermission {
    upstreamId: JsonRpcId;
    childSessionId: string;
    rootSessionId: string;
    runId: string;
    origToolCallId: string;
    rewrittenToolCallId: string;
    allowOptionIds: Set<string>;
}
export type SubagentEventSender = (method: typeof LODY_EXTENSION_METHODS.subagentEvent, event: LodySubagentEvent) => void;
export declare function extractAllowOptionIds(options: unknown): Set<string>;
export declare function withSubagentPermissionMeta(existingMeta: unknown, runId: string, origToolCallId: string): Record<string, unknown>;
export declare class SubagentBridge {
    private readonly sendEvent;
    private readonly emitters;
    private readonly byChildId;
    private readonly byRunId;
    private readonly pendingPermissions;
    private readonly cachedChildToolCalls;
    private subagentEventsEnabled;
    constructor(sendEvent: SubagentEventSender);
    setSubagentEventsEnabled(enabled: boolean): void;
    private getOrCreateEmitter;
    isChildSession(sessionId: string): boolean;
    getRootSessionId(childSessionId: string): string | undefined;
    getChildSessionIdByRunId(rootSessionId: string, runId: string): string | undefined;
    handleSubagentUpdate(parentSessionId: string, update: Record<string, unknown>): Promise<{
        rootSessionId: string;
        childSessionId: string;
        running: boolean;
    } | null>;
    linkParentToolCallAndSanitize(update: Record<string, unknown>): Promise<Record<string, unknown>>;
    handleChildUpdate(childSessionId: string, update: Record<string, unknown>): Promise<boolean>;
    rewriteChildPermissionRequest(upstreamId: JsonRpcId, params: Record<string, unknown>): {
        rootSessionId: string;
        runId: string;
        origToolCallId: string;
        allowOptionIds: Set<string>;
        pendingToolCallUpdate: Record<string, unknown>;
        rewrittenParams: Record<string, unknown>;
    } | null;
    consumePendingPermission(upstreamId: JsonRpcId): RewrittenPermission | undefined;
    listTasks(rootSessionId: string, activeOnly?: boolean): LodySubagentTask[];
    disconnectAll(): Promise<void>;
    clearSession(rootSessionId: string): void;
}
