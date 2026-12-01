import { randomBytes } from 'node:crypto';
import {
  JSON_RPC_ERROR_CODES,
  RpcError,
  isRecord,
  type OiCheckpointChild,
  type OiCheckpointDocument,
  type OiCheckpointEvent,
} from './types.js';

const TURN_ID_PREFIX = 'oi-event:';

export function formatTurnId(eventId: string): string {
  return `${TURN_ID_PREFIX}${eventId}`;
}

export function parseForkAtTurnId(params: unknown): string | undefined {
  if (!isRecord(params) || !isRecord(params['_meta'])) return undefined;
  const lody = params['_meta']['lody'];
  if (!isRecord(lody) || lody['forkAtTurn'] === undefined) return undefined;

  const forkAtTurn = lody['forkAtTurn'];
  if (!isRecord(forkAtTurn) || forkAtTurn['version'] !== 1) {
    throw new RpcError(
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      'Invalid _meta.lody.forkAtTurn: expected { version: 1, turnId?: string }'
    );
  }

  const rawTurnId = forkAtTurn['turnId'];
  if (rawTurnId === undefined) return undefined;
  if (typeof rawTurnId !== 'string' || !rawTurnId.startsWith(TURN_ID_PREFIX)) {
    throw new RpcError(
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      `Malformed forkAtTurn.turnId: "${String(rawTurnId)}"`
    );
  }
  const eventId = rawTurnId.slice(TURN_ID_PREFIX.length);
  if (!eventId) {
    throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'Empty forkAtTurn.turnId');
  }
  return eventId;
}

/**
 * Generates monotonically increasing timestamp-ordered IDs matching egoist/oi `src/util.zig:22-27`
 * (`{prefix}{ts_ns:0>16hex}{4B_rnd}`). Strict lexicographical ordering ensures:
 *   1. SQLite `ORDER BY id` during a subsequent export always yields parents before children
 *      (preventing `FOREIGN KEY constraint failed` on 2nd fork).
 *   2. SQLite `ORDER BY id DESC` in `session/list` keeps newly forked sessions sorted at the top.
 */
function createMonotonicIdGenerator(): (prefix: string) => string {
  let cursorNs = BigInt(Date.now()) * 1_000_000n;
  return (prefix: string) => {
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    cursorNs = nowNs > cursorNs ? nowNs : cursorNs + 1n;
    const tsHex = cursorNs.toString(16).padStart(16, '0');
    const randHex = randomBytes(4).toString('hex');
    return `${prefix}${tsHex}${randHex}`;
  };
}

/**
 * Remaps an exported oi checkpoint into an independent forked session document:
 * - Optionally prunes to the inclusive ancestor chain ending at `targetEventId`.
 * - Preserves nested descendant subagents via fixed-point traversal over `spawn_event`.
 * - Assigns monotonic timestamp-ordered session IDs and event IDs everywhere.
 * - Rewrites `parent_id`, `head`, `spawn_event`, `agent_spawn.child`, `tool_result.child`,
 *   `agent_report.agent_id`, and `compaction.keep_from`.
 * - Preserves content-addressed `blobs` hashes verbatim.
 */
export function remapCheckpointForFork(
  source: OiCheckpointDocument,
  options: {
    targetEventId?: string;
    cwd?: string;
    newId?: (prefix: string) => string;
  } = {}
): { document: OiCheckpointDocument; forkedSessionId: string } {
  const genId = options.newId ?? createMonotonicIdGenerator();
  const sourceEvents = source.events ?? [];
  const eventById = new Map<string, OiCheckpointEvent>();
  for (const ev of sourceEvents) {
    eventById.set(ev.id, ev);
  }

  let keptEvents: OiCheckpointEvent[];
  let sourceHead = source.session.head;

  if (options.targetEventId !== undefined) {
    if (!eventById.has(options.targetEventId)) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        `Unknown forkAtTurn eventId "${options.targetEventId}" in source session "${source.session.id}"`
      );
    }
    const chain: OiCheckpointEvent[] = [];
    const visited = new Set<string>();
    let curId: string | undefined = options.targetEventId;
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const ev = eventById.get(curId);
      if (!ev) break;
      chain.push(ev);
      curId = ev.parent_id || undefined;
    }
    chain.reverse();
    keptEvents = chain;
    sourceHead = options.targetEventId;
  } else {
    keptEvents = [...sourceEvents];
  }

  const keptEventIds = new Set(keptEvents.map((e) => e.id));

  // Fixed-point child selection: handles nested grandchildren (subagent_max_depth > 1)
  const keptChildren: OiCheckpointChild[] = [];
  const keptChildIds = new Set<string>();
  const allChildren = source.children ?? [];
  let added = true;
  while (added) {
    added = false;
    for (const child of allChildren) {
      if (keptChildIds.has(child.session.id)) continue;
      const keep =
        options.targetEventId === undefined ||
        !child.session.spawn_event ||
        keptEventIds.has(child.session.spawn_event);
      if (keep) {
        keptChildIds.add(child.session.id);
        keptChildren.push(child);
        for (const ev of child.events ?? []) {
          keptEventIds.add(ev.id);
        }
        added = true;
      }
    }
  }

  // Build ID maps (allocate session IDs first, then parent events before child events)
  const sessionIdMap = new Map<string, string>();
  const forkedSessionId = genId('s_');
  sessionIdMap.set(source.session.id, forkedSessionId);
  for (const child of keptChildren) {
    sessionIdMap.set(child.session.id, genId('s_'));
  }

  const eventIdMap = new Map<string, string>();
  for (const ev of keptEvents) {
    eventIdMap.set(ev.id, genId('e_'));
  }
  for (const child of keptChildren) {
    for (const ev of child.events ?? []) {
      eventIdMap.set(ev.id, genId('e_'));
    }
  }

  const remapEvent = (ev: OiCheckpointEvent): OiCheckpointEvent => {
    let payload = ev.payload;
    if (isRecord(payload)) {
      if ((ev.kind === 'agent_spawn' || ev.kind === 'tool_result') && typeof payload['child'] === 'string') {
        const mappedChild = sessionIdMap.get(payload['child']);
        if (mappedChild) {
          payload = { ...payload, child: mappedChild };
        } else {
          const rest = { ...payload };
          delete rest['child'];
          payload = rest;
        }
      } else if (ev.kind === 'agent_report' && typeof payload['agent_id'] === 'string') {
        const mappedAgent = sessionIdMap.get(payload['agent_id']);
        if (mappedAgent) {
          payload = { ...payload, agent_id: mappedAgent };
        } else {
          const rest = { ...payload };
          delete rest['agent_id'];
          payload = rest;
        }
      } else if (ev.kind === 'compaction' && typeof payload['keep_from'] === 'string') {
        const mappedKeepFrom = payload['keep_from']
          ? (eventIdMap.get(payload['keep_from']) ?? '')
          : '';
        payload = { ...payload, keep_from: mappedKeepFrom };
      }
    }

    return {
      ...ev,
      id: eventIdMap.get(ev.id) ?? genId('e_'),
      parent_id: ev.parent_id ? (eventIdMap.get(ev.parent_id) ?? '') : '',
      payload,
    };
  };

  const remappedEvents = keptEvents.map(remapEvent);
  const remappedChildren: OiCheckpointChild[] = keptChildren.map((child) => ({
    session: {
      ...child.session,
      id: sessionIdMap.get(child.session.id) ?? genId('s_'),
      cwd: options.cwd || child.session.cwd,
      head: child.session.head ? (eventIdMap.get(child.session.head) ?? '') : '',
      parent_session: child.session.parent_session
        ? (sessionIdMap.get(child.session.parent_session) ?? forkedSessionId)
        : forkedSessionId,
      spawn_event: child.session.spawn_event
        ? (eventIdMap.get(child.session.spawn_event) ?? '')
        : '',
    },
    events: (child.events ?? []).map(remapEvent),
  }));

  const document: OiCheckpointDocument = {
    format: source.format || 'oi-checkpoint',
    version: source.version || 3,
    session: {
      ...source.session,
      id: forkedSessionId,
      cwd: options.cwd || source.session.cwd,
      head: sourceHead ? (eventIdMap.get(sourceHead) ?? '') : '',
      parent_session: '',
      spawn_event: '',
    },
    events: remappedEvents,
    children: remappedChildren,
    blobs: source.blobs ?? {},
  };

  return { document, forkedSessionId };
}

export function findLatestTurnEventId(doc: OiCheckpointDocument): string | undefined {
  if (doc.session.head) return doc.session.head;
  const last = doc.events?.[doc.events.length - 1];
  return last?.id;
}
