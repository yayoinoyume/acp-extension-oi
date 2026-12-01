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
/**
 * Incremental O(N) JSON frame scanner for `oi rpc` stdout.
 * `oi`'s `_oi/checkpoint/export` emits pretty-printed multi-line JSON (src/checkpoint.zig:41-81),
 * so frames are delimited by balanced `{}`/`[]` depth (respecting JSON string escapes) rather than `\n`.
 */
export declare class JsonFrameScanner {
    private buffer;
    private scanIndex;
    private depth;
    private inString;
    private escaped;
    push(chunk: string): string[];
}
export declare class OiRpcProcess extends EventEmitter {
    private child;
    private childPid;
    private nextId;
    private readonly pending;
    private readonly scanner;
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
    forceKill(): void;
    close(forceImmediately?: boolean): Promise<void>;
}
