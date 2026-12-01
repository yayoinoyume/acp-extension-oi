import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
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
    try {
      accessSync(candidate, constants.X_OK);
    } catch {
      throw new Error(
        `Configured oi binary is not executable: "${candidate}". Install oi from https://oi.egoist.dev/install.sh (or set OI_PATH / --oi-path).`
      );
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


function findJsonValueEnd(text: string): number {
  const first = text[0];
  if (first !== '{' && first !== '[') return text.indexOf('\n') + 1 || -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth += 1;
    else if (c === '}' || c === ']') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

export class OiRpcProcess extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private childPid: number | undefined;
  private nextId = 1;
  private readonly pending = new Map<string, PendingCall>();
  private stdoutBuffer = '';
  private closing = false;
  private closed = false;
  private readonly graceMs: number;
  private readonly oiExecutable: string;
  private readonly oiArgs: string[];
  private readonly spawnEnv: NodeJS.ProcessEnv;
  private readonly spawnCwd: string | undefined;

  constructor(options: OiProcessOptions = {}) {
    super();
    // Allow enough time for oi rpc's waitIdleAll / title.drain on EOF before SIGTERM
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
    this.stdoutBuffer += chunk;
    // Audit workaround: oi's `_oi/checkpoint/export` reply is pretty-printed
    // (multi-line JSON), so frames must be scanned by brace depth, not by newline.
    while (true) {
      const lead = this.stdoutBuffer.search(/\S/);
      if (lead === -1) {
        this.stdoutBuffer = '';
        return;
      }
      if (lead > 0) this.stdoutBuffer = this.stdoutBuffer.slice(lead);
      const end = findJsonValueEnd(this.stdoutBuffer);
      if (end === -1) return;
      const frame = this.stdoutBuffer.slice(0, end);
      this.stdoutBuffer = this.stdoutBuffer.slice(end);
      if (frame.length > 0) this.handleLine(frame);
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

  /**
   * Immediately sends SIGKILL to the child process group regardless of `closing` state.
   * Used when a second shutdown signal arrives during graceful teardown.
   */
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
      child.once('exit', () => resolve());
    });

    if (child && !this.closed) {
      try {
        child.stdin.end();
      } catch {
        // Ignore broken pipe
      }
    }

    const waitGroupGone = async (timeoutMs: number): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const leaderDone = await Promise.race([
          exited.then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 50)),
        ]);
        if (leaderDone && (!pid || !isProcessGroupAlive(pid))) {
          return true;
        }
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
