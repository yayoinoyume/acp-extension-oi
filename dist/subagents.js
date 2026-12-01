import { randomUUID } from 'node:crypto';
import { LODY_EXTENSION_METHODS, LodySubagentEmitter, } from 'acp-extension-core';
import { isRecord, mergeLodyMeta } from './types.js';
function nowEpochSeconds() {
    return Math.floor(Date.now() / 1000);
}
const FAILED_STOP_REASONS = new Set([
    'error',
    '_stuck',
    '_budget',
    '_blocked',
    'max_turn_requests',
    'max_tokens',
    'refusal',
]);
export function mapStopReasonToState(stopReason) {
    if (stopReason === 'cancelled') {
        return { state: 'cancelled', taskStatus: 'killed' };
    }
    if (stopReason && FAILED_STOP_REASONS.has(stopReason)) {
        return { state: 'failed', taskStatus: 'failed' };
    }
    return { state: 'completed', taskStatus: 'completed' };
}
function buildTaskMeta(tracked, status) {
    return {
        version: 1,
        taskId: tracked.runId,
        kind: 'subagent',
        status,
        description: tracked.description,
        actor: tracked.name,
        ...(tracked.parentToolCallId ? { parentToolCallId: tracked.parentToolCallId } : {}),
        startedAtEpochSeconds: tracked.startedAtEpochSeconds,
        ...(tracked.endedAtEpochSeconds !== null
            ? { endedAtEpochSeconds: tracked.endedAtEpochSeconds }
            : {}),
        ...(tracked.lastToolName ? { lastToolName: tracked.lastToolName } : {}),
        ...(status === 'failed' && tracked.stopReason ? { error: tracked.stopReason } : {}),
    };
}
function pickCachedToolFields(cached) {
    if (!cached)
        return {};
    return {
        ...(cached.rawInput !== undefined ? { rawInput: cached.rawInput } : {}),
        ...(cached.content !== undefined ? { content: cached.content } : {}),
        ...(cached.locations !== undefined ? { locations: cached.locations } : {}),
    };
}
export function extractAllowOptionIds(options) {
    const allow = new Set();
    if (!Array.isArray(options))
        return allow;
    for (const opt of options) {
        if (!isRecord(opt))
            continue;
        const optionId = typeof opt['optionId'] === 'string' ? opt['optionId'] : '';
        const kind = typeof opt['kind'] === 'string' ? opt['kind'] : '';
        if (optionId && (kind === 'allow_once' || kind === 'allow_always')) {
            allow.add(optionId);
        }
    }
    return allow;
}
export function withSubagentPermissionMeta(existingMeta, runId, origToolCallId) {
    return mergeLodyMeta(existingMeta, {
        subagentRunId: runId,
        subagentToolCallId: origToolCallId,
    });
}
export class SubagentBridge {
    sendEvent;
    emitters = new Map();
    byChildId = new Map();
    byRunId = new Map();
    pendingPermissions = new Map();
    cachedChildToolCalls = new Map();
    subagentEventsEnabled = false;
    constructor(sendEvent) {
        this.sendEvent = sendEvent;
    }
    setSubagentEventsEnabled(enabled) {
        this.subagentEventsEnabled = enabled;
    }
    getOrCreateEmitter(rootSessionId) {
        let emitter = this.emitters.get(rootSessionId);
        if (!emitter) {
            emitter = new LodySubagentEmitter(rootSessionId, (event) => {
                if (this.subagentEventsEnabled) {
                    this.sendEvent(LODY_EXTENSION_METHODS.subagentEvent, event);
                }
            }, () => randomUUID());
            this.emitters.set(rootSessionId, emitter);
        }
        return emitter;
    }
    isChildSession(sessionId) {
        return this.byChildId.has(sessionId);
    }
    getRootSessionId(childSessionId) {
        return this.byChildId.get(childSessionId)?.rootSessionId;
    }
    getChildSessionIdByRunId(rootSessionId, runId) {
        const tracked = this.byRunId.get(runId);
        if (!tracked || tracked.rootSessionId !== rootSessionId)
            return undefined;
        return tracked.childSessionId;
    }
    /**
     * Rebuilds historical completed subagent entries from a restored checkpoint so
     * `_lody/subagents/list` reflects previously completed subagents after load/resume.
     */
    seedFromCheckpoint(rootSessionId, doc) {
        for (const child of doc.children ?? []) {
            const childSid = child.session.id;
            if (!childSid || this.byChildId.has(childSid))
                continue;
            const startedAt = child.session.created_ns > 0
                ? Math.floor(child.session.created_ns / 1_000_000_000)
                : nowEpochSeconds();
            const lastEv = child.events?.[child.events.length - 1];
            const endedAt = lastEv && lastEv.ts_ns > 0 ? Math.floor(lastEv.ts_ns / 1_000_000_000) : startedAt;
            const runId = randomUUID();
            const tracked = {
                childSessionId: childSid,
                rootSessionId,
                parentSessionId: child.session.parent_session || rootSessionId,
                runId,
                name: child.session.agent || 'subagent',
                description: child.session.title || child.session.agent || 'Subagent task',
                status: 'completed',
                startedAtEpochSeconds: startedAt,
                endedAtEpochSeconds: endedAt,
                toolCallCount: 0,
                toolsUsed: new Set(),
            };
            this.byChildId.set(childSid, tracked);
            this.byRunId.set(runId, tracked);
        }
    }
    async handleSubagentUpdate(parentSessionId, update) {
        const childSessionId = typeof update['sessionId'] === 'string' ? update['sessionId'] : '';
        if (!childSessionId)
            return null;
        const parentTracked = this.byChildId.get(parentSessionId);
        const rootSessionId = parentTracked ? parentTracked.rootSessionId : parentSessionId;
        const parentRunId = parentTracked ? parentTracked.runId : null;
        const emitter = this.getOrCreateEmitter(rootSessionId);
        const stateObj = isRecord(update['state']) ? update['state'] : {};
        const stateStr = typeof stateObj['state'] === 'string' ? stateObj['state'] : 'idle';
        const stopReason = typeof stateObj['stopReason'] === 'string' ? stateObj['stopReason'] : undefined;
        if (stateStr === 'running') {
            const title = typeof update['title'] === 'string' ? update['title'] : '';
            const description = typeof update['description'] === 'string' ? update['description'] : '';
            const startedAt = nowEpochSeconds();
            const snapshot = {
                state: 'running',
                parentRunId,
                name: description || 'subagent',
                description: title || description || 'Subagent task',
                startedAtEpochSeconds: startedAt,
                support: {
                    stream: ['text', 'thought', 'tool'],
                    progress: true,
                    outputRead: 'none',
                    cancel: true,
                },
            };
            await emitter.start(childSessionId, snapshot);
            const run = emitter.get(childSessionId);
            if (run) {
                const tracked = {
                    childSessionId,
                    rootSessionId,
                    parentSessionId,
                    runId: run.runId,
                    name: snapshot.name ?? 'subagent',
                    description: snapshot.description ?? '',
                    status: 'running',
                    startedAtEpochSeconds: startedAt,
                    endedAtEpochSeconds: null,
                    toolCallCount: 0,
                    toolsUsed: new Set(),
                };
                const prev = this.byChildId.get(childSessionId);
                if (prev && prev.runId !== run.runId) {
                    this.byRunId.delete(prev.runId);
                }
                this.byChildId.set(childSessionId, tracked);
                this.byRunId.set(run.runId, tracked);
            }
            return { rootSessionId, childSessionId, running: true };
        }
        const tracked = this.byChildId.get(childSessionId);
        const { state, taskStatus } = mapStopReasonToState(stopReason);
        const endedAt = nowEpochSeconds();
        if (tracked) {
            tracked.status = taskStatus;
            tracked.endedAtEpochSeconds = endedAt;
            tracked.stopReason = stopReason;
        }
        await emitter.snapshot(childSessionId, {
            state,
            endedAtEpochSeconds: endedAt,
            ...(state === 'cancelled'
                ? { reason: { code: 'cancelled' } }
                : state === 'failed'
                    ? { reason: { code: 'error', message: stopReason } }
                    : {}),
        });
        // If this subagent is linked to a parent tool call on the root session, emit terminal `_meta.lody.task`
        let parentTaskUpdate;
        if (tracked && tracked.parentToolCallId && tracked.parentSessionId === tracked.rootSessionId) {
            const lodyTaskStatus = state === 'completed' ? 'completed' : 'failed';
            parentTaskUpdate = {
                sessionUpdate: 'tool_call_update',
                toolCallId: tracked.parentToolCallId,
                _meta: mergeLodyMeta(undefined, {
                    task: buildTaskMeta(tracked, lodyTaskStatus),
                }),
            };
        }
        return { rootSessionId, childSessionId, running: false, parentTaskUpdate };
    }
    /**
     * Links a parent `agent` tool_call/tool_call_update to its spawned child session,
     * strips non-v1 `{ type: "session", sessionId }` content blocks, and attaches
     * `_meta.lody.task` (`kind: "subagent"`) so `subagents.lifecycle: true` is honored.
     */
    async linkParentToolCallAndSanitize(update, attachTaskMeta = true) {
        const kind = update['sessionUpdate'];
        if ((kind !== 'tool_call_update' && kind !== 'tool_call') || !Array.isArray(update['content'])) {
            return update;
        }
        const toolCallId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : '';
        const filtered = [];
        let linkedTracked;
        for (const item of update['content']) {
            if (isRecord(item) && item['type'] === 'session' && typeof item['sessionId'] === 'string') {
                const tracked = this.byChildId.get(item['sessionId']);
                if (tracked) {
                    linkedTracked = tracked;
                    if (toolCallId && !tracked.parentToolCallId) {
                        tracked.parentToolCallId = toolCallId;
                        const emitter = this.emitters.get(tracked.rootSessionId);
                        if (emitter) {
                            await emitter.snapshot(tracked.childSessionId, { parentToolCallId: toolCallId });
                        }
                    }
                }
                continue;
            }
            filtered.push(item);
        }
        if (filtered.length === update['content'].length && !linkedTracked) {
            return update;
        }
        const next = { ...update, content: filtered };
        if (attachTaskMeta && linkedTracked) {
            const taskStatus = linkedTracked.status === 'running'
                ? 'in_progress'
                : linkedTracked.status === 'completed'
                    ? 'completed'
                    : 'failed';
            next['_meta'] = mergeLodyMeta(update['_meta'], {
                task: buildTaskMeta(linkedTracked, taskStatus),
            });
        }
        return next;
    }
    async handleChildUpdate(childSessionId, update) {
        const tracked = this.byChildId.get(childSessionId);
        if (!tracked)
            return false;
        const emitter = this.emitters.get(tracked.rootSessionId);
        if (!emitter)
            return true;
        const kind = update['sessionUpdate'];
        if (kind === 'agent_message_chunk' ||
            kind === 'agent_thought_chunk' ||
            kind === 'tool_call' ||
            kind === 'tool_call_update' ||
            kind === 'plan') {
            const sanitized = kind === 'tool_call' || kind === 'tool_call_update'
                ? await this.linkParentToolCallAndSanitize(update, false)
                : update;
            if (kind === 'tool_call' && typeof sanitized['toolCallId'] === 'string') {
                let childMap = this.cachedChildToolCalls.get(childSessionId);
                if (!childMap) {
                    childMap = new Map();
                    this.cachedChildToolCalls.set(childSessionId, childMap);
                }
                childMap.set(sanitized['toolCallId'], {
                    name: typeof sanitized['name'] === 'string' ? sanitized['name'] : undefined,
                    title: typeof sanitized['title'] === 'string' ? sanitized['title'] : undefined,
                    kind: typeof sanitized['kind'] === 'string' ? sanitized['kind'] : undefined,
                    rawInput: sanitized['rawInput'],
                    content: sanitized['content'],
                    locations: sanitized['locations'],
                });
            }
            const messageId = typeof sanitized['messageId'] === 'string' ? sanitized['messageId'] : undefined;
            await emitter.output(childSessionId, sanitized, messageId ? { messageId } : {});
            if (kind === 'tool_call') {
                tracked.toolCallCount += 1;
                const toolName = typeof sanitized['name'] === 'string' ? sanitized['name'] : undefined;
                if (toolName) {
                    tracked.lastToolName = toolName;
                    tracked.toolsUsed.add(toolName);
                }
                await emitter.progress(childSessionId, {
                    lastToolName: tracked.lastToolName ?? null,
                    toolsUsed: Array.from(tracked.toolsUsed),
                    toolCallCount: tracked.toolCallCount,
                    durationMs: Math.max(0, (nowEpochSeconds() - tracked.startedAtEpochSeconds) * 1000),
                });
            }
        }
        return true;
    }
    rewriteChildPermissionRequest(upstreamId, params) {
        const childSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const tracked = this.byChildId.get(childSessionId);
        if (!tracked)
            return null;
        const toolCall = isRecord(params['toolCall']) ? params['toolCall'] : {};
        const origToolCallId = typeof toolCall['toolCallId'] === 'string' ? toolCall['toolCallId'] : `perm-${upstreamId}`;
        const rewrittenToolCallId = `sub:${tracked.runId}:${origToolCallId}`;
        const allowOptionIds = extractAllowOptionIds(params['options']);
        const cached = this.cachedChildToolCalls.get(childSessionId)?.get(origToolCallId);
        const cachedFields = pickCachedToolFields(cached);
        const baseTitle = cached?.title ||
            (typeof toolCall['title'] === 'string' ? toolCall['title'] : 'Permission requested');
        const prefixedTitle = baseTitle.startsWith(`[${tracked.name}] `)
            ? baseTitle
            : `[${tracked.name}] ${baseTitle}`;
        this.pendingPermissions.set(String(upstreamId), {
            upstreamId,
            childSessionId,
            rootSessionId: tracked.rootSessionId,
            runId: tracked.runId,
            origToolCallId,
            rewrittenToolCallId,
            allowOptionIds,
        });
        const meta = withSubagentPermissionMeta(undefined, tracked.runId, origToolCallId);
        const pendingToolCallUpdate = {
            sessionUpdate: 'tool_call',
            toolCallId: rewrittenToolCallId,
            name: cached?.name ||
                (typeof toolCall['name'] === 'string' ? toolCall['name'] : 'subagent_tool'),
            title: prefixedTitle,
            kind: cached?.kind || (typeof toolCall['kind'] === 'string' ? toolCall['kind'] : 'other'),
            status: 'pending',
            ...cachedFields,
            _meta: meta,
        };
        const rewrittenParams = {
            ...params,
            sessionId: tracked.rootSessionId,
            toolCall: {
                ...toolCall,
                toolCallId: rewrittenToolCallId,
                title: prefixedTitle,
                ...(cached?.name ? { name: cached.name } : {}),
                ...(cached?.kind ? { kind: cached.kind } : {}),
                ...cachedFields,
            },
            _meta: withSubagentPermissionMeta(params['_meta'], tracked.runId, origToolCallId),
        };
        return {
            rootSessionId: tracked.rootSessionId,
            runId: tracked.runId,
            origToolCallId,
            allowOptionIds,
            pendingToolCallUpdate,
            rewrittenParams,
        };
    }
    consumePendingPermission(upstreamId) {
        const key = String(upstreamId);
        const entry = this.pendingPermissions.get(key);
        if (entry)
            this.pendingPermissions.delete(key);
        return entry;
    }
    listTasks(rootSessionId, activeOnly = false) {
        const tasks = [];
        for (const t of this.byChildId.values()) {
            if (t.rootSessionId !== rootSessionId)
                continue;
            if (activeOnly && t.status !== 'running')
                continue;
            tasks.push({
                taskId: t.runId,
                description: t.description,
                status: t.status,
                subagentType: t.name,
                startedAtEpochSeconds: t.startedAtEpochSeconds,
                endedAtEpochSeconds: t.endedAtEpochSeconds,
                ...(t.stopReason ? { stopReason: t.stopReason } : {}),
            });
        }
        return tasks;
    }
    async disconnectAll() {
        for (const emitter of this.emitters.values()) {
            await emitter.disconnect();
        }
    }
    clearSession(rootSessionId) {
        this.emitters.delete(rootSessionId);
        for (const [childId, t] of this.byChildId.entries()) {
            if (t.rootSessionId === rootSessionId) {
                this.byChildId.delete(childId);
                this.byRunId.delete(t.runId);
                this.cachedChildToolCalls.delete(childId);
            }
        }
        for (const [permKey, perm] of this.pendingPermissions.entries()) {
            if (perm.rootSessionId === rootSessionId) {
                this.pendingPermissions.delete(permKey);
            }
        }
    }
}
//# sourceMappingURL=subagents.js.map