import { randomUUID } from 'node:crypto';
import { LODY_EXTENSION_METHODS, SessionUsageAccumulator, } from 'acp-extension-core';
import { isRecord } from './types.js';
/**
 * Resolves the canonical `provider/model` key for an oi event:
 * 1. Prefer `payload.src` after `|` (e.g. `"anthropic-messages|anthropic/claude-opus-5-5"` -> `"anthropic/claude-opus-5-5"`).
 * 2. Fall back to `payload.model` (if it already contains `/` or if no `fallbackModel` has a provider prefix).
 * 3. Fall back to `fallbackModel`.
 */
export function resolveEventModelId(payload, fallbackModel) {
    const src = typeof payload['src'] === 'string' ? payload['src'] : '';
    if (src) {
        const pipe = src.indexOf('|');
        const ref = (pipe >= 0 ? src.slice(pipe + 1) : src).trim();
        if (ref.length > 0)
            return ref;
    }
    const rawModel = typeof payload['model'] === 'string' ? payload['model'].trim() : '';
    if (rawModel.length > 0) {
        if (rawModel.includes('/'))
            return rawModel;
        // If fallbackModel matches the bare model suffix (e.g. "anthropic/claude-opus-5-5" vs "claude-opus-5-5"),
        // prefer the qualified ref so assistant & compaction events share one modelUsage key.
        if (fallbackModel && fallbackModel.endsWith(`/${rawModel}`)) {
            return fallbackModel;
        }
        return rawModel;
    }
    return fallbackModel || 'unknown';
}
/**
 * Extracts disjoint token buckets from an oi `assistant` or `compaction` event.
 *
 * Verified against egoist/oi:
 * - `src/llm.zig:88, 578` & `src/wire/*.zig`: `res.tokens_in` is INCLUSIVE of `cache_read` and `cache_write`.
 * - `src/agent.zig:178-183`: writes `res.tokens_in` to `payload.usage.input_tokens`.
 * - Lody Core (`acp-extension-core/src/usage.ts`): requires DISJOINT buckets where `inputTokens`
 *   excludes `cacheReadInputTokens` and `cacheCreationInputTokens`.
 * - Missing/zero cost stays `undefined` (unknown, never $0).
 */
export function extractUsageFromEvent(event, fallbackModel) {
    if (event.kind !== 'assistant' && event.kind !== 'compaction')
        return null;
    const payload = event.payload;
    if (!isRecord(payload))
        return null;
    const rawUsage = isRecord(payload['usage']) ? payload['usage'] : null;
    const inclusiveInput = rawUsage && typeof rawUsage['input_tokens'] === 'number'
        ? Math.max(0, rawUsage['input_tokens'])
        : Math.max(0, event.tokens_in || 0);
    const outputTokens = rawUsage && typeof rawUsage['output_tokens'] === 'number'
        ? Math.max(0, rawUsage['output_tokens'])
        : Math.max(0, event.tokens_out || 0);
    const cacheReadInputTokens = rawUsage && typeof rawUsage['cache_read_input_tokens'] === 'number'
        ? Math.max(0, rawUsage['cache_read_input_tokens'])
        : 0;
    const cacheCreationInputTokens = rawUsage && typeof rawUsage['cache_creation_input_tokens'] === 'number'
        ? Math.max(0, rawUsage['cache_creation_input_tokens'])
        : undefined;
    const reasoningOutputTokens = rawUsage && typeof rawUsage['reasoning_output_tokens'] === 'number'
        ? Math.max(0, rawUsage['reasoning_output_tokens'])
        : undefined;
    // Convert oi's inclusive input_tokens into Lody's disjoint uncached inputTokens bucket
    const inputTokens = Math.max(0, inclusiveInput - cacheReadInputTokens - (cacheCreationInputTokens ?? 0));
    if (inputTokens === 0 &&
        outputTokens === 0 &&
        cacheReadInputTokens === 0 &&
        (cacheCreationInputTokens ?? 0) === 0) {
        return null;
    }
    const costRaw = rawUsage && typeof rawUsage['cost_usd'] === 'number' ? rawUsage['cost_usd'] : undefined;
    const costUSD = costRaw !== undefined && Number.isFinite(costRaw) && costRaw > 0 ? costRaw : undefined;
    const model = resolveEventModelId(payload, fallbackModel);
    const usage = {
        inputTokens,
        outputTokens,
        cacheReadInputTokens,
        ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
        ...(reasoningOutputTokens !== undefined ? { reasoningOutputTokens } : {}),
        ...(costUSD !== undefined ? { costUSD } : {}),
    };
    return { eventId: event.id, model, usage };
}
export function collectCheckpointEvents(doc) {
    const events = [...(doc.events ?? [])];
    for (const child of doc.children ?? []) {
        events.push(...(child.events ?? []));
    }
    return events;
}
export class UsageTracker {
    send;
    sessions = new Map();
    constructor(send) {
        this.send = send;
    }
    ensure(sessionId) {
        let state = this.sessions.get(sessionId);
        if (!state) {
            state = {
                accumulator: new SessionUsageAccumulator(randomUUID()),
                baselineEventIds: new Set(),
            };
            this.sessions.set(sessionId, state);
        }
        return state;
    }
    seedBaselineFromCheckpoint(sessionId, doc) {
        const state = this.ensure(sessionId);
        for (const ev of collectCheckpointEvents(doc)) {
            if (ev.kind === 'assistant' || ev.kind === 'compaction') {
                state.baselineEventIds.add(ev.id);
            }
        }
    }
    syncFromCheckpoint(sessionId, doc, fallbackModel) {
        const state = this.ensure(sessionId);
        let lastEmitted;
        for (const ev of collectCheckpointEvents(doc)) {
            if (state.baselineEventIds.has(ev.id))
                continue;
            const op = extractUsageFromEvent(ev, fallbackModel);
            if (!op)
                continue;
            const update = state.accumulator.update(sessionId, op.eventId, {
                [op.model]: op.usage,
            });
            if (update) {
                lastEmitted = update;
                this.send(LODY_EXTENSION_METHODS.sessionUsageUpdate, update);
            }
        }
        return lastEmitted;
    }
    delete(sessionId) {
        this.sessions.delete(sessionId);
    }
}
//# sourceMappingURL=usage.js.map