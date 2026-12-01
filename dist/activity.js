import { LODY_EXTENSION_METHODS, } from 'acp-extension-core';
export class ActivityTracker {
    send;
    sessions = new Map();
    constructor(send) {
        this.send = send;
    }
    ensure(sessionId) {
        let entry = this.sessions.get(sessionId);
        if (!entry) {
            entry = {
                activePromptCount: 0,
                pendingPermissions: 0,
                backgroundSubagents: new Set(),
            };
            this.sessions.set(sessionId, entry);
        }
        return entry;
    }
    computeState(entry) {
        if (entry.pendingPermissions > 0)
            return 'requires_action';
        if (entry.activePromptCount > 0)
            return 'running';
        return 'idle';
    }
    emitIfChanged(sessionId, entry) {
        const state = this.computeState(entry);
        const backgroundTaskCount = entry.backgroundSubagents.size;
        if (entry.lastEmitted &&
            entry.lastEmitted.state === state &&
            entry.lastEmitted.backgroundTaskCount === backgroundTaskCount) {
            return;
        }
        entry.lastEmitted = { state, backgroundTaskCount };
        this.send(LODY_EXTENSION_METHODS.sessionActivityUpdate, {
            version: 1,
            sessionId,
            state,
            backgroundTaskCount,
        });
    }
    beginPrompt(sessionId) {
        const entry = this.ensure(sessionId);
        entry.activePromptCount += 1;
        this.emitIfChanged(sessionId, entry);
    }
    endPrompt(sessionId) {
        const entry = this.ensure(sessionId);
        entry.activePromptCount = Math.max(0, entry.activePromptCount - 1);
        this.emitIfChanged(sessionId, entry);
    }
    incrementPermission(sessionId) {
        const entry = this.ensure(sessionId);
        entry.pendingPermissions += 1;
        this.emitIfChanged(sessionId, entry);
    }
    decrementPermission(sessionId) {
        const entry = this.ensure(sessionId);
        entry.pendingPermissions = Math.max(0, entry.pendingPermissions - 1);
        this.emitIfChanged(sessionId, entry);
    }
    setSubagentRunning(sessionId, childId, running) {
        const entry = this.ensure(sessionId);
        if (running) {
            entry.backgroundSubagents.add(childId);
        }
        else {
            entry.backgroundSubagents.delete(childId);
        }
        this.emitIfChanged(sessionId, entry);
    }
    delete(sessionId) {
        this.sessions.delete(sessionId);
    }
}
//# sourceMappingURL=activity.js.map