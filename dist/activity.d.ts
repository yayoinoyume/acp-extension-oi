import { LODY_EXTENSION_METHODS, type LodySessionActivityUpdate } from 'acp-extension-core';
export type ActivitySender = (method: typeof LODY_EXTENSION_METHODS.sessionActivityUpdate, params: LodySessionActivityUpdate) => void;
export declare class ActivityTracker {
    private readonly send;
    private readonly sessions;
    constructor(send: ActivitySender);
    private ensure;
    private computeState;
    private emitIfChanged;
    beginPrompt(sessionId: string): void;
    endPrompt(sessionId: string): void;
    incrementPermission(sessionId: string): void;
    decrementPermission(sessionId: string): void;
    setSubagentRunning(sessionId: string, childId: string, running: boolean): void;
    delete(sessionId: string): void;
}
