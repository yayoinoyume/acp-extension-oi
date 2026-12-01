import { formatTurnId } from './fork.js';
import { isRecord } from './types.js';
function toolKind(name) {
    if (name === 'read')
        return 'read';
    if (name === 'write' || name === 'edit')
        return 'edit';
    if (name === 'bash' || name === 'codemode')
        return 'execute';
    if (name === 'tool_search')
        return 'search';
    if (name === 'agent')
        return 'think';
    return 'other';
}
/**
 * Walks the active branch from root to `doc.session.head` and converts oi's
 * persisted events into ordered ACP v1 `session/update` payloads.
 * Always emits `_meta.lody.turnId` on every `assistant` event (including tool-only turns).
 */
export function buildHistoryReplayUpdates(doc) {
    const events = doc.events ?? [];
    if (events.length === 0)
        return [];
    const byId = new Map();
    for (const ev of events) {
        byId.set(ev.id, ev);
    }
    let branch;
    if (doc.session.head && byId.has(doc.session.head)) {
        const chain = [];
        const visited = new Set();
        let cur = doc.session.head;
        while (cur && !visited.has(cur)) {
            visited.add(cur);
            const ev = byId.get(cur);
            if (!ev)
                break;
            chain.push(ev);
            cur = ev.parent_id || undefined;
        }
        chain.reverse();
        branch = chain;
    }
    else {
        branch = events;
    }
    const updates = [];
    for (const ev of branch) {
        const v = ev.payload;
        if (!isRecord(v))
            continue;
        if (ev.kind === 'user') {
            const text = typeof v['text'] === 'string' ? v['text'] : '';
            updates.push({
                sessionUpdate: 'user_message_chunk',
                messageId: ev.id,
                content: { type: 'text', text },
            });
        }
        else if (ev.kind === 'assistant') {
            const mid = typeof v['message_id'] === 'string' && v['message_id'] ? v['message_id'] : ev.id;
            const content = Array.isArray(v['content']) ? v['content'] : [];
            let thought = '';
            let text = '';
            for (const blk of content) {
                if (!isRecord(blk))
                    continue;
                if (blk['type'] === 'thinking' && typeof blk['thinking'] === 'string') {
                    thought += blk['thinking'];
                }
                else if (blk['type'] === 'text' && typeof blk['text'] === 'string') {
                    text += blk['text'];
                }
            }
            if (thought.length > 0) {
                updates.push({
                    sessionUpdate: 'agent_thought_chunk',
                    messageId: mid,
                    content: { type: 'text', text: thought },
                });
            }
            if (text.length > 0) {
                updates.push({
                    sessionUpdate: 'agent_message_chunk',
                    messageId: mid,
                    content: { type: 'text', text },
                });
            }
            for (const blk of content) {
                if (!isRecord(blk) || blk['type'] !== 'tool_use')
                    continue;
                const toolCallId = typeof blk['id'] === 'string' ? blk['id'] : '';
                const name = typeof blk['name'] === 'string' ? blk['name'] : 'tool';
                const input = isRecord(blk['input']) ? blk['input'] : {};
                if (!toolCallId)
                    continue;
                updates.push({
                    sessionUpdate: 'tool_call',
                    toolCallId,
                    name,
                    title: name,
                    kind: toolKind(name),
                    status: 'pending',
                    rawInput: input,
                });
            }
            // Always publish turnId after every assistant event (including tool-only turns)
            updates.push({
                sessionUpdate: 'session_info_update',
                _meta: { lody: { turnId: formatTurnId(ev.id) } },
            });
        }
        else if (ev.kind === 'tool_result') {
            const toolCallId = typeof v['tool_use_id'] === 'string' ? v['tool_use_id'] : '';
            if (!toolCallId)
                continue;
            const isError = v['is_error'] === true;
            const text = typeof v['content'] === 'string' ? v['content'] : '';
            updates.push({
                sessionUpdate: 'tool_call_update',
                toolCallId,
                status: isError ? 'failed' : 'completed',
                content: [{ type: 'content', content: { type: 'text', text } }],
            });
        }
    }
    return updates;
}
//# sourceMappingURL=history.js.map