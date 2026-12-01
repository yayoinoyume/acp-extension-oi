import { EventEmitter } from 'node:events';
import { type JsonRpcId } from './types.js';
export interface OiProcessOptions {
    oiPath?: string;
    oiArgs?: string[];
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    graceMs?: number;
}
export declare function resolveOiExecutable(explicitPath?: string, env?: NodeJS.ProcessEnv): string;
export declare class OiRpcProcess extends EventEmitter {
    private child;
    private childPid;
    private nextId;
    private readonly pending;
    private stdoutBuffer;
    private closing;
    private closed;
    private readonly graceMs;
    private readonly oiExecutable;
    private readonly oiArgs;
    private readonly spawnEnv;
    private readonly spawnCwd;
    constructor(options?: OiProcessOptions);
    start(): void;
    private onStdoutData;
    private handleLine;
    private writeFrame;
    allocateCallId(): string;
    call<T = unknown>(method: string, params?: unknown, explicitId?: string): Promise<T>;
    notify(method: string, params?: unknown): void;
    replyResult(id: JsonRpcId, result: unknown): void;
    replyError(id: JsonRpcId, code: number, message: string, data?: unknown): void;
    private failAllPending;
    private signalGroup;
    /**
     * Immediately sends SIGKILL to the child process group regardless of `closing` state.
     * Used when a second shutdown signal arrives during graceful teardown.
     */
    forceKill(): void;
    close(forceImmediately?: boolean): Promise<void>;
}
