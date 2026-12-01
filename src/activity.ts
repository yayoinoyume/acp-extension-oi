import {
  LODY_EXTENSION_METHODS,
  type LodySessionActivityState,
  type LodySessionActivityUpdate,
} from 'acp-extension-core';

interface ActivityEntry {
  activePromptCount: number;
  pendingPermissions: number;
  backgroundSubagents: Set<string>;
  lastEmitted?: { state: LodySessionActivityState; backgroundTaskCount: number };
}

export type ActivitySender = (
  method: typeof LODY_EXTENSION_METHODS.sessionActivityUpdate,
  params: LodySessionActivityUpdate
) => void;

export class ActivityTracker {
  private readonly sessions = new Map<string, ActivityEntry>();

  constructor(private readonly send: ActivitySender) {}

  private ensure(sessionId: string): ActivityEntry {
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

  private computeState(entry: ActivityEntry): LodySessionActivityState {
    if (entry.pendingPermissions > 0) return 'requires_action';
    if (entry.activePromptCount > 0) return 'running';
    return 'idle';
  }

  private emitIfChanged(sessionId: string, entry: ActivityEntry): void {
    const state = this.computeState(entry);
    const backgroundTaskCount = entry.backgroundSubagents.size;
    if (
      entry.lastEmitted &&
      entry.lastEmitted.state === state &&
      entry.lastEmitted.backgroundTaskCount === backgroundTaskCount
    ) {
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

  beginPrompt(sessionId: string): void {
    const entry = this.ensure(sessionId);
    entry.activePromptCount += 1;
    this.emitIfChanged(sessionId, entry);
  }

  endPrompt(sessionId: string): void {
    const entry = this.ensure(sessionId);
    entry.activePromptCount = Math.max(0, entry.activePromptCount - 1);
    this.emitIfChanged(sessionId, entry);
  }

  incrementPermission(sessionId: string): void {
    const entry = this.ensure(sessionId);
    entry.pendingPermissions += 1;
    this.emitIfChanged(sessionId, entry);
  }

  decrementPermission(sessionId: string): void {
    const entry = this.ensure(sessionId);
    entry.pendingPermissions = Math.max(0, entry.pendingPermissions - 1);
    this.emitIfChanged(sessionId, entry);
  }

  setSubagentRunning(sessionId: string, childId: string, running: boolean): void {
    const entry = this.ensure(sessionId);
    if (running) {
      entry.backgroundSubagents.add(childId);
    } else {
      entry.backgroundSubagents.delete(childId);
    }
    this.emitIfChanged(sessionId, entry);
  }

  delete(sessionId: string): void {
    this.sessions.delete(sessionId);
  }
}
