#!/usr/bin/env node
/**
 * Real `oi` binary contract test using `OI_MOCK_SCRIPT` and an isolated temp `--db`.
 * Zero API keys or network calls required.
 *
 * Usage:
 *   OI_PATH=/path/to/oi npm run contract
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const entry = process.argv[2] || path.join(root, 'dist/index.js');
const oiBin = process.argv[3] || process.env.OI_PATH || 'oi';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-extension-oi-contract-'));
const dbPath = path.join(tmpDir, 'oi.db');
const mockScriptPath = path.join(tmpDir, 'mock.jsonl');

fs.writeFileSync(
  mockScriptPath,
  [
    JSON.stringify({ text: 'Hello from real oi mock!' }),
    JSON.stringify({ agent: 'title', text: 'Contract test greeting' }),
    JSON.stringify({ text: 'Second turn reply' }),
  ].join('\n') + '\n'
);

const child = spawn(process.execPath, [entry, '--oi-path', oiBin, '--db', dbPath], {
  env: { ...process.env, OI_MOCK_SCRIPT: mockScriptPath },
  stdio: ['pipe', 'pipe', 'inherit'],
});

const rl = readline.createInterface({ input: child.stdout });
const pending = new Map();
const notifications = [];
let nextId = 1;

function rejectAll(err) {
  for (const { reject } of pending.values()) reject(err);
  pending.clear();
}

child.once('error', (err) => rejectAll(err));
child.once('exit', (code, signal) => {
  rejectAll(new Error(`adapter exited early (code=${code}, signal=${signal})`));
});

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (err) {
    rejectAll(err);
    return;
  }
  if (msg.method && msg.id !== undefined && msg.id !== null) {
    // Auto-allow any server request during contract run
    if (msg.method === 'session/request_permission') {
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId: 'allow' } },
        })}\n`
      );
    }
    return;
  }
  if (msg.method) {
    notifications.push(msg);
    return;
  }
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

try {
  const init = await call('initialize', {
    protocolVersion: 1,
    clientCapabilities: { _meta: { lody: { subagentEvents: { version: 1 } } } },
  });
  if (init.protocolVersion !== 1) throw new Error('Expected ACP v1');

  const sess = await call('session/new', { cwd: tmpDir, mcpServers: [] });
  const promptRes = await call('session/prompt', {
    sessionId: sess.sessionId,
    prompt: [{ type: 'text', text: 'hello contract' }],
  });
  if (promptRes.stopReason !== 'end_turn') {
    throw new Error(`Unexpected stopReason: ${promptRes.stopReason}`);
  }

  // Verify titleSource and usage_update were emitted
  const hasTitle = notifications.some(
    (n) =>
      n.method === 'session/update' &&
      n.params?.update?.sessionUpdate === 'session_info_update' &&
      n.params?.update?._meta?.lody?.titleSource
  );
  if (!hasTitle) throw new Error('Expected titleSource notification');

  const hasUsage = notifications.some(
    (n) => n.method === 'session/update' && n.params?.update?.sessionUpdate === 'usage_update'
  );
  if (!hasUsage) throw new Error('Expected usage_update notification');

  // Verify set_config_option (effort)
  const cfgRes = await call('session/set_config_option', {
    sessionId: sess.sessionId,
    configId: 'effort',
    value: 'low',
  });
  if (!Array.isArray(cfgRes.configOptions)) throw new Error('Expected configOptions');

  // Verify session/fork + second turn + history/read + load + resume
  const forked = await call('session/fork', { sessionId: sess.sessionId, cwd: tmpDir });
  if (!forked.sessionId || forked.sessionId === sess.sessionId) {
    throw new Error('Expected distinct forked sessionId');
  }

  await call('_lody/session/history/read', { sessionId: sess.sessionId });
  await call('session/load', { sessionId: sess.sessionId, cwd: tmpDir, mcpServers: [] });
  await call('session/resume', { sessionId: forked.sessionId, cwd: tmpDir });

  // Verify session/cancel notification does not break connection
  child.stdin.write(
    `${JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: sess.sessionId } })}\n`
  );
  await call('session/list', { cwd: tmpDir });

  child.stdin.end();
  const exitCode =
    child.exitCode !== null
      ? child.exitCode
      : await new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  if (exitCode !== 0) throw new Error(`Expected exit 0, got ${exitCode}`);

  console.log('contract: OK');
} finally {
  rl.close();
  if (child.exitCode === null && child.signalCode === null) {
    child.stdin.end();
    child.kill('SIGTERM');
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
