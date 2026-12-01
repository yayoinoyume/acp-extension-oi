import { LODY_EXTENSION_METHODS, type ModelUsage, type SessionUsageUpdate } from 'acp-extension-core';
import { type OiCheckpointDocument, type OiCheckpointEvent } from './types.js';
export type UsageEventSender = (method: typeof LODY_EXTENSION_METHODS.sessionUsageUpdate, update: SessionUsageUpdate) => void;
export interface ExtractedUsageOperation {
    eventId: string;
    model: string;
    usage: ModelUsage;
}
/**
 * Resolves oi's SQLite database path with the exact precedence of egoist/oi `src/config.zig:231-288`:
 * `--db` CLI arg > `OI_DB` env > `$XDG_DATA_HOME/oi/oi.db` > `~/.local/share/oi/oi.db`.
 */
export declare function resolveOiDbPath(oiArgs?: readonly string[], env?: NodeJS.ProcessEnv, cwd?: string): string;
/**
 * Best-effort read-only incremental query against `oi.db` using Node 22.5+ built-in `node:sqlite`.
 * Returns `null` when `node:sqlite` is unavailable (e.g. Node < 22.5) or the DB cannot be read,
 * allowing callers to fall back seamlessly to `_oi/checkpoint/export`.
 */
export declare function tryReadUsageEventsFromSqlite(dbPath: string, rootSessionId: string): Promise<{
    events: OiCheckpointEvent[];
    headEventId?: string;
} | null>;
export declare function resolveEventModelId(payload: Record<string, unknown>, fallbackModel: string): string;
export declare function extractUsageFromEvent(event: OiCheckpointEvent, fallbackModel: string): ExtractedUsageOperation | null;
export declare function collectCheckpointEvents(doc: OiCheckpointDocument): OiCheckpointEvent[];
export declare class UsageTracker {
    private readonly send;
    private readonly sessions;
    constructor(send: UsageEventSender);
    private ensure;
    seedBaselineFromCheckpoint(sessionId: string, doc: OiCheckpointDocument): void;
    syncFromEvents(sessionId: string, events: readonly OiCheckpointEvent[], fallbackModel: string): SessionUsageUpdate | undefined;
    syncFromCheckpoint(sessionId: string, doc: OiCheckpointDocument, fallbackModel: string): SessionUsageUpdate | undefined;
    delete(sessionId: string): void;
}
