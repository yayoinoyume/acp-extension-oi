import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LODY_EXTENSION_METHODS, SessionUsageAccumulator, } from 'acp-extension-core';
import { isRecord } from './types.js';
/**
 * Resolves oi's SQLite database path with the exact precedence of egoist/oi `src/config.zig:231-288`:
 * `--db` CLI arg > `OI_DB` env > `$XDG_DATA_HOME/oi/oi.db` > `~/.local/share/oi/oi.db`.
 */
export function resolveOiDbPath(oiArgs = [], env = process.env, cwd) {
    const resolveMaybeRelative = (p) => (cwd && !path.isAbsolute(p) ? path.resolve(cwd, p) : p);
    for (let i = 0; i < oiArgs.length; i += 1) {
        const arg = oiArgs[i];
        if (arg === '--db' && oiArgs[i + 1]) {
            return resolveMaybeRelative(oiArgs[i + 1]);
        }
        if (arg.startsWith('--db=') && arg.length > 5) {
            return resolveMaybeRelative(arg.slice(5));
        }
    }
    if (env['OI_DB'] && env['OI_DB'].trim().length > 0) {
        return resolveMaybeRelative(env['OI_DB'].trim());
    }
    if (env['XDG_DATA_HOME'] && env['XDG_DATA_HOME'].trim().length > 0) {
        return path.join(env['XDG_DATA_HOME'].trim(), 'oi', 'oi.db');
    }
    return path.join(os.homedir(), '.local', 'share', 'oi', 'oi.db');
}
/**
 * Best-effort read-only incremental query against `oi.db` using Node 22.5+ built-in `node:sqlite`.
 * Returns `null` when `node:sqlite` is unavailable (e.g. Node < 22.5) or the DB cannot be read,
 * allowing callers to fall back seamlessly to `_oi/checkpoint/export`.
 */
export async function tryReadUsageEventsFromSqlite(dbPath, rootSessionId) {
    if (!dbPath || !existsSync(dbPath))
        return null;
    let DatabaseSync;
    try {
        const modName = 'node:sqlite';
        const mod = (await import(modName));
        if (typeof mod['DatabaseSync'] !== 'function')
            return null;
        DatabaseSync = mod['DatabaseSync'];
    }
    catch {
        return null;
    }
    let db = null;
    try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        const headRow = db.prepare('SELECT head FROM sessions WHERE id = ?').get(rootSessionId);
        if (!headRow)
            return null;
        // Collect root session + all recursive descendant sessions
        const sessionIds = new Set([rootSessionId]);
        const queue = [rootSessionId];
        const childStmt = db.prepare('SELECT id FROM sessions WHERE parent_session = ?');
        while (queue.length > 0) {
            const cur = queue.shift();
            const rows = childStmt.all(cur);
            for (const r of rows) {
                if (r.id && !sessionIds.has(r.id)) {
                    sessionIds.add(r.id);
                    queue.push(r.id);
                }
            }
        }
        const ids = Array.from(sessionIds);
        const placeholders = ids.map(() => '?').join(',');
        const rows = db
            .prepare(
        // Omit 64-bit nanosecond ts_ns column so Node 22.5+ node:sqlite (readBigInts: false)
        // never throws ERR_OUT_OF_RANGE on values > Number.MAX_SAFE_INTEGER.
        `SELECT id, parent_id, kind, tokens_in, tokens_out, payload
         FROM events
         WHERE session_id IN (${placeholders}) AND kind IN ('assistant', 'compaction')
         ORDER BY id`)
            .all(...ids);
        const events = [];
        for (const r of rows) {
            const rawText = typeof r.payload === 'string'
                ? r.payload
                : Buffer.from(r.payload).toString('utf8');
            let parsedPayload = {};
            try {
                const parsed = JSON.parse(rawText);
                if (isRecord(parsed))
                    parsedPayload = parsed;
            }
            catch {
                continue;
            }
            events.push({
                id: r.id,
                parent_id: r.parent_id ?? '',
                ts_ns: 0,
                kind: r.kind,
                plugin_id: '',
                tokens_in: r.tokens_in ?? 0,
                tokens_out: r.tokens_out ?? 0,
                tainted: false,
                payload: parsedPayload,
            });
        }
        return {
            events,
            headEventId: typeof headRow.head === 'string' && headRow.head ? headRow.head : undefined,
        };
    }
    catch {
        return null;
    }
    finally {
        try {
            db?.close();
        }
        catch {
            // ignore close errors
        }
    }
}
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
        if (fallbackModel && fallbackModel.endsWith(`/${rawModel}`)) {
            return fallbackModel;
        }
        return rawModel;
    }
    return fallbackModel || 'unknown';
}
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
    syncFromEvents(sessionId, events, fallbackModel) {
        const state = this.ensure(sessionId);
        let lastEmitted;
        for (const ev of events) {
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
    syncFromCheckpoint(sessionId, doc, fallbackModel) {
        return this.syncFromEvents(sessionId, collectCheckpointEvents(doc), fallbackModel);
    }
    delete(sessionId) {
        this.sessions.delete(sessionId);
    }
}
//# sourceMappingURL=usage.js.map