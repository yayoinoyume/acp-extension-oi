import { LODY_EXTENSION_METHODS, type LodySubagentEvent, type LodySubagentSnapshot, type LodySubagentTask } from 'acp-extension-core';
import { type JsonRpcId, type OiCheckpointDocument } from './types.js';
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
export declare function mapStopReasonToState(stopReason: string | undefined): {
    state: LodySubagentSnapshot['state'];
    taskStatus: LodySubagentTask['status'];
};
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
    /**
     * Rebuilds historical completed subagent entries from a restored checkpoint so
     * `_lody/subagents/list` reflects previously completed subagents after load/resume.
     */
    seedFromCheckpoint(rootSessionId: string, doc: OiCheckpointDocument): void;
    handleSubagentUpdate(parentSessionId: string, update: Record<string, unknown>): Promise<{
        rootSessionId: string;
        childSessionId: string;
        running: boolean;
        parentTaskUpdate?: Record<string, unknown>;
    } | null>;
    /**
     * Links a parent `agent` tool_call/tool_call_update to its spawned child session,
     * strips non-v1 `{ type: "session", sessionId }` content blocks, and attaches
     * `_meta.lody.task` (`kind: "subagent"`) so `subagents.lifecycle: true` is honored.
     */
    linkParentToolCallAndSanitize(update: Record<string, unknown>, attachTaskMeta?: boolean): Promise<Record<string, unknown>>;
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
