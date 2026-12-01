#!/usr/bin/env node
/**
 * Spawns the compiled `dist/index.js` binary against the deterministic fake oi rpc
 * fixture over real OS stdio pipes to verify framing, startup, prompt, and clean exit.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const entry = process.argv[2] || path.join(root, 'dist/index.js');
const fakeOi = path.join(root, 'test/fixtures/fake-oi-rpc.mjs');

const child = spawn(process.execPath, [entry, '--oi-path', fakeOi], {
  stdio: ['pipe', 'pipe', 'inherit'],
});

const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
let nextId = 1;

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && pending.has(String(msg.id))) {
    const { resolve, reject } = pending.get(String(msg.id));
    pending.delete(String(msg.id));
    if (msg.error) reject(new Error(JSON.stringify(msg.error)));
    else resolve(msg.result);
  }
});

function call(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(String(id), { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

const init = await call('initialize', {
  protocolVersion: 1,
  clientCapabilities: { _meta: { lody: { subagentEvents: { version: 1 } } } },
});
if (init.protocolVersion !== 1) throw new Error('Expected protocolVersion 1');

const sess = await call('session/new', { cwd: '/tmp', mcpServers: [] });
const res = await call('session/prompt', {
  sessionId: sess.sessionId,
  prompt: [{ type: 'text', text: 'smoke hello' }],
});
if (res.stopReason !== 'end_turn') throw new Error(`Unexpected stopReason: ${res.stopReason}`);

child.stdin.end();
const exitCode = await new Promise((resolve) => child.once('exit', (code) => resolve(code)));
if (exitCode !== 0) throw new Error(`Expected clean exit 0, got ${exitCode}`);

console.log('smoke: OK');
