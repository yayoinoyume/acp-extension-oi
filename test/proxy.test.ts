import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { LODY_EXTENSION_METHODS, isLodySubagentEvent } from 'acp-extension-core';
import { isMainEntrypoint, parseCliArgs } from '../src/index.js';
import { OiAcpProxy } from '../src/proxy.js';
import { parseSessionNotification } from './lody-schema.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FAKE_OI = path.resolve(__dirname, 'fixtures/fake-oi-rpc.mjs');

class TestHarness {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly proxy: OiAcpProxy;
  readonly notifications: Array<{ method: string; params: any }> = [];
  readonly requests: Array<{ id: any; method: string; params: any }> = [];
  autoApprove = true;
  private readonly pending = new Map<string, { resolve: (v: any) => void; reject: (e: any) => void }>();
  private nextId = 1;
  private buf = '';

  constructor() {
    this.proxy = new OiAcpProxy({
      oiPath: FAKE_OI,
      env: { ...process.env, OI_DB: '/tmp/custom-inherited.db' },
      input: this.input,
      output: this.output,
      onFatal: (err) => {
        for (const p of this.pending.values()) p.reject(err);
      },
    });

    this.output.setEncoding('utf8');
    this.output.on('data', (chunk: string) => {
      this.buf += chunk;
      let idx = this.buf.indexOf('\n');
      while (idx !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (line) this.onMessage(JSON.parse(line));
        idx = this.buf.indexOf('\n');
      }
    });

    this.proxy.start();
  }

  private onMessage(msg: any): void {
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      this.requests.push(msg);
      if (msg.method === 'session/request_permission' && this.autoApprove) {
        this.send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId: 'allow' } },
        });
      }
      return;
    }
    if (msg.method) {
      this.notifications.push({ method: msg.method, params: msg.params });
      return;
    }
    const p = this.pending.get(String(msg.id));
    if (!p) return;
    this.pending.delete(String(msg.id));
    if (msg.error) p.reject(msg.error);
    else p.resolve(msg.result);
  }

  send(obj: unknown): void {
    this.input.write(`${JSON.stringify(obj)}\n`);
  }

  call<T = any>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(String(id), { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async close(): Promise<void> {
    this.input.end();
    await this.proxy.shutdown(false, false);
  }
}

describe('OiAcpProxy end-to-end regressions', () => {
  it('resolves symlinked bin entrypoints and supports --flag=value CLI args', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-symlink-test-'));
    try {
      const target = path.join(tmp, 'real.js');
      const link = path.join(tmp, 'bin-link');
      fs.writeFileSync(target, '');
      fs.symlinkSync(target, link);
      expect(isMainEntrypoint(link, pathToFileURL(target).href)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    expect(parseCliArgs(['--db=/tmp/a.db', '--sandbox=on']).oiArgs).toEqual([
      '--db',
      '/tmp/a.db',
      '--sandbox',
      'on',
    ]);
    expect(() => parseCliArgs(['--oi-path='])).toThrow();
  });

  it('handles initialize, sessionConfig, titles, disjoint usage, subagent permission meta, double fork, $/cancel_request, and warning notices', async () => {
    const h = new TestHarness();
    try {
      const init = await h.call('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          session: { notices: {} },
          _meta: { lody: { subagentEvents: { version: 1 } } },
        },
      });
      expect(init.protocolVersion).toBe(1);

      const created = await h.call('session/new', {
        cwd: '/tmp/project',
        mcpServers: [],
        _meta: {
          lody: {
            sessionConfig: {
              version: 1,
              modelId: 'openai/gpt-6.2-sol',
              configOptionValues: { mode: 'ask', effort: 'max', fast: true },
              futureOptionalField: 'ignored-forward-compat',
            },
          },
        },
      });
      const sid = created.sessionId;
      expect(sid).toBeTruthy();
      expect(created._meta?.lody?.modelReasoningEfforts).toBeUndefined();
      expect(created._meta?.lody?.modelCapabilities?.sourceVersion).toBeUndefined();

      // Prompt with subagent + child permission request
      const promptRes = await h.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'trigger-subagent child-perm hello' }],
      });
      expect(promptRes.stopReason).toBe('end_turn');

      // Verify child permission preserved real tool name/title/rawInput AND attached _meta.lody.subagentRunId
      const childPermReq = h.requests.find((r) => r.method === 'session/request_permission');
      expect(childPermReq?.params.sessionId).toBe(sid);
      expect(childPermReq?.params.toolCall.name).toBe('bash');
      expect(childPermReq?.params.toolCall.rawInput).toEqual({ command: 'rm -rf /tmp/demo', cwd: '/tmp' });
      expect(childPermReq?.params._meta?.lody?.subagentRunId).toBeTruthy();
      expect(childPermReq?.params._meta?.lody?.subagentToolCallId).toBe('tc_child_write');

      // Verify disjoint inputTokens (160 inclusive - 30 cache_read - 10 cache_write = 120)
      const usageEvents = h.notifications.filter((n) => n.method === LODY_EXTENSION_METHODS.sessionUsageUpdate);
      expect(usageEvents.length).toBeGreaterThanOrEqual(1);
      expect(usageEvents[0]!.params.usage.inputTokens).toBe(120);
      expect(usageEvents[0]!.params.usage.cacheReadInputTokens).toBe(30);
      expect(usageEvents[0]!.params.modelUsage['openai/gpt-6.2-sol']).toBeTruthy();

      // Verify subagent events pass Core validator and do not leak childSid
      const subEvents = h.notifications.filter((n) => n.method === LODY_EXTENSION_METHODS.subagentEvent);
      expect(subEvents.length).toBeGreaterThanOrEqual(3);
      for (const ev of subEvents) {
        expect(isLodySubagentEvent(ev.params)).toBe(true);
        expect(ev.params.runId).not.toMatch(/^s_child_/);
      }

      // Verify warning notice preserves 'warning' level via schema-valid session_info_update
      await h.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'trigger-warning' }],
      });
      const warnNotice = h.notifications.find(
        (n) =>
          n.method === 'session/update' &&
          n.params.update?.sessionUpdate === 'session_info_update' &&
          n.params.update?._meta?.lody?.notice?.level === 'warning'
      );
      expect(warnNotice).toBeTruthy();

      // Verify upstream $/cancel_request maps requestId back to downstreamId AND decrements requires_action
      h.autoApprove = false;
      const beforePerms = h.requests.length;
      const withdrawRes = await h.call('session/prompt', {
        sessionId: sid,
        prompt: [{ type: 'text', text: 'withdraw-perm' }],
      });
      expect(withdrawRes.stopReason).toBe('cancelled');
      const withdrawnPermReq = h.requests[beforePerms]!;
      const cancelNotif = h.notifications.find(
        (n) => n.method === '$/cancel_request' && n.params?.requestId === withdrawnPermReq.id
      );
      expect(cancelNotif).toBeTruthy();
      expect(
        h.notifications.filter((n) => n.method === LODY_EXTENSION_METHODS.sessionActivityUpdate)
      ).toHaveLength(0);
      h.autoApprove = true;

      // Verify fork validates absolute cwd and maps unknown session to -32002
      await expect(
        h.call('session/fork', { sessionId: sid, cwd: 'relative/path' })
      ).rejects.toMatchObject({ code: -32602 });
      await expect(
        h.call('session/fork', { sessionId: 's_does_not_exist', cwd: '/tmp/fork-missing' })
      ).rejects.toMatchObject({ code: -32002 });

      // Verify double fork succeeds under strict SQLite FK + ORDER BY id enforcement
      const forked1 = await h.call('session/fork', { sessionId: sid, cwd: '/tmp/fork-1' });
      const forked2 = await h.call('session/fork', { sessionId: forked1.sessionId, cwd: '/tmp/fork-2' });
      expect(forked2.sessionId).not.toBe(forked1.sessionId);

      // Verify session/load attaches per-turn _meta.lody.turnId to EVERY historical assistant turn
      const beforeLoad = h.notifications.length;
      await h.call('session/load', { sessionId: sid, cwd: '/tmp/project', mcpServers: [] });
      const loadedTurnIds = h.notifications
        .slice(beforeLoad)
        .filter((n) => n.method === 'session/update' && n.params.update?._meta?.lody?.turnId)
        .map((n) => n.params.update._meta.lody.turnId);
      expect(loadedTurnIds.length).toBeGreaterThanOrEqual(2);

      // Verify authenticate is rejected cleanly with -32600 (terminal auth only)
      await expect(h.call('authenticate', { methodId: 'oi-setup' })).rejects.toMatchObject({
        code: -32600,
      });

      // Verify unknown internal _oi/* methods are NOT blindly exposed downstream
      await expect(h.call('_oi/debug_env', {})).rejects.toMatchObject({ code: -32601 });

      // Verify parent tool_call_update carries _meta.lody.task (subagents.lifecycle)
      const taskUpdates = h.notifications.filter(
        (n) => n.method === 'session/update' && n.params.update?._meta?.lody?.task?.kind === 'subagent'
      );
      expect(taskUpdates.length).toBeGreaterThanOrEqual(2);

      // Validate EVERY emitted session/update against Lody's real zSessionNotification schema (zero exceptions)
      const sessionUpdates = h.notifications.filter((n) => n.method === 'session/update');
      expect(sessionUpdates.length).toBeGreaterThan(0);
      for (const notif of sessionUpdates) {
        expect(() => parseSessionNotification(notif.params)).not.toThrow();
      }

      // Verify cross-session _lody/subagents/cancel is rejected with -32002
      const subList = await h.call(LODY_EXTENSION_METHODS.subagentsList, { sessionId: sid });
      await expect(
        h.call(LODY_EXTENSION_METHODS.subagentsCancel, {
          sessionId: forked1.sessionId,
          taskId: subList.tasks[0].taskId,
        })
      ).rejects.toMatchObject({ code: -32002 });
    } finally {
      await h.close();
    }
  });
});
