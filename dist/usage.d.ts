import { LODY_EXTENSION_METHODS, type ModelUsage, type SessionUsageUpdate } from 'acp-extension-core';
import { type OiCheckpointDocument, type OiCheckpointEvent } from './types.js';
export type UsageEventSender = (method: typeof LODY_EXTENSION_METHODS.sessionUsageUpdate, update: SessionUsageUpdate) => void;
export interface ExtractedUsageOperation {
    eventId: string;
    model: string;
    usage: ModelUsage;
}
/**
 * Resolves the canonical `provider/model` key for an oi event:
 * 1. Prefer `payload.src` after `|` (e.g. `"anthropic-messages|anthropic/claude-opus-5-5"` -> `"anthropic/claude-opus-5-5"`).
 * 2. Fall back to `payload.model` (if it already contains `/` or if no `fallbackModel` has a provider prefix).
 * 3. Fall back to `fallbackModel`.
 */
export declare function resolveEventModelId(payload: Record<string, unknown>, fallbackModel: string): string;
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
export declare function extractUsageFromEvent(event: OiCheckpointEvent, fallbackModel: string): ExtractedUsageOperation | null;
export declare function collectCheckpointEvents(doc: OiCheckpointDocument): OiCheckpointEvent[];
export declare class UsageTracker {
    private readonly send;
    private readonly sessions;
    constructor(send: UsageEventSender);
    private ensure;
    seedBaselineFromCheckpoint(sessionId: string, doc: OiCheckpointDocument): void;
    syncFromCheckpoint(sessionId: string, doc: OiCheckpointDocument, fallbackModel: string): SessionUsageUpdate | undefined;
    delete(sessionId: string): void;
}
