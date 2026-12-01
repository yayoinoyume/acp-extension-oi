#!/usr/bin/env node
/**
 * Faithful fake `oi rpc` binary (ACP v1 + _oi/*) mirroring real egoist/oi semantics:
 * - Enforces OI_NO_UPDATE=1
 * - Enforces SQLite PRIMARY KEY on events.id AND FOREIGN KEY on events.parent_id
 * - Exports events ordered by `ORDER BY id` (catching non-monotonic ID bugs on 2nd fork!)
 * - Writes INCLUSIVE `input_tokens` (including cache_read + cache_write) and `payload.src`
 * - Sends child `tool_call(status: "pending")` with command/diff BEFORE `session/request_permission`
 * - Supports `$/cancel_request` withdrawal (upstream -> downstream) and held-prompt cancel (downstream -> upstream)
 */
import readline from 'node:readline';

const sessions = new Map();
let nextSess = 1;
let nextEv = 1;
let currentMode = 'auto';
let clientSubagents = false;
let clientNotices = false;

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function makeConfigOptions(sess) {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: sess.model,
      options: [{ value: sess.model, name: sess.model }],
    },
    {
      id: 'mode',
      name: 'Permissions',
      category: 'mode',
      type: 'select',
      currentValue: currentMode,
      options: [
        { value: 'ask', name: 'Ask' },
        { value: 'auto', name: 'Auto' },
        { value: 'yolo', name: 'Yolo' },
        { value: 'read-only', name: 'Read-only' },
      ],
    },
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: sess.effort,
      options: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map((v) => ({
        value: v,
        name: v,
      })),
    },
    {
      id: 'fast',
      name: 'Fast mode',
      category: 'speed',
      type: 'select',
      currentValue: sess.fast ? 'on' : 'off',
      options: [
        { value: 'off', name: 'Off' },
        { value: 'on', name: 'On' },
      ],
    },
  ];
}

function makeModes() {
  return {
    currentModeId: currentMode,
    availableModes: [
      { id: 'ask', name: 'Ask' },
      { id: 'auto', name: 'Auto' },
      { id: 'yolo', name: 'Yolo' },
      { id: 'read-only', name: 'Read-only' },
    ],
  };
}

const pendingPermissions = new Map();
const heldPrompts = new Map();
let nextPerm = 1;

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  if (!msg.method && msg.id && pendingPermissions.has(String(msg.id))) {
    const resolve = pendingPermissions.get(String(msg.id));
    pendingPermissions.delete(String(msg.id));
    resolve(msg.result);
    return;
  }

  const { id, method, params = {} } = msg;

  if (method === 'initialize') {
    if (process.env.OI_NO_UPDATE !== '1') {
      send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'OI_NO_UPDATE=1 was not set' } });
      return;
    }
    const caps = params.clientCapabilities ?? {};
    clientSubagents = Boolean(caps.subagents);
    clientNotices = Boolean(caps.session?.notices);
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: false },
          sessionCapabilities: { list: {}, resume: {}, close: {} },
        },
        authMethods: [],
        agentInfo: { name: 'oi', title: 'oi', version: '0.9.0-test' },
      },
    });
    return;
  }

  if (method === '_oi/debug_env') {
    send({ jsonrpc: '2.0', id, result: { OI_DB: process.env.OI_DB ?? null, OI_NO_UPDATE: process.env.OI_NO_UPDATE ?? null } });
    return;
  }

  if (method === 'authenticate') {
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === '_oi/models') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        current: 'anthropic/claude-opus-5-5',
        models: [
          { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', api: 'anthropic', context: 200000 },
          { modelId: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', api: 'responses', context: 256000 },
          { modelId: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', api: 'completions', context: 128000 },
        ],
      },
    });
    return;
  }

  if (method === 'session/new') {
    const sid = `s_${String(nextSess++).padStart(6, '0')}`;
    const sess = {
      id: sid,
      cwd: params.cwd || '/tmp',
      model: 'anthropic/claude-opus-5-5',
      effort: 'high',
      fast: false,
      title: '',
      head: '',
      events: [],
      children: [],
    };
    sessions.set(sid, sess);
    send({
      jsonrpc: '2.0',
      id,
      result: { sessionId: sid, configOptions: makeConfigOptions(sess), modes: makeModes() },
    });
    return;
  }

  if (method === 'session/list') {
    const list = Array.from(sessions.values())
      .sort((a, b) => b.id.localeCompare(a.id))
      .map((s) => ({
        sessionId: s.id,
        cwd: s.cwd,
        title: s.title,
        updatedAt: '2026-12-01T00:00:00Z',
      }));
    send({ jsonrpc: '2.0', id, result: { sessions: list } });
    return;
  }

  if (method === 'session/resume' || method === 'session/load') {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'unknown session' } });
      return;
    }
    if (method === 'session/load') {
      for (const ev of sess.events) {
        if (ev.kind === 'user') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sess.id,
              update: {
                sessionUpdate: 'user_message_chunk',
                messageId: ev.id,
                content: { type: 'text', text: ev.payload.text },
              },
            },
          });
        } else if (ev.kind === 'assistant') {
          const textBlk = (ev.payload.content || []).find((b) => b.type === 'text');
          if (textBlk) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sess.id,
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  messageId: ev.id,
                  content: { type: 'text', text: textBlk.text },
                },
              },
            });
          }
        }
      }
    }
    send({
      jsonrpc: '2.0',
      id,
      result: { configOptions: makeConfigOptions(sess), modes: makeModes() },
    });
    return;
  }

  if (method === 'session/close') {
    sessions.delete(params.sessionId);
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'session/set_config_option') {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'unknown session' } });
      return;
    }
    if (params.configId === 'model') {
      if (params.value === 'bad/unknown') {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown model' } });
        return;
      }
      sess.model = params.value;
    } else if (params.configId === 'mode') {
      currentMode = params.value;
    } else if (params.configId === 'effort') {
      sess.effort = params.value;
    } else if (params.configId === 'fast') {
      sess.fast = params.value === 'on';
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'unknown configId' } });
      return;
    }
    send({ jsonrpc: '2.0', id, result: { configOptions: makeConfigOptions(sess) } });
    return;
  }

  if (method === 'session/set_mode') {
    currentMode = params.modeId;
    send({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === '_oi/checkpoint/export') {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'no such session' } });
      return;
    }
    // Mirror Store.allEvents ORDER BY id
    const sortedEvents = [...sess.events].sort((a, b) => a.id.localeCompare(b.id));
    // Mirror real egoist/oi src/checkpoint.zig:41-81 which emits multi-line pretty-printed JSON
    const pretty = JSON.stringify(
      {
        jsonrpc: '2.0',
        id,
        result: {
          format: 'oi-checkpoint',
          version: 3,
          session: {
            id: sess.id,
            cwd: sess.cwd,
            head: sess.head,
            title: sess.title,
            created_ns: 1795996800000000000,
            parent_session: '',
            spawn_event: '',
            agent: '',
          },
          events: sortedEvents,
          children: sess.children,
          blobs: {},
        },
      },
      null,
      2
    );
    process.stdout.write(pretty + '\n');
    return;
  }

  if (method === '_oi/checkpoint/import') {
    const cp = params.checkpoint;
    if (!cp?.session?.id) {
      send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid checkpoint' } });
      return;
    }
    const allKnownEventIds = new Set();
    for (const s of sessions.values()) {
      for (const e of s.events) allKnownEventIds.add(e.id);
      for (const c of s.children || []) {
        for (const e of c.events || []) allKnownEventIds.add(e.id);
      }
    }
    // Enforce PRIMARY KEY + FOREIGN KEY in insertion order just like SQLite
    for (const e of cp.events ?? []) {
      if (allKnownEventIds.has(e.id)) {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: `UNIQUE constraint failed: events.id (${e.id})` } });
        return;
      }
      if (e.parent_id && !allKnownEventIds.has(e.parent_id)) {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: `FOREIGN KEY constraint failed: parent_id (${e.parent_id})` } });
        return;
      }
      allKnownEventIds.add(e.id);
    }
    sessions.set(cp.session.id, {
      id: cp.session.id,
      cwd: params.cwd || cp.session.cwd,
      model: 'anthropic/claude-opus-5-5',
      effort: 'high',
      fast: false,
      title: cp.session.title || '',
      head: cp.session.head || '',
      events: cp.events || [],
      children: cp.children || [],
    });
    send({ jsonrpc: '2.0', id, result: { sessionId: cp.session.id } });
    return;
  }

  if (method === '$/cancel_request') {
    const reqKey = String(params.requestId);
    if (heldPrompts.has(reqKey)) {
      heldPrompts.delete(reqKey);
      send({ jsonrpc: '2.0', id: params.requestId, error: { code: -32800, message: 'request cancelled' } });
    }
    return;
  }

  if (method === 'session/prompt') {
    const sess = sessions.get(params.sessionId);
    if (!sess) {
      send({ jsonrpc: '2.0', id, error: { code: -32002, message: 'unknown session' } });
      return;
    }
    const text = (params.prompt || [])
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n\n');

    if (text.includes('hold-forever')) {
      heldPrompts.set(String(id), sess.id);
      return;
    }

    const userEv = {
      id: `e_${String(nextEv++).padStart(6, '0')}`,
      parent_id: sess.head,
      ts_ns: Date.now() * 1e6,
      kind: 'user',
      plugin_id: '',
      tokens_in: 0,
      tokens_out: 0,
      tainted: false,
      payload: { text },
    };
    sess.events.push(userEv);
    sess.head = userEv.id;

    if (sess.events.length === 1) {
      const placeholder = text.split('\n')[0].trim().slice(0, 80);
      sess.title = placeholder;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'session_info_update', title: placeholder },
        },
      });
      sess.title = 'Refactored concise title';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'session_info_update', title: sess.title },
        },
      });
    }

    if (text.includes('withdraw-perm')) {
      const permReqId = `oi-${nextPerm++}`;
      pendingPermissions.set(permReqId, () => undefined);
      send({
        jsonrpc: '2.0',
        id: permReqId,
        method: 'session/request_permission',
        params: {
          sessionId: sess.id,
          toolCall: { toolCallId: 'tc_withdraw' },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      // Immediately withdraw the permission via $/cancel_request
      setTimeout(() => {
        pendingPermissions.delete(permReqId);
        send({
          jsonrpc: '2.0',
          method: '$/cancel_request',
          params: { requestId: permReqId },
        });
        send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
      }, 20);
      return;
    }

    if (text.includes('trigger-subagent') && clientSubagents) {
      const childSid = `s_child_${nextSess++}`;
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'subagent_update',
            sessionId: childSid,
            title: 'Explore codebase',
            description: 'explore',
            capabilities: { cancel: {} },
            state: { state: 'running' },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'tc_agent_1',
            content: [{ type: 'session', sessionId: childSid }],
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: childSid,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: 'm_c1',
            content: { type: 'text', text: 'Inspecting files...' },
          },
        },
      });

      const finishSubagent = () => {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sess.id,
            update: {
              sessionUpdate: 'subagent_update',
              sessionId: childSid,
              state: { state: 'idle', stopReason: 'end_turn' },
            },
          },
        });
        finishTurn();
      };

      if (text.includes('child-perm')) {
        // Real oi rpc v1 sends pending tool_call with command/diff BEFORE session/request_permission
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: childSid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc_child_write',
              name: 'bash',
              title: 'bash rm -rf /tmp/demo',
              kind: 'execute',
              status: 'pending',
              rawInput: { command: 'rm -rf /tmp/demo', cwd: '/tmp' },
            },
          },
        });
        const permReqId = `oi-${nextPerm++}`;
        pendingPermissions.set(permReqId, () => finishSubagent());
        send({
          jsonrpc: '2.0',
          id: permReqId,
          method: 'session/request_permission',
          params: {
            sessionId: childSid,
            toolCall: { toolCallId: 'tc_child_write' },
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
            ],
          },
        });
        return;
      }

      finishSubagent();
      return;
    }

    if (clientNotices && text.includes('trigger-warning')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: { sessionUpdate: 'notice', severity: 'warning', title: 'Approaching budget' },
        },
      });
    }

    finishTurn();

    function finishTurn() {
      const bareModel = sess.model.includes('/') ? sess.model.split('/').slice(1).join('/') : sess.model;
      // Real oi writes INCLUSIVE input_tokens (160 = 120 uncached + 30 cache_read + 10 cache_write)
      const asstEv = {
        id: `e_${String(nextEv++).padStart(6, '0')}`,
        parent_id: sess.head,
        ts_ns: Date.now() * 1e6,
        kind: 'assistant',
        plugin_id: '',
        tokens_in: 160,
        tokens_out: 45,
        tainted: false,
        payload: {
          model: bareModel,
          src: `responses|${sess.model}`,
          content: [{ type: 'text', text: `Echo: ${text}` }],
          usage: {
            input_tokens: 160,
            output_tokens: 45,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 10,
            cost_usd: 0.0025,
          },
        },
      };
      sess.events.push(asstEv);
      sess.head = asstEv.id;

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'agent_message_chunk',
            messageId: asstEv.id,
            content: { type: 'text', text: `Echo: ${text}` },
          },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sess.id,
          update: {
            sessionUpdate: 'usage_update',
            used: 165,
            size: 200000,
            cost: { amount: 0.0025, currency: 'USD' },
          },
        },
      });
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    }
    return;
  }

  if (method === 'session/cancel') {
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  }
});
