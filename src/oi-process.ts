import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import {
  JSON_RPC_ERROR_CODES,
  RpcError,
  isRecord,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from './types.js';

export interface OiProcessOptions {
  oiPath?: string;
  oiArgs?: string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  graceMs?: number;
}

interface PendingCall {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

export function resolveOiExecutable(explicitPath?: string, env: NodeJS.ProcessEnv = process.env): string {
  const candidate = explicitPath?.trim() || env['OI_PATH']?.trim();
  if (candidate) {
    // Allow bare command names (e.g. OI_PATH=oi) to resolve via PATH; validate explicit paths strictly.
    if (candidate.includes('/') || candidate.includes('\\')) {
      try {
        const st = statSync(candidate);
        if (!st.isFile()) {
          throw new Error("not a regular file");
        }
        accessSync(candidate, constants.X_OK);
      } catch {
        throw new Error(
          `Configured oi binary is not executable: "${candidate}". Install oi from https://oi.egoist.dev/install.sh (or set OI_PATH / --oi-path).`
        );
      }
    }
    return candidate;
  }
  return 'oi';
}

function isProcessGroupAlive(pid: number): boolean {
  if (process.platform === 'win32') return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Incremental O(N) JSON frame scanner for `oi rpc` stdout.
 * `oi`'s `_oi/checkpoint/export` emits pretty-printed multi-line JSON (src/checkpoint.zig:41-81),
 * so frames are delimited by balanced `{}`/`[]` depth (respecting JSON string escapes) rather than `\n`.
 */
export class JsonFrameScanner {
  private buffer = '';
  private scanIndex = 0;
  private depth = 0;
  private inString = false;
  private escaped = false;

  push(chunk: string): string[] {
    this.buffer += chunk;
    const frames: string[] = [];

    while (true) {
      if (this.depth === 0 && this.scanIndex === 0) {
        const lead = this.buffer.search(/\S/);
        if (lead === -1) {
          this.buffer = '';
          return frames;
        }
        if (lead > 0) {
          this.buffer = this.buffer.slice(lead);
        }
        const first = this.buffer[0];
        if (first !== '{' && first !== '[') {
          const nl = this.buffer.indexOf('\n');
          if (nl === -1) return frames;
          const badLine = this.buffer.slice(0, nl).trim();
          this.buffer = this.buffer.slice(nl + 1);
          if (badLine.length > 0) frames.push(badLine);
          continue;
        }
      }

      let frameEnd = -1;
      for (let i = this.scanIndex; i < this.buffer.length; i += 1) {
        const c = this.buffer[i];
        if (this.inString) {
          if (this.escaped) {
            this.escaped = false;
          } else if (c === '\\') {
            this.escaped = true;
          } else if (c === '"') {
            this.inString = false;
          }
          continue;
        }
        if (c === '"') {
          this.inString = true;
        } else if (c === '{' || c === '[') {
          this.depth += 1;
        } else if (c === '}' || c === ']') {
          this.depth -= 1;
          if (this.depth === 0) {
            frameEnd = i + 1;
            break;
          }
        }
      }

      if (frameEnd === -1) {
        this.scanIndex = this.buffer.length;
        return frames;
      }

      frames.push(this.buffer.slice(0, frameEnd));
      this.buffer = this.buffer.slice(frameEnd);
      this.scanIndex = 0;
      this.depth = 0;
      this.inString = false;
      this.escaped = false;
    }
  }
}

export class OiRpcProcess extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private childPid: number | undefined;
  private nextId = 1;
  private readonly pending = new Map<string, PendingCall>();
  private readonly scanner = new JsonFrameScanner();
  private closing = false;
  private closed = false;
  private readonly graceMs: number;
  private readonly oiExecutable: string;
  private readonly oiArgs: string[];
  private readonly spawnEnv: NodeJS.ProcessEnv;
  private readonly spawnCwd: string | undefined;

  constructor(options: OiProcessOptions = {}) {
    super();
    this.graceMs = options.graceMs ?? 2500;
    this.oiExecutable = resolveOiExecutable(options.oiPath, options.env);
    this.oiArgs = ['rpc', ...(options.oiArgs ?? [])];
    this.spawnCwd = options.cwd;
    this.spawnEnv = {
      ...(options.env ?? process.env),
      OI_NO_UPDATE: '1',
    };
  }

  start(): void {
    if (this.child) return;
    const isPosix = process.platform !== 'win32';
    const child = spawn(this.oiExecutable, this.oiArgs, {
      cwd: this.spawnCwd,
      env: this.spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: isPosix,
    });
    this.child = child;
    this.childPid = child.pid;

    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (!this.closing) {
        const fatal = new Error(`oi rpc stdin error: ${err.message}`);
        this.failAllPending(fatal);
        this.emit('fatal', fatal);
      }
    });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdoutData(chunk));

    child.stderr.on('data', (chunk: Buffer) => {
      process.stderr.write(chunk);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      this.closed = true;
      this.child = null;
      const message =
        err.code === 'ENOENT'
          ? `Could not find "${this.oiExecutable}" on PATH. Install oi via https://oi.egoist.dev/install.sh or set OI_PATH.`
          : `Failed to start oi rpc: ${err.message}`;
      this.failAllPending(new Error(message));
      this.emit('fatal', new Error(message));
    });

    child.on('exit', (code, signal) => {
      this.closed = true;
      this.child = null;
      const reason = `oi rpc exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
      this.failAllPending(new Error(reason));
      if (!this.closing) {
        this.emit('unexpectedExit', { code, signal, message: reason });
      }
      this.emit('exit', { code, signal });
    });
  }

  private onStdoutData(chunk: string): void {
    for (const frame of this.scanner.push(chunk)) {
      this.handleLine(frame);
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const fatal = new Error(`Malformed JSON frame from oi rpc: ${(err as Error).message}`);
      this.failAllPending(fatal);
      this.emit('fatal', fatal);
      return;
    }

    if (!isRecord(parsed) || parsed['jsonrpc'] !== '2.0') {
      const fatal = new Error('Invalid JSON-RPC 2.0 envelope from oi rpc');
      this.failAllPending(fatal);
      this.emit('fatal', fatal);
      return;
    }

    const hasMethod = typeof parsed['method'] === 'string' && parsed['method'].length > 0;
    const hasId = parsed['id'] !== undefined && parsed['id'] !== null;

    if (hasMethod && hasId) {
      this.emit('request', parsed as unknown as JsonRpcRequest);
    } else if (hasMethod) {
      this.emit('notification', parsed as unknown as JsonRpcNotification);
    } else if (hasId) {
      const idKey = String(parsed['id']);
      const entry = this.pending.get(idKey);
      if (!entry) return;
      this.pending.delete(idKey);
      if ('error' in parsed && isRecord(parsed['error'])) {
        const code =
          typeof parsed['error']['code'] === 'number'
            ? parsed['error']['code']
            : JSON_RPC_ERROR_CODES.INTERNAL_ERROR;
        const msg =
          typeof parsed['error']['message'] === 'string'
            ? parsed['error']['message']
            : 'Upstream oi rpc error';
        entry.reject(new RpcError(code, msg, parsed['error']['data']));
      } else {
        entry.resolve(parsed['result']);
      }
    }
  }

  private writeFrame(frame: object): void {
    if (!this.child || this.closed || !this.child.stdin.writable) {
      throw new RpcError(JSON_RPC_ERROR_CODES.INTERNAL_ERROR, 'oi rpc process is not writable');
    }
    this.child.stdin.write(`${JSON.stringify(frame)}\n`);
  }

  allocateCallId(): string {
    return `a-${this.nextId++}`;
  }

  call<T = unknown>(method: string, params?: unknown, explicitId?: string): Promise<T> {
    const id = explicitId ?? this.allocateCallId();
    return new Promise<T>((resolve, reject) => {
      try {
        this.pending.set(id, {
          resolve: resolve as (v: unknown) => void,
          reject,
        });
        const req: JsonRpcRequest =
          params !== undefined
            ? { jsonrpc: '2.0', id, method, params }
            : { jsonrpc: '2.0', id, method };
        this.writeFrame(req);
      } catch (err) {
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params?: unknown): void {
    const msg: JsonRpcNotification =
      params !== undefined
        ? { jsonrpc: '2.0', method, params }
        : { jsonrpc: '2.0', method };
    this.writeFrame(msg);
  }

  replyResult(id: JsonRpcId, result: unknown): void {
    const resp: JsonRpcResponse = { jsonrpc: '2.0', id, result };
    this.writeFrame(resp);
  }

  replyError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    const resp: JsonRpcResponse = {
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    };
    this.writeFrame(resp);
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      p.reject(err);
    }
    this.pending.clear();
  }

  private signalGroup(pid: number, signal: NodeJS.Signals): void {
    try {
      if (process.platform !== 'win32') {
        process.kill(-pid, signal);
      } else {
        process.kill(pid, signal);
      }
    } catch {
      // Already exited
    }
  }

  forceKill(): void {
    this.closing = true;
    const pid = this.child?.pid ?? this.childPid;
    if (pid) this.signalGroup(pid, 'SIGKILL');
  }

  async close(forceImmediately = false): Promise<void> {
    this.closing = true;
    const child = this.child;
    const pid = child?.pid ?? this.childPid;

    if (forceImmediately) {
      if (pid) this.signalGroup(pid, 'SIGKILL');
      return;
    }

    const exited = new Promise<void>((resolve) => {
      if (this.closed || !child) return resolve();
      const done = () => {
        child.off('exit', done);
        child.off('error', done);
        resolve();
      };
      child.once('exit', done);
      child.once('error', done);
    });

    if (child && !this.closed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore broken pipe
      }
    }

    const waitLeaderOrTimeout = (ms: number): Promise<boolean> =>
      new Promise<boolean>((resolve) => {
        if (this.closed || !child) return resolve(true);
        const timer = setTimeout(() => resolve(false), ms);
        void exited.then(() => {
          clearTimeout(timer);
          resolve(true);
        });
      });

    const waitGroupGone = async (timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      if (!this.closed) {
        const remaining = Math.max(0, deadline - Date.now());
        const leaderExited = await waitLeaderOrTimeout(remaining);
        if (!leaderExited) return false;
      }
      while (pid && isProcessGroupAlive(pid) && Date.now() < deadline) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
      return this.closed && (!pid || !isProcessGroupAlive(pid));
    };

    if (await waitGroupGone(this.graceMs)) return;
    if (pid) this.signalGroup(pid, 'SIGTERM');
    if (await waitGroupGone(1000)) return;
    if (pid) this.signalGroup(pid, 'SIGKILL');
    await waitGroupGone(500);
  }
}
