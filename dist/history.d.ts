import { type OiCheckpointDocument } from './types.js';
/**
 * Walks the active branch from root to `doc.session.head` and converts oi's
 * persisted events into ordered ACP v1 `session/update` payloads.
 * Always emits `_meta.lody.turnId` on every `assistant` event (including tool-only turns).
 */
export declare function buildHistoryReplayUpdates(doc: OiCheckpointDocument): Record<string, unknown>[];
