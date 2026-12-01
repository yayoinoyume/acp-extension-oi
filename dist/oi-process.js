import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { EventEmitter } from 'node:events';
import { JSON_RPC_ERROR_CODES, RpcError, isRecord, } from './types.js';
export function resolveOiExecutable(explicitPath, env = process.env) {
    const candidate = explicitPath?.trim() || env['OI_PATH']?.trim();
    if (candidate) {
        try {
            accessSync(candidate, constants.X_OK);
        }
        catch {
            throw new Error(`Configured oi binary is not executable: "${candidate}". Install oi from https://oi.egoist.dev/install.sh (or set OI_PATH / --oi-path).`);
        }
        return candidate;
    }
    return 'oi';
}
function isProcessGroupAlive(pid) {
    if (process.platform === 'win32')
        return false;
    try {
        process.kill(-pid, 0);
        return true;
    }
    catch (err) {
        return err.code === 'EPERM';
    }
}
/**
 * Incremental O(N) JSON frame scanner for `oi rpc` stdout.
 * `oi`'s `_oi/checkpoint/export` emits pretty-printed multi-line JSON (src/checkpoint.zig:41-81),
 * so frames are delimited by balanced `{}`/`[]` depth (respecting JSON string escapes) rather than `\n`.
 */
export class JsonFrameScanner {
    buffer = '';
    scanIndex = 0;
    depth = 0;
    inString = false;
    escaped = false;
    push(chunk) {
        this.buffer += chunk;
        const frames = [];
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
                    if (nl === -1)
                        return frames;
                    const badLine = this.buffer.slice(0, nl).trim();
                    this.buffer = this.buffer.slice(nl + 1);
                    if (badLine.length > 0)
                        frames.push(badLine);
                    continue;
                }
            }
            let frameEnd = -1;
            for (let i = this.scanIndex; i < this.buffer.length; i += 1) {
                const c = this.buffer[i];
                if (this.inString) {
                    if (this.escaped) {
                        this.escaped = false;
                    }
                    else if (c === '\\') {
                        this.escaped = true;
                    }
                    else if (c === '"') {
                        this.inString = false;
                    }
                    continue;
                }
                if (c === '"') {
                    this.inString = true;
                }
                else if (c === '{' || c === '[') {
                    this.depth += 1;
                }
                else if (c === '}' || c === ']') {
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
    child = null;
    childPid;
    nextId = 1;
    pending = new Map();
    scanner = new JsonFrameScanner();
    closing = false;
    closed = false;
    graceMs;
    oiExecutable;
    oiArgs;
    spawnEnv;
    spawnCwd;
    constructor(options = {}) {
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
    start() {
        if (this.child)
            return;
        const isPosix = process.platform !== 'win32';
        const child = spawn(this.oiExecutable, this.oiArgs, {
            cwd: this.spawnCwd,
            env: this.spawnEnv,
            stdio: ['pipe', 'pipe', 'pipe'],
            detached: isPosix,
        });
        this.child = child;
        this.childPid = child.pid;
        child.stdin.on('error', (err) => {
            if (!this.closing) {
                const fatal = new Error(`oi rpc stdin error: ${err.message}`);
                this.failAllPending(fatal);
                this.emit('fatal', fatal);
            }
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => this.onStdoutData(chunk));
        child.stderr.on('data', (chunk) => {
            process.stderr.write(chunk);
        });
        child.on('error', (err) => {
            const message = err.code === 'ENOENT'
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
    onStdoutData(chunk) {
        for (const frame of this.scanner.push(chunk)) {
            this.handleLine(frame);
        }
    }
    handleLine(line) {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch (err) {
            const fatal = new Error(`Malformed JSON frame from oi rpc: ${err.message}`);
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
            this.emit('request', parsed);
        }
        else if (hasMethod) {
            this.emit('notification', parsed);
        }
        else if (hasId) {
            const idKey = String(parsed['id']);
            const entry = this.pending.get(idKey);
            if (!entry)
                return;
            this.pending.delete(idKey);
            if ('error' in parsed && isRecord(parsed['error'])) {
                const code = typeof parsed['error']['code'] === 'number'
                    ? parsed['error']['code']
                    : JSON_RPC_ERROR_CODES.INTERNAL_ERROR;
                const msg = typeof parsed['error']['message'] === 'string'
                    ? parsed['error']['message']
                    : 'Upstream oi rpc error';
                entry.reject(new RpcError(code, msg, parsed['error']['data']));
            }
            else {
                entry.resolve(parsed['result']);
            }
        }
    }
    writeFrame(frame) {
        if (!this.child || this.closed || !this.child.stdin.writable) {
            throw new RpcError(JSON_RPC_ERROR_CODES.INTERNAL_ERROR, 'oi rpc process is not writable');
        }
        this.child.stdin.write(`${JSON.stringify(frame)}\n`);
    }
    allocateCallId() {
        return `a-${this.nextId++}`;
    }
    call(method, params, explicitId) {
        const id = explicitId ?? this.allocateCallId();
        return new Promise((resolve, reject) => {
            try {
                this.pending.set(id, {
                    resolve: resolve,
                    reject,
                });
                const req = params !== undefined
                    ? { jsonrpc: '2.0', id, method, params }
                    : { jsonrpc: '2.0', id, method };
                this.writeFrame(req);
            }
            catch (err) {
                this.pending.delete(id);
                reject(err);
            }
        });
    }
    notify(method, params) {
        const msg = params !== undefined
            ? { jsonrpc: '2.0', method, params }
            : { jsonrpc: '2.0', method };
        this.writeFrame(msg);
    }
    replyResult(id, result) {
        const resp = { jsonrpc: '2.0', id, result };
        this.writeFrame(resp);
    }
    replyError(id, code, message, data) {
        const resp = {
            jsonrpc: '2.0',
            id,
            error: data !== undefined ? { code, message, data } : { code, message },
        };
        this.writeFrame(resp);
    }
    failAllPending(err) {
        for (const [, p] of this.pending) {
            p.reject(err);
        }
        this.pending.clear();
    }
    signalGroup(pid, signal) {
        try {
            if (process.platform !== 'win32') {
                process.kill(-pid, signal);
            }
            else {
                process.kill(pid, signal);
            }
        }
        catch {
            // Already exited
        }
    }
    forceKill() {
        this.closing = true;
        const pid = this.child?.pid ?? this.childPid;
        if (pid)
            this.signalGroup(pid, 'SIGKILL');
    }
    async close(forceImmediately = false) {
        this.closing = true;
        const child = this.child;
        const pid = child?.pid ?? this.childPid;
        if (forceImmediately) {
            if (pid)
                this.signalGroup(pid, 'SIGKILL');
            return;
        }
        const exited = new Promise((resolve) => {
            if (this.closed || !child)
                return resolve();
            child.once('exit', () => resolve());
        });
        if (child && !this.closed) {
            try {
                child.stdin.end();
            }
            catch {
                // Ignore broken pipe
            }
        }
        const waitGroupGone = async (timeoutMs) => {
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
                const leaderDone = await Promise.race([
                    exited.then(() => true),
                    new Promise((resolve) => setTimeout(() => resolve(false), 50)),
                ]);
                if (leaderDone && (!pid || !isProcessGroupAlive(pid))) {
                    return true;
                }
            }
            return this.closed && (!pid || !isProcessGroupAlive(pid));
        };
        if (await waitGroupGone(this.graceMs))
            return;
        if (pid)
            this.signalGroup(pid, 'SIGTERM');
        if (await waitGroupGone(1000))
            return;
        if (pid)
            this.signalGroup(pid, 'SIGKILL');
        await waitGroupGone(500);
    }
}
//# sourceMappingURL=oi-process.js.map