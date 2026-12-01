import { type OiCheckpointDocument, type OiCheckpointEvent } from './types.js';
/**
 * Walks the active branch from root to `doc.session.head` and converts oi's
 * persisted events into ordered ACP v1 `session/update` payloads.
 *
 * Turn-end granularity: emits `_meta.lody.turnId` once per turn (on the last
 * `assistant` event before the next `user` event or end of branch), matching
 * live `syncPostTurnMetadata` turn-end coordinates while still covering tool-only turns.
 */
export declare function getActiveBranchEvents(doc: OiCheckpointDocument): OiCheckpointEvent[];
/**
 * Returns the turn-end assistant event for every turn on the active branch
 * (i.e. the last assistant event before the next user event or end of branch).
 */
export declare function getTurnEndAssistantEvents(doc: OiCheckpointDocument): OiCheckpointEvent[];
export declare function buildHistoryReplayUpdates(doc: OiCheckpointDocument): Record<string, unknown>[];
