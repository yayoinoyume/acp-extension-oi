import { randomUUID } from 'node:crypto';
import {
  LODY_EXTENSION_METHODS,
  LodySubagentEmitter,
  type LodySubagentEvent,
  type LodySubagentSnapshot,
  type LodySubagentTask,
} from 'acp-extension-core';
import { isRecord, type JsonRpcId } from './types.js';

interface TrackedSubagent {
  childSessionId: string;
  rootSessionId: string;
  parentSessionId: string;
  runId: string;
  name: string;
  description: string;
  status: LodySubagentTask['status'];
  startedAtEpochSeconds: number;
  endedAtEpochSeconds: number | null;
  stopReason?: string;
  parentToolCallId?: string;
  toolCallCount: number;
  lastToolName?: string;
  toolsUsed: Set<string>;
}

interface CachedChildToolCall {
  name?: string;
  title?: string;
  kind?: string;
  rawInput?: unknown;
  content?: unknown;
  locations?: unknown;
}

export interface RewrittenPermission {
  upstreamId: JsonRpcId;
  childSessionId: string;
  rootSessionId: string;
  runId: string;
  origToolCallId: string;
  rewrittenToolCallId: string;
  allowOptionIds: Set<string>;
}

export type SubagentEventSender = (
  method: typeof LODY_EXTENSION_METHODS.subagentEvent,
  event: LodySubagentEvent
) => void;

function nowEpochSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function mapStopReasonToState(
  stopReason: string | undefined
): { state: LodySubagentSnapshot['state']; taskStatus: LodySubagentTask['status'] } {
  if (stopReason === 'cancelled') {
    return { state: 'cancelled', taskStatus: 'killed' };
  }
  if (stopReason === 'error' || stopReason === '_stuck' || stopReason === '_budget') {
    return { state: 'failed', taskStatus: 'failed' };
  }
  return { state: 'completed', taskStatus: 'completed' };
}

function pickCachedToolFields(cached: CachedChildToolCall | undefined): Record<string, unknown> {
  if (!cached) return {};
  return {
    ...(cached.rawInput !== undefined ? { rawInput: cached.rawInput } : {}),
    ...(cached.content !== undefined ? { content: cached.content } : {}),
    ...(cached.locations !== undefined ? { locations: cached.locations } : {}),
  };
}

export function extractAllowOptionIds(options: unknown): Set<string> {
  const allow = new Set<string>();
  if (!Array.isArray(options)) return allow;
  for (const opt of options) {
    if (!isRecord(opt)) continue;
    const optionId = typeof opt['optionId'] === 'string' ? opt['optionId'] : '';
    const kind = typeof opt['kind'] === 'string' ? opt['kind'] : '';
    if (optionId && (kind === 'allow_once' || kind === 'allow_always')) {
      allow.add(optionId);
    }
  }
  return allow;
}

export function withSubagentPermissionMeta(
  existingMeta: unknown,
  runId: string,
  origToolCallId: string
): Record<string, unknown> {
  const meta = isRecord(existingMeta) ? existingMeta : {};
  const lody = isRecord(meta['lody']) ? meta['lody'] : {};
  return {
    ...meta,
    lody: {
      ...lody,
      subagentRunId: runId,
      subagentToolCallId: origToolCallId,
    },
  };
}

export class SubagentBridge {
  private readonly emitters = new Map<string, LodySubagentEmitter>();
  private readonly byChildId = new Map<string, TrackedSubagent>();
  private readonly byRunId = new Map<string, TrackedSubagent>();
  private readonly pendingPermissions = new Map<string, RewrittenPermission>();
  private readonly cachedChildToolCalls = new Map<string, Map<string, CachedChildToolCall>>();
  private subagentEventsEnabled = false;

  constructor(private readonly sendEvent: SubagentEventSender) {}

  setSubagentEventsEnabled(enabled: boolean): void {
    this.subagentEventsEnabled = enabled;
  }

  private getOrCreateEmitter(rootSessionId: string): LodySubagentEmitter {
    let emitter = this.emitters.get(rootSessionId);
    if (!emitter) {
      emitter = new LodySubagentEmitter(
        rootSessionId,
        (event) => {
          if (this.subagentEventsEnabled) {
            this.sendEvent(LODY_EXTENSION_METHODS.subagentEvent, event);
          }
        },
        () => randomUUID()
      );
      this.emitters.set(rootSessionId, emitter);
    }
    return emitter;
  }

  isChildSession(sessionId: string): boolean {
    return this.byChildId.has(sessionId);
  }

  getRootSessionId(childSessionId: string): string | undefined {
    return this.byChildId.get(childSessionId)?.rootSessionId;
  }

  getChildSessionIdByRunId(rootSessionId: string, runId: string): string | undefined {
    const tracked = this.byRunId.get(runId);
    if (!tracked || tracked.rootSessionId !== rootSessionId) return undefined;
    return tracked.childSessionId;
  }

  async handleSubagentUpdate(
    parentSessionId: string,
    update: Record<string, unknown>
  ): Promise<{ rootSessionId: string; childSessionId: string; running: boolean } | null> {
    const childSessionId = typeof update['sessionId'] === 'string' ? update['sessionId'] : '';
    if (!childSessionId) return null;

    const parentTracked = this.byChildId.get(parentSessionId);
    const rootSessionId = parentTracked ? parentTracked.rootSessionId : parentSessionId;
    const parentRunId = parentTracked ? parentTracked.runId : null;
    const emitter = this.getOrCreateEmitter(rootSessionId);

    const stateObj = isRecord(update['state']) ? update['state'] : {};
    const stateStr = typeof stateObj['state'] === 'string' ? stateObj['state'] : 'idle';
    const stopReason =
      typeof stateObj['stopReason'] === 'string' ? stateObj['stopReason'] : undefined;

    if (stateStr === 'running') {
      const title = typeof update['title'] === 'string' ? update['title'] : '';
      const description = typeof update['description'] === 'string' ? update['description'] : '';
      const startedAt = nowEpochSeconds();
      const snapshot: LodySubagentSnapshot = {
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
        const tracked: TrackedSubagent = {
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

    return { rootSessionId, childSessionId, running: false };
  }

  async linkParentToolCallAndSanitize(
    update: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const kind = update['sessionUpdate'];
    if ((kind !== 'tool_call_update' && kind !== 'tool_call') || !Array.isArray(update['content'])) {
      return update;
    }

    const toolCallId = typeof update['toolCallId'] === 'string' ? update['toolCallId'] : '';
    const filtered: unknown[] = [];
    for (const item of update['content']) {
      if (isRecord(item) && item['type'] === 'session' && typeof item['sessionId'] === 'string') {
        const tracked = this.byChildId.get(item['sessionId']);
        if (tracked && toolCallId && !tracked.parentToolCallId) {
          tracked.parentToolCallId = toolCallId;
          const emitter = this.emitters.get(tracked.rootSessionId);
          if (emitter) {
            await emitter.snapshot(tracked.childSessionId, { parentToolCallId: toolCallId });
          }
        }
        continue;
      }
      filtered.push(item);
    }

    if (filtered.length === update['content'].length) {
      return update;
    }
    return { ...update, content: filtered };
  }

  async handleChildUpdate(
    childSessionId: string,
    update: Record<string, unknown>
  ): Promise<boolean> {
    const tracked = this.byChildId.get(childSessionId);
    if (!tracked) return false;
    const emitter = this.emitters.get(tracked.rootSessionId);
    if (!emitter) return true;

    const kind = update['sessionUpdate'];
    if (
      kind === 'agent_message_chunk' ||
      kind === 'agent_thought_chunk' ||
      kind === 'tool_call' ||
      kind === 'tool_call_update' ||
      kind === 'plan'
    ) {
      const sanitized =
        kind === 'tool_call' || kind === 'tool_call_update'
          ? await this.linkParentToolCallAndSanitize(update)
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

      const messageId =
        typeof sanitized['messageId'] === 'string' ? sanitized['messageId'] : undefined;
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

  rewriteChildPermissionRequest(
    upstreamId: JsonRpcId,
    params: Record<string, unknown>
  ): {
    rootSessionId: string;
    runId: string;
    origToolCallId: string;
    allowOptionIds: Set<string>;
    pendingToolCallUpdate: Record<string, unknown>;
    rewrittenParams: Record<string, unknown>;
  } | null {
    const childSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    const tracked = this.byChildId.get(childSessionId);
    if (!tracked) return null;

    const toolCall = isRecord(params['toolCall']) ? params['toolCall'] : {};
    const origToolCallId =
      typeof toolCall['toolCallId'] === 'string' ? toolCall['toolCallId'] : `perm-${upstreamId}`;
    const rewrittenToolCallId = `sub:${tracked.runId}:${origToolCallId}`;
    const allowOptionIds = extractAllowOptionIds(params['options']);

    const cached = this.cachedChildToolCalls.get(childSessionId)?.get(origToolCallId);
    const cachedFields = pickCachedToolFields(cached);
    const baseTitle =
      cached?.title ||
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

    const pendingToolCallUpdate: Record<string, unknown> = {
      sessionUpdate: 'tool_call',
      toolCallId: rewrittenToolCallId,
      name:
        cached?.name ||
        (typeof toolCall['name'] === 'string' ? toolCall['name'] : 'subagent_tool'),
      title: prefixedTitle,
      kind: cached?.kind || (typeof toolCall['kind'] === 'string' ? toolCall['kind'] : 'other'),
      status: 'pending',
      ...cachedFields,
      _meta: meta,
    };

    const rewrittenParams: Record<string, unknown> = {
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

  consumePendingPermission(upstreamId: JsonRpcId): RewrittenPermission | undefined {
    const key = String(upstreamId);
    const entry = this.pendingPermissions.get(key);
    if (entry) this.pendingPermissions.delete(key);
    return entry;
  }

  listTasks(rootSessionId: string, activeOnly = false): LodySubagentTask[] {
    const tasks: LodySubagentTask[] = [];
    for (const t of this.byChildId.values()) {
      if (t.rootSessionId !== rootSessionId) continue;
      if (activeOnly && t.status !== 'running') continue;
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

  async disconnectAll(): Promise<void> {
    for (const emitter of this.emitters.values()) {
      await emitter.disconnect();
    }
  }

  clearSession(rootSessionId: string): void {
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
