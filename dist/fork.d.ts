import { type OiCheckpointDocument } from './types.js';
export declare function formatTurnId(eventId: string): string;
export declare function parseForkAtTurnId(params: unknown): string | undefined;
/**
 * Remaps an exported oi checkpoint into an independent forked session document:
 * - Optionally prunes to the inclusive ancestor chain ending at `targetEventId`.
 * - Preserves nested descendant subagents via fixed-point traversal over `spawn_event`.
 * - Assigns monotonic timestamp-ordered session IDs and event IDs everywhere.
 * - Rewrites `parent_id`, `head`, `spawn_event`, `agent_spawn.child`, `tool_result.child`,
 *   `agent_report.agent_id`, and `compaction.keep_from`.
 * - Preserves content-addressed `blobs` hashes verbatim.
 */
export declare function remapCheckpointForFork(source: OiCheckpointDocument, options?: {
    targetEventId?: string;
    cwd?: string;
    newId?: (prefix: string) => string;
}): {
    document: OiCheckpointDocument;
    forkedSessionId: string;
};
export declare function findLatestTurnEventId(doc: OiCheckpointDocument): string | undefined;
