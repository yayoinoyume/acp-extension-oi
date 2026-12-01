/**
 * Lody-contract E2E test: real `oi` binary + (optional) real model.
 *
 * It speaks ACP v1 exactly as Lody's client does (client capabilities,
 * `@agentclientprotocol/sdk`), and validates every `session/update` against
 * Lody's own schema (`test/lody-schema.ts`, vendored from LodyAI/Lody).
 *
 * Opt-in, because it needs an installed `oi` plus working credentials:
 *
 *   OI_PATH=/path/to/oi \
 *   LODY_E2E_MODEL=<provider>/<model> \
 *   LODY_E2E_MODEL_2=<provider>/<model> \   # optional, for the model-switch check
 *   npx vitest run test/lody-contract.e2e.test.ts --testTimeout=200000
 *
 * `oi` must already have a provider configured for that model (e.g.
 * `oi secret set <provider>` or `api_key: {"env": "VAR"}` in
 * `~/.config/oi/config.json`). Without `LODY_E2E_MODEL` the suite is skipped,
 * so `npm test` stays offline and key-free.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import * as acp from '@agentclientprotocol/sdk';
import { isLodySubagentEvent } from 'acp-extension-core';
import { parseSessionNotification } from './lody-schema.js';

const OI = process.env.OI_PATH || 'oi';
const ENTRY = path.resolve('dist/index.js');
const MODEL = process.env.LODY_E2E_MODEL || '';
const MODEL2 = process.env.LODY_E2E_MODEL_2 || MODEL;
const KEEP_TMP = process.env.LODY_E2E_KEEP === '1';

type Notification = { method: string; params: any };
type Request = { id: any; method: string; params: any };

class Harness {
  readonly child: ReturnType<typeof spawn>;
  readonly notifications: Notification[] = [];
  readonly requests: Request[] = [];
  readonly violations: string[] = [];
  connection!: acp.ClientSideConnection;
  readonly tmp: string;

  constructor() {
    this.tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-lody-e2e-'));
    this.child = spawn(process.execPath, [ENTRY, '--oi-path', OI, '--db', path.join(this.tmp, 'oi.db')], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });
    this.child.stderr.on('data', (d) => {
      const s = d.toString();
      if (s.trim()) this.violations.push(`stderr: ${s.trim()}`);
    });
    const stream = acp.ndJsonStream(
      Writable.toWeb(this.child.stdin as any),
      Readable.toWeb(this.child.stdout as any)
    );
    this.connection = new acp.ClientSideConnection(
      () =>
        ({
          sessionUpdate: async (params: any) => {
            this.notifications.push({ method: 'session/update', params });
            try {
              parseSessionNotification(params);
            } catch (err: any) {
              this.violations.push(
                `Lody zSessionNotification rejected: ${err?.message}\n${JSON.stringify(params).slice(0, 500)}`
              );
            }
          },
          extNotification: async (method: string, params: any) => {
            this.notifications.push({ method, params });
            if (method === '_lody/subagents/event' && !isLodySubagentEvent(params)) {
              this.violations.push('invalid _lody/subagents/event payload');
            }
          },
          extMethod: async (method: string, params: any) => {
            this.requests.push({ id: 'ext', method, params });
            return {};
          },
          requestPermission: async (params: any) => {
            this.requests.push({ id: 'perm', method: 'session/request_permission', params });
            const allow =
              params.options.find((o: any) => o.kind === 'allow_once') ??
              params.options.find((o: any) => o.kind === 'allow_always');
            return {
              outcome: { outcome: 'selected', optionId: allow?.optionId ?? params.options[0].optionId },
            };
          },
        }) as any,
      stream
    );
  }

  updates(sessionId?: string) {
    return this.notifications
      .filter((n) => n.method === 'session/update')
      .map((n) => n.params)
      .filter((p) => (sessionId ? p.sessionId === sessionId : true));
  }

  lodyEvents(method: string) {
    return this.notifications.filter((n) => n.method === method).map((n) => n.params);
  }

  async close() {
    this.child.stdin.end();
    await new Promise((r) => setTimeout(r, 1500));
    if (!this.child.killed) this.child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    if (!KEEP_TMP) fs.rmSync(this.tmp, { recursive: true, force: true });
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

const lodyClientCapabilities = {
  terminal: true,
  plan: {},
  auth: { terminal: true },
  session: { configOptions: { boolean: {} } },
  fs: { readTextFile: true, writeTextFile: true },
  elicitation: { form: {} },
  _meta: {
    lody: {
      elicitation: { version: 1, answerNotes: true },
      subagentEvents: { version: 1 },
      promptSuggestions: { version: 1 },
    },
  },
} as any;

describe.skipIf(!MODEL)('oi ACP adapter under Lody client contract', () => {
  it('full lifecycle: new, prompt, titles, usage, config, fork, history, load, resume', async () => {
    const h = new Harness();
    try {
      const init = await h.connection.initialize({
        protocolVersion: 1,
        clientCapabilities: lodyClientCapabilities,
      });
      expect(init.protocolVersion).toBe(1);
      const caps: any = init.agentCapabilities;
      expect(caps.sessionCapabilities.fork).toBeTruthy();
      expect(caps._meta.lody.forkAtTurn.version).toBe(1);
      expect(caps._meta.lody.sessionTitle.version).toBe(1);
      expect(caps._meta.lody.usage.version).toBe(1);
      expect(caps._meta.lody.sessionHistory.version).toBe(1);
      expect(caps._meta.lody.sessionActivity.version).toBe(1);
      expect(caps._meta.lody.subagents.list).toBe(true);

      const created: any = await h.connection.newSession({
        cwd: h.tmp,
        mcpServers: [],
        _meta: {
          lody: {
            sessionConfig: {
              version: 1,
              modelId: MODEL,
              configOptionValues: { mode: 'auto', effort: 'low' },
            },
          },
        },
      } as any);
      const sid = created.sessionId;
      expect(sid).toBeTruthy();

      const modelOpt = created.configOptions.find((o: any) => o.id === 'model');
      expect(modelOpt.currentValue).toBe(MODEL);
      const providers = modelOpt.options.map((o: any) => o.group);
      expect(providers.length).toBeGreaterThan(0);
      expect(created.modes.currentModeId).toBe('auto');

      // ---- first turn ----
      const promptRes: any = await h.connection.prompt({
        sessionId: sid,
        prompt: [{ type: 'text', text: 'Reply with exactly: OK' }],
      });
      expect(promptRes.stopReason).toBe('end_turn');
      await sleep(2000);

      const up = h.updates(sid);
      expect(up.some((u) => u.update.sessionUpdate === 'agent_message_chunk')).toBe(true);
      const usage = up.find((u) => u.update.sessionUpdate === 'usage_update');
      expect(usage.update.size).toBeGreaterThan(0);

      const titles = up.filter(
        (u) => u.update.sessionUpdate === 'session_info_update' && typeof u.update.title === 'string'
      );
      expect(titles.length).toBeGreaterThan(0);
      expect(titles[0].update._meta.lody.titleSource).toBe('fallback');
      let generated: any;
      for (let i = 0; i < 30 && !generated; i += 1) {
        await sleep(1000);
        generated = h
          .updates(sid)
          .find(
            (u) =>
              u.update.sessionUpdate === 'session_info_update' &&
              u.update._meta?.lody?.titleSource === 'generated'
          );
      }
      // A title model may be unavailable; the fallback must still be tagged.
      if (generated) expect(generated.update._meta.lody.titleSource).toBe('generated');

      const turnMarker = h
        .updates(sid)
        .filter(
          (u) =>
            u.update.sessionUpdate === 'session_info_update' &&
            typeof u.update._meta?.lody?.turnId === 'string'
        )
        .pop();
      expect(turnMarker).toBeTruthy();
      const turnId = turnMarker.update._meta.lody.turnId as string;
      expect(turnId.startsWith('oi-event:')).toBe(true);

      const usageUpdates = h.lodyEvents('_lody/session/usage_update');
      expect(usageUpdates.length).toBeGreaterThan(0);
      const lastUsage: any = usageUpdates[usageUpdates.length - 1];
      expect(Object.keys(lastUsage.modelUsage)).toContain(MODEL);
      expect(lastUsage.usage.inputTokens).toBeGreaterThanOrEqual(0);
      expect(lastUsage.usage.outputTokens).toBeGreaterThan(0);

      const activity = h.lodyEvents('_lody/session/activity_update');
      expect(activity.some((a: any) => a.state === 'running')).toBe(true);
      expect(activity.some((a: any) => a.state === 'idle')).toBe(true);

      // ---- config switching ----
      const switched: any = await h.connection.setSessionConfigOption({
        sessionId: sid,
        configId: 'model',
        value: MODEL2,
      } as any);
      expect(switched.configOptions.find((o: any) => o.id === 'model').currentValue).toBe(MODEL2);
      const effortSet: any = await h.connection.setSessionConfigOption({
        sessionId: sid,
        configId: 'effort',
        value: 'high',
      } as any);
      expect(effortSet.configOptions.find((o: any) => o.id === 'effort').currentValue).toBe('high');

      // ---- fork at turn ----
      const forked: any = await h.connection.unstable_forkSession({
        sessionId: sid,
        cwd: h.tmp,
        mcpServers: [],
        _meta: { lody: { forkAtTurn: { version: 1, turnId } } },
      } as any);
      expect(forked.sessionId).toBeTruthy();
      expect(forked.sessionId).not.toBe(sid);

      const forkPrompt: any = await h.connection.prompt({
        sessionId: forked.sessionId,
        prompt: [{ type: 'text', text: 'Reply with exactly: FORKED' }],
      });
      expect(forkPrompt.stopReason).toBe('end_turn');
      await sleep(1000);
      expect(h.updates(forked.sessionId).some((u) => u.update.sessionUpdate === 'agent_message_chunk')).toBe(
        true
      );

      // ---- history read ----
      const before = h.updates(sid).length;
      await h.connection.request('_lody/session/history/read', { sessionId: sid } as any);
      await sleep(1000);
      const replayed = h.updates(sid).slice(before);
      expect(replayed.some((u) => u.update.sessionUpdate === 'agent_message_chunk')).toBe(true);
      expect(replayed.some((u) => u.update.sessionUpdate === 'user_message_chunk')).toBe(true);
      expect(replayed.some((u) => typeof u.update._meta?.lody?.turnId === 'string')).toBe(true);

      // ---- load (Lody's preferred resume path for oi) ----
      const beforeLoad = h.notifications.length;
      const loaded: any = await h.connection.loadSession({
        sessionId: forked.sessionId,
        cwd: h.tmp,
        mcpServers: [],
        _meta: { lody: { sessionConfig: { version: 1, modelId: MODEL } } },
      } as any);
      expect(loaded.configOptions.find((o: any) => o.id === 'model').currentValue).toBe(MODEL);
      await sleep(1000);
      const replay = h.notifications.slice(beforeLoad).filter((n) => n.method === 'session/update');
      expect(replay.some((n) => n.params.update.sessionUpdate === 'user_message_chunk')).toBe(true);
      expect(replay.some((n) => n.params.update.sessionUpdate === 'agent_message_chunk')).toBe(true);
      expect(
        replay.filter((n) => typeof n.params.update._meta?.lody?.turnId === 'string').length
      ).toBeGreaterThan(0);

      const loadedPrompt: any = await h.connection.prompt({
        sessionId: forked.sessionId,
        prompt: [{ type: 'text', text: 'Reply with exactly: LOADED' }],
      });
      expect(loadedPrompt.stopReason).toBe('end_turn');

      // ---- resume ----
      const resumed: any = await h.connection.resumeSession({
        sessionId: forked.sessionId,
        cwd: h.tmp,
        mcpServers: [],
        _meta: { lody: { sessionConfig: { version: 1, configOptionValues: { model: MODEL } } } },
      } as any);
      expect(resumed.configOptions.find((o: any) => o.id === 'model').currentValue).toBe(MODEL);

      expect(h.violations, h.violations.join('\n')).toEqual([]);
    } finally {
      await h.close();
    }
  }, 200_000);

  it('subagent stream under Lody contract', async () => {
    const h = new Harness();
    try {
      await h.connection.initialize({
        protocolVersion: 1,
        clientCapabilities: lodyClientCapabilities,
      });
      const created: any = await h.connection.newSession({
        cwd: h.tmp,
        mcpServers: [],
        _meta: {
          lody: {
            sessionConfig: { version: 1, modelId: MODEL, configOptionValues: { mode: 'auto', effort: 'low' } },
          },
        },
      } as any);
      const sid = created.sessionId;

      const res: any = await h.connection.prompt({
        sessionId: sid,
        prompt: [
          {
            type: 'text',
            text: 'Use the agent tool to spawn exactly one subagent. The subagent task: reply with the single word PONG. Then, in your own reply, state what the subagent answered.',
          },
        ],
      });
      expect(res.stopReason).toBe('end_turn');
      await sleep(3000);

      const events: any[] = h.lodyEvents('_lody/subagents/event');
      const snapshots = events.filter((e) => e.type === 'snapshot');
      const outputs = events.filter((e) => e.type === 'output');
      expect(snapshots.length).toBeGreaterThan(0);
      expect(snapshots.some((s) => s.snapshot.state === 'running')).toBe(true);
      expect(snapshots.some((s) => ['completed', 'failed', 'cancelled'].includes(s.snapshot.state))).toBe(true);
      expect(outputs.length).toBeGreaterThan(0);

      const list: any = await h.connection.request('_lody/subagents/list', { sessionId: sid } as any);
      expect(Array.isArray(list.tasks)).toBe(true);
      expect(list.tasks.length).toBeGreaterThan(0);

      const activity = h.lodyEvents('_lody/session/activity_update');
      expect(activity.some((a: any) => a.backgroundTaskCount > 0)).toBe(true);
      expect(h.violations, h.violations.join('\n')).toEqual([]);
    } finally {
      await h.close();
    }
  }, 200_000);

  it('root permission round-trip in ask mode', async () => {
    const h = new Harness();
    try {
      await h.connection.initialize({
        protocolVersion: 1,
        clientCapabilities: lodyClientCapabilities,
      });
      const created: any = await h.connection.newSession({
        cwd: h.tmp,
        mcpServers: [],
        _meta: {
          lody: {
            sessionConfig: { version: 1, modelId: MODEL, configOptionValues: { mode: 'ask', effort: 'low' } },
          },
        },
      } as any);
      expect(created.modes.currentModeId).toBe('ask');
      const sid = created.sessionId;

      const res: any = await h.connection.prompt({
        sessionId: sid,
        prompt: [
          {
            type: 'text',
            text: 'Create a file named hello.txt in the current working directory containing the single word OK. Then reply DONE.',
          },
        ],
      });
      expect(res.stopReason).toBe('end_turn');
      await sleep(1500);

      expect(h.requests.length).toBeGreaterThan(0);
      const request = h.requests[0];
      expect(request.method).toBe('session/request_permission');
      expect(request.params.sessionId).toBe(sid);
      expect(request.params.options.some((o: any) => o.kind === 'allow_once')).toBe(true);

      const up = h.updates(sid);
      expect(up.filter((u) => u.update.sessionUpdate === 'tool_call').length).toBeGreaterThan(0);
      expect(
        up.some((u) => u.update.sessionUpdate === 'tool_call_update' && u.update.status === 'completed')
      ).toBe(true);
      expect(h.lodyEvents('_lody/session/activity_update').some((a: any) => a.state === 'requires_action')).toBe(
        true
      );
      expect(h.violations, h.violations.join('\n')).toEqual([]);
    } finally {
      await h.close();
    }
  }, 200_000);
});
