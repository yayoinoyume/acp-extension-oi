import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { LODY_EXTENSION_METHODS } from 'acp-extension-core';
import {
  ADAPTER_NAME,
  ADAPTER_VERSION,
  UPSTREAM_CLIENT_CAPABILITIES,
  buildInitializeResponse,
  parseClientCapabilities,
} from './capabilities.js';
import {
  findLatestTurnEventId,
  formatTurnId,
  parseForkAtTurnId,
  remapCheckpointForFork,
} from './fork.js';
import { buildHistoryReplayUpdates, getTurnEndAssistantEvents } from './history.js';
import {
  buildModelCapabilitiesMeta,
  extractCurrentModeId,
  extractCurrentModelId,
  filterModelsByProvider,
  loadOiConfigState,
  mergeModelConfigOptions,
  parseSessionConfigMeta,
  resolveModelProviderFilter,
  type OiModelControls,
} from './models-config.js';
import { OiRpcProcess, type OiProcessOptions } from './oi-process.js';
import {
  SubagentBridge,
  extractAllowOptionIds,
  withSubagentPermissionMeta,
} from './subagents.js';
import { TitleTracker } from './titles.js';
import {
  JSON_RPC_ERROR_CODES,
  RpcError,
  isRecord,
  mergeLodyMeta,
  type JsonRpcId,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type OiCheckpointDocument,
  type OiModelInfo,
  type OiModelsResponse,
} from './types.js';
import { UsageTracker, resolveOiDbPath, tryReadUsageEventsFromSqlite } from './usage.js';

export interface OiAcpProxyOptions extends OiProcessOptions {
  input?: Readable;
  output?: Writable;
  onFatal?: (err: Error) => void;
  onClose?: () => void;
}

interface ActiveSessionInfo {
  currentModelId: string;
  lastEmittedTurnId?: string;
}

interface PendingDownstreamPermission {
  upstreamId: JsonRpcId;
  rootSessionId: string;
  isSubagent: boolean;
  allowOptionIds: Set<string>;
}

/**
 * Strict ACP v1 `sessionUpdate` variants accepted by Lody's `zSessionUpdate` schema.
 * Unknown or v2-only updates (e.g. `session_message`, `compaction_update`) are filtered
 * so they never trigger downstream ZodErrors.
 */
const ALLOWED_PASSTHROUGH_SESSION_UPDATES = new Set([
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'available_commands_update',
  'current_mode_update',
  'config_option_update',
  'session_info_update',
  'usage_update',
]);

export class OiAcpProxy {
  private readonly upstream: OiRpcProcess;
  private readonly dbPath: string;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly onFatal?: (err: Error) => void;
  private readonly onClose?: () => void;

  private readonly subagents: SubagentBridge;
  private readonly titles = new TitleTracker();
  private readonly usage: UsageTracker;

  private readonly sessions = new Map<string, ActiveSessionInfo>();
  private readonly pendingDownstreamRequests = new Map<string, PendingDownstreamPermission>();
  private readonly upstreamPermIdToDownstreamId = new Map<string, string>();
  private readonly inflightDownstreamToUpstreamId = new Map<string, string>();
  private readonly usageSyncInFlight = new Map<string, Promise<void>>();
  private readonly usageSyncPending = new Map<string, boolean>();
  private readonly loadReplayTurnMaps = new Map<string, { byKey: Map<string, string>; emitted: Set<string> }>();

  private catalogModels: OiModelInfo[] = [];
  private nextDownstreamId = 1;
  private inBuffer = '';
  private closed = false;
  private fatalInProgress = false;
  private initialized = false;
  private initPromise: Promise<unknown> | null = null;
  private readonly modelProviderFilter: Set<string>;
  private readonly modelControls: Map<string, OiModelControls>;
  private upstreamQueue: Promise<void> = Promise.resolve();

  constructor(options: OiAcpProxyOptions = {}) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.onFatal = options.onFatal;
    this.onClose = options.onClose;

    this.upstream = new OiRpcProcess(options);
    this.dbPath = resolveOiDbPath(options.oiArgs, options.env, options.cwd);
    const env = options.env ?? process.env;
    const oiConfig = loadOiConfigState(env, options.cwd);
    this.modelProviderFilter = resolveModelProviderFilter(
      env['OI_MODEL_PROVIDERS'],
      oiConfig.configuredProviders,
    );
    this.modelControls = oiConfig.modelControls;
    this.subagents = new SubagentBridge((method, event) => this.sendNotification(method, event));
    this.usage = new UsageTracker((method, update) => this.sendNotification(method, update));

    this.bindUpstream();
  }

  start(): void {
    this.upstream.start();
    this.input.setEncoding('utf8');
    this.input.on('data', (chunk: string) => this.onDownstreamData(chunk));
    this.input.on('end', () => {
      void this.shutdown(false, true);
    });
    this.input.on('error', (err) => {
      this.handleFatal(err);
    });
    this.output.on('error', () => {
      void this.shutdown(false, false);
    });
  }

  private enqueueUpstream(task: () => Promise<void>): void {
    this.upstreamQueue = this.upstreamQueue.then(task).catch((err) => {
      process.stderr.write(
        `acp-extension-oi upstream handler error: ${err instanceof Error ? err.message : String(err)}\n`
      );
    });
  }

  private bindUpstream(): void {
    this.upstream.on('notification', (msg: JsonRpcNotification) => {
      this.enqueueUpstream(() => this.onUpstreamNotification(msg));
    });
    this.upstream.on('request', (req: JsonRpcRequest) => {
      this.enqueueUpstream(() => this.onUpstreamRequest(req));
    });
    this.upstream.on('fatal', (err: Error) => {
      this.handleFatal(err);
    });
    this.upstream.on('unexpectedExit', (info: { message: string }) => {
      this.handleFatal(new Error(info.message));
    });
  }

  private handleFatal(err: Error): void {
    if (this.fatalInProgress || this.closed) return;
    this.fatalInProgress = true;
    // Emit subagent disconnect snapshots BEFORE setting `this.closed = true` so writeDownstream delivers them
    void this.subagents
      .disconnectAll()
      .catch(() => undefined)
      .finally(() => {
        this.closed = true;
        void this.upstream.close(false).finally(() => {
          if (this.onFatal) {
            this.onFatal(err);
          } else {
            process.stderr.write(`acp-extension-oi fatal: ${err.message}\n`);
            process.exit(1);
          }
        });
      });
  }

  forceKillUpstream(): void {
    this.closed = true;
    this.upstream.forceKill();
  }

  async shutdown(forceImmediately = false, invokeOnClose = false): Promise<void> {
    if (forceImmediately) {
      this.forceKillUpstream();
      return;
    }
    if (this.closed || this.fatalInProgress) return;
    this.closed = true;
    await this.upstream.close(false);
    if (invokeOnClose) {
      this.onClose?.();
    }
  }

  private writeDownstream(payload: object): void {
    if (this.closed || !this.output.writable) return;
    this.output.write(`${JSON.stringify(payload)}\n`);
  }

  private sendNotification(method: string, params?: unknown): void {
    this.writeDownstream(
      params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method }
    );
  }

  private sendResult(id: JsonRpcId, result: unknown): void {
    this.writeDownstream({ jsonrpc: '2.0', id, result });
  }

  private sendError(id: JsonRpcId | null, code: number, message: string, data?: unknown): void {
    this.writeDownstream({
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    });
  }

  private onDownstreamData(chunk: string): void {
    this.inBuffer += chunk;
    let idx = this.inBuffer.indexOf('\n');
    while (idx !== -1) {
      const line = this.inBuffer.slice(0, idx).trim();
      this.inBuffer = this.inBuffer.slice(idx + 1);
      if (line.length > 0) {
        void this.onDownstreamLine(line).catch((err) => {
          if (!this.closed) {
            process.stderr.write(
              `acp-extension-oi downstream line error: ${err instanceof Error ? err.message : String(err)}\n`
            );
          }
        });
      }
      idx = this.inBuffer.indexOf('\n');
    }
  }

  private async onDownstreamLine(line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.sendError(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'parse error');
      return;
    }

    if (!isRecord(parsed) || parsed['jsonrpc'] !== '2.0') {
      this.sendError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'invalid JSON-RPC 2.0 message');
      return;
    }

    const method = typeof parsed['method'] === 'string' ? parsed['method'] : '';
    const hasId = parsed['id'] !== undefined && parsed['id'] !== null;
    const id = hasId ? (parsed['id'] as JsonRpcId) : null;

    if (!method) {
      if (id !== null) {
        this.onDownstreamResponse(id, parsed);
      }
      return;
    }

    const params = parsed['params'] ?? {};

    if (id === null) {
      try {
        await this.handleDownstreamNotification(method, params);
      } catch (err) {
        process.stderr.write(
          `acp-extension-oi notification error (${method}): ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
      return;
    }

    try {
      const result = await this.handleDownstreamRequest(id, method, params);
      this.sendResult(id, result);
    } catch (err) {
      if (err instanceof RpcError) {
        this.sendError(id, err.code, err.message, err.data);
      } else {
        this.sendError(
          id,
          JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
          err instanceof Error ? err.message : String(err)
        );
      }
    }
  }

  private finishSubagentPermissionMirror(upstreamId: JsonRpcId, status: 'completed' | 'failed'): void {
    const rewritten = this.subagents.consumePendingPermission(upstreamId);
    if (!rewritten) return;
    const subagentMeta = this.subagents.isSubagentEventsEnabled()
      ? withSubagentPermissionMeta(undefined, rewritten.runId, rewritten.origToolCallId)
      : undefined;
    this.sendNotification('session/update', {
      sessionId: rewritten.rootSessionId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: rewritten.rewrittenToolCallId,
        status,
        ...(subagentMeta ? { _meta: subagentMeta } : {}),
      },
    });
  }

  private onDownstreamResponse(downstreamId: JsonRpcId, msg: Record<string, unknown>): void {
    const key = String(downstreamId);
    const pending = this.pendingDownstreamRequests.get(key);
    if (!pending) return;
    this.pendingDownstreamRequests.delete(key);
    this.upstreamPermIdToDownstreamId.delete(String(pending.upstreamId));


    if (pending.isSubagent) {
      const resultObj = isRecord(msg['result']) ? msg['result'] : null;
      const outcome = resultObj && isRecord(resultObj['outcome']) ? resultObj['outcome'] : null;
      const selectedOptionId =
        outcome?.['outcome'] === 'selected' && typeof outcome['optionId'] === 'string'
          ? outcome['optionId']
          : '';
      const allowed = selectedOptionId.length > 0 && pending.allowOptionIds.has(selectedOptionId);
      this.finishSubagentPermissionMirror(pending.upstreamId, allowed ? 'completed' : 'failed');
    }

    try {
      if ('error' in msg && isRecord(msg['error'])) {
        const code =
          typeof msg['error']['code'] === 'number'
            ? msg['error']['code']
            : JSON_RPC_ERROR_CODES.INTERNAL_ERROR;
        const message =
          typeof msg['error']['message'] === 'string' ? msg['error']['message'] : 'client error';
        this.upstream.replyError(pending.upstreamId, code, message, msg['error']['data']);
      } else {
        this.upstream.replyResult(pending.upstreamId, msg['result']);
      }
    } catch (err) {
      if (!this.closed) {
        process.stderr.write(
          `acp-extension-oi upstream reply error: ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
    }
  }

  private async handleDownstreamNotification(method: string, params: unknown): Promise<void> {
    if (method === 'session/cancel') {
      this.upstream.notify(method, params);
      return;
    }
    if (method === '$/cancel_request' && isRecord(params) && params['requestId'] !== undefined) {
      const downstreamReqKey = String(params['requestId']);
      const upstreamCallId = this.inflightDownstreamToUpstreamId.get(downstreamReqKey);
      this.upstream.notify('$/cancel_request', {
        ...params,
        requestId: upstreamCallId ?? params['requestId'],
      });
    }
  }

  private async callUpstreamTracked<T = unknown>(
    downstreamId: JsonRpcId,
    method: string,
    params?: unknown
  ): Promise<T> {
    const upstreamId = this.upstream.allocateCallId();
    const key = String(downstreamId);
    this.inflightDownstreamToUpstreamId.set(key, upstreamId);
    try {
      return await this.upstream.call<T>(method, params, upstreamId);
    } finally {
      this.inflightDownstreamToUpstreamId.delete(key);
    }
  }

  private async handleDownstreamRequest(
    downstreamId: JsonRpcId,
    method: string,
    params: unknown
  ): Promise<unknown> {
    if (method === 'initialize') {
      if (this.initialized || this.initPromise) {
        throw new RpcError(
          JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          'initialize must only be called once'
        );
      }
      this.initPromise = this.handleInitialize(params);
      try {
        return await this.initPromise;
      } finally {
        this.initPromise = null;
      }
    }

    // Wait if `initialize` was pipelined in the same chunk
    if (this.initPromise) {
      await this.initPromise.catch(() => undefined);
    }
    if (!this.initialized) {
      throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'initialize first');
    }

    switch (method) {
      case 'authenticate':
        throw new RpcError(
          JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          'authenticate is unavailable: this adapter advertises terminal auth only'
        );
      case 'session/new':
        return this.handleSessionNew(downstreamId, params);
      case 'session/load':
        return this.handleSessionLoad(downstreamId, params);
      case 'session/resume':
        return this.handleSessionResume(downstreamId, params);
      case 'session/fork':
        return this.handleSessionFork(downstreamId, params);
      case 'session/list':
        return this.callUpstreamTracked(downstreamId, 'session/list', params);
      case 'session/close':
        return this.handleSessionClose(downstreamId, params);
      case 'session/prompt':
        return this.handleSessionPrompt(downstreamId, params);
      case 'session/set_config_option':
        return this.handleSetConfigOption(downstreamId, params);
      case 'session/set_mode':
        return this.callUpstreamTracked(downstreamId, 'session/set_mode', params);
      case LODY_EXTENSION_METHODS.sessionHistoryRead:
        return this.handleSessionHistoryRead(params);
      case LODY_EXTENSION_METHODS.subagentsList:
        return this.handleSubagentsList(params);
      case LODY_EXTENSION_METHODS.subagentsCancel:
        return this.handleSubagentsCancel(params);
      default:
        throw new RpcError(JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `method not found: ${method}`);
    }
  }

  private async handleInitialize(params: unknown): Promise<unknown> {
    if (!isRecord(params) || typeof params['protocolVersion'] !== 'number' || !Number.isInteger(params['protocolVersion'])) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'protocolVersion must be an integer in 0..65535'
      );
    }
    const pv = params['protocolVersion'];
    if (pv < 0 || pv > 65535) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'protocolVersion must be an integer in 0..65535'
      );
    }
    if (pv < 1) {
      throw new RpcError(JSON_RPC_ERROR_CODES.UNSUPPORTED_VERSION, 'Unsupported protocol version', {
        requested: pv,
        supported: [1],
      });
    }

    const negotiated = parseClientCapabilities(params);
    this.subagents.setSubagentEventsEnabled(negotiated.subagentEvents);

    const upstreamResult = await this.upstream.call('initialize', {
      protocolVersion: 1,
      clientCapabilities: UPSTREAM_CLIENT_CAPABILITIES,
      clientInfo: { name: ADAPTER_NAME, version: ADAPTER_VERSION },
    });

    this.initialized = true;
    await this.refreshModelCatalog();

    return buildInitializeResponse(upstreamResult, {
      terminalAuth: negotiated.terminalAuth,
      legacyTerminalAuth: negotiated.legacyTerminalAuth,
    });
  }

  private async refreshModelCatalog(): Promise<void> {
    try {
      const res = await this.upstream.call<OiModelsResponse>('_oi/models', {});
      if (res && Array.isArray(res.models)) {
        this.catalogModels = filterModelsByProvider(res.models, this.modelProviderFilter);
      }
    } catch {
      // Non-fatal fallback
    }
  }

  private enrichSessionResponse(raw: Record<string, unknown>): Record<string, unknown> {
    const mergedConfigOptions = mergeModelConfigOptions(
      raw['configOptions'],
      this.catalogModels,
      this.modelControls,
    );
    const currentModelId = extractCurrentModelId(mergedConfigOptions);
    const modelCapabilities = buildModelCapabilitiesMeta(
      this.catalogModels,
      this.modelControls,
      currentModelId,
    );

    const enriched: Record<string, unknown> = {
      ...raw,
      configOptions: mergedConfigOptions,
    };
    if (modelCapabilities) {
      enriched['_meta'] = mergeLodyMeta(raw['_meta'], { modelCapabilities });
    }
    return enriched;
  }

  private async applyStartupSessionConfig(
    sessionId: string,
    params: unknown,
    baseResponse: Record<string, unknown>
  ): Promise<Record<string, unknown>> {
    const cfg = parseSessionConfigMeta(params);
    if (!cfg) return baseResponse;

    let latestConfigOptions = baseResponse['configOptions'];
    let latestModes = baseResponse['modes'];

    const applyOption = async (configId: string, value: string) => {
      const res = (await this.upstream.call('session/set_config_option', {
        sessionId,
        configId,
        value,
      })) as Record<string, unknown>;
      if (res && 'configOptions' in res) {
        latestConfigOptions = res['configOptions'];
      }
      if (configId === 'mode' && isRecord(latestModes)) {
        const normalizedMode = extractCurrentModeId(latestConfigOptions) ?? value;
        latestModes = { ...latestModes, currentModeId: normalizedMode };
      }
    };

    if (cfg.model !== undefined) await applyOption('model', cfg.model);
    if (cfg.mode !== undefined) await applyOption('mode', cfg.mode);
    if (cfg.effort !== undefined) await applyOption('effort', cfg.effort);
    if (cfg.fast !== undefined) await applyOption('fast', cfg.fast);

    return {
      ...baseResponse,
      configOptions: latestConfigOptions,
      ...(latestModes !== undefined ? { modes: latestModes } : {}),
    };
  }

  private stripMetaForUpstream(params: unknown): Record<string, unknown> {
    if (!isRecord(params)) return {};
    const copy = { ...params };
    delete copy['_meta'];
    return copy;
  }

  private async handleSessionNew(downstreamId: JsonRpcId, params: unknown): Promise<unknown> {
    parseSessionConfigMeta(params);

    const raw = (await this.callUpstreamTracked(
      downstreamId,
      'session/new',
      this.stripMetaForUpstream(params)
    )) as Record<string, unknown>;
    const sessionId = typeof raw['sessionId'] === 'string' ? raw['sessionId'] : '';

    let configured: Record<string, unknown>;
    try {
      configured = await this.applyStartupSessionConfig(sessionId, params, raw);
    } catch (err) {
      if (sessionId) {
        await this.upstream.call('session/close', { sessionId }).catch(() => undefined);
      }
      throw err;
    }

    const enriched = this.enrichSessionResponse(configured);
    const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';
    if (sessionId) {
      this.sessions.set(sessionId, { currentModelId });
    }
    return enriched;
  }

  private buildLoadReplayTurnMap(doc: OiCheckpointDocument): { byKey: Map<string, string>; emitted: Set<string> } {
    const byKey = new Map<string, string>();
    // Match turn-end granularity of history.ts and live syncPostTurnMetadata:
    // only tag the last assistant event of each turn.
    for (const ev of getTurnEndAssistantEvents(doc)) {
      if (!isRecord(ev.payload)) continue;
      const mid =
        typeof ev.payload['message_id'] === 'string' && ev.payload['message_id']
          ? ev.payload['message_id']
          : ev.id;
      byKey.set(`msg:${mid}`, ev.id);
      const content = Array.isArray(ev.payload['content']) ? ev.payload['content'] : [];
      for (const blk of content) {
        if (isRecord(blk) && blk['type'] === 'tool_use' && typeof blk['id'] === 'string') {
          byKey.set(`tool:${blk['id']}`, ev.id);
        }
      }
    }
    return { byKey, emitted: new Set() };
  }

  private attachLoadReplayTurnId(sessionId: string, update: Record<string, unknown>): Record<string, unknown> {
    const map = this.loadReplayTurnMaps.get(sessionId);
    if (!map) return update;
    const kind = update['sessionUpdate'];
    let key: string | undefined;
    if (kind === 'agent_message_chunk' && typeof update['messageId'] === 'string') {
      key = `msg:${update['messageId']}`;
    } else if (kind === 'tool_call' && typeof update['toolCallId'] === 'string') {
      key = `tool:${update['toolCallId']}`;
    }
    if (!key) return update;
    const eventId = map.byKey.get(key);
    if (!eventId || map.emitted.has(eventId)) return update;
    map.emitted.add(eventId);
    return {
      ...update,
      _meta: mergeLodyMeta(update['_meta'], { turnId: formatTurnId(eventId) }),
    };
  }

  private async handleSessionLoad(downstreamId: JsonRpcId, params: unknown): Promise<unknown> {
    parseSessionConfigMeta(params);
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';

    let preDoc: OiCheckpointDocument | undefined;
    if (sessionId) {
      try {
        preDoc = await this.exportCheckpoint(sessionId);
        this.loadReplayTurnMaps.set(sessionId, this.buildLoadReplayTurnMap(preDoc));
        // Seed historical subagents BEFORE upstream replay emits tool_result {type:"session"}
        this.subagents.seedFromCheckpoint(sessionId, preDoc);
      } catch {
        // Proceed with upstream session/load (which will return -32002 if unknown)
      }
    }

    let raw: Record<string, unknown>;
    try {
      raw = (await this.callUpstreamTracked(
        downstreamId,
        'session/load',
        this.stripMetaForUpstream(params)
      )) as Record<string, unknown>;
      await this.upstreamQueue;
    } catch (err) {
      if (sessionId) this.subagents.clearSession(sessionId);
      throw err;
    } finally {
      if (sessionId) this.loadReplayTurnMaps.delete(sessionId);
    }

    let configured: Record<string, unknown>;
    try {
      configured = await this.applyStartupSessionConfig(sessionId, params, raw);
    } catch (err) {
      if (sessionId) {
        this.subagents.clearSession(sessionId);
        await this.upstream.call('session/close', { sessionId }).catch(() => undefined);
      }
      throw err;
    }

    const enriched = this.enrichSessionResponse(configured);
    const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';

    if (sessionId) {
      this.sessions.set(sessionId, { currentModelId });
      if (preDoc) {
        this.seedSessionFromDocument(sessionId, preDoc);
      } else {
        await this.seedRestoredSessionState(sessionId);
      }
    }
    return enriched;
  }

  private async handleSessionResume(downstreamId: JsonRpcId, params: unknown): Promise<unknown> {
    parseSessionConfigMeta(params);
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';

    let preDoc: OiCheckpointDocument | undefined;
    if (sessionId) {
      try {
        preDoc = await this.exportCheckpoint(sessionId);
        this.subagents.seedFromCheckpoint(sessionId, preDoc);
      } catch {
        // Proceed with upstream session/resume
      }
    }

    let raw: Record<string, unknown>;
    try {
      raw = (await this.callUpstreamTracked(
        downstreamId,
        'session/resume',
        this.stripMetaForUpstream(params)
      )) as Record<string, unknown>;
    } catch (err) {
      if (sessionId) this.subagents.clearSession(sessionId);
      throw err;
    }

    let configured: Record<string, unknown>;
    try {
      configured = await this.applyStartupSessionConfig(sessionId, params, raw);
    } catch (err) {
      if (sessionId) {
        this.subagents.clearSession(sessionId);
        await this.upstream.call('session/close', { sessionId }).catch(() => undefined);
      }
      throw err;
    }

    const enriched = this.enrichSessionResponse(configured);
    const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';

    if (sessionId) {
      this.sessions.set(sessionId, { currentModelId });
      if (preDoc) {
        this.seedSessionFromDocument(sessionId, preDoc);
      } else {
        await this.seedRestoredSessionState(sessionId);
      }
    }
    return enriched;
  }

  private async handleSessionFork(downstreamId: JsonRpcId, params: unknown): Promise<unknown> {
    parseSessionConfigMeta(params);
    const targetEventId = parseForkAtTurnId(params);

    if (!isRecord(params)) {
      throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'params object is required');
    }
    const sourceSessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    const cwd = typeof params['cwd'] === 'string' ? params['cwd'] : '';
    if (!sourceSessionId) {
      throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'sessionId is required');
    }
    if (!cwd || !path.isAbsolute(cwd)) {
      throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'cwd must be an absolute path');
    }

    let exported: OiCheckpointDocument;
    try {
      exported = await this.exportCheckpoint(sourceSessionId);
    } catch (err) {
      if (
        err instanceof RpcError &&
        err.code === JSON_RPC_ERROR_CODES.INVALID_PARAMS &&
        /no such session|not found/i.test(err.message)
      ) {
        throw new RpcError(
          JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND,
          `Session not found: ${sourceSessionId}`,
          { sessionId: sourceSessionId }
        );
      }
      throw err;
    }
    const { document, forkedSessionId } = remapCheckpointForFork(exported, {
      targetEventId,
      cwd,
    });

    await this.callUpstreamTracked(downstreamId, '_oi/checkpoint/import', {
      checkpoint: document,
      cwd,
    });

    let resumedUpstream = false;
    try {
      const resumeParams: Record<string, unknown> = {
        sessionId: forkedSessionId,
        cwd,
        ...(params['mcpServers'] !== undefined ? { mcpServers: params['mcpServers'] } : {}),
      };
      const raw = (await this.upstream.call('session/resume', resumeParams)) as Record<
        string,
        unknown
      >;
      resumedUpstream = true;
      const configured = await this.applyStartupSessionConfig(forkedSessionId, params, raw);
      const enriched = this.enrichSessionResponse({ ...configured, sessionId: forkedSessionId });
      const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';
      this.sessions.set(forkedSessionId, { currentModelId });
      this.seedSessionFromDocument(forkedSessionId, document);
      return enriched;
    } catch (err) {
      if (resumedUpstream) {
        this.subagents.clearSession(forkedSessionId);
        await this.upstream.call('session/close', { sessionId: forkedSessionId }).catch(() => undefined);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new RpcError(
        err instanceof RpcError ? err.code : JSON_RPC_ERROR_CODES.INTERNAL_ERROR,
        `Failed to attach forked session "${forkedSessionId}": ${msg}`,
        { forkedSessionId }
      );
    }
  }

  private async handleSessionClose(downstreamId: JsonRpcId, params: unknown): Promise<unknown> {
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    const res = await this.callUpstreamTracked(downstreamId, 'session/close', params);
    if (sessionId) {
      this.sessions.delete(sessionId);
      this.subagents.clearSession(sessionId);
      this.titles.delete(sessionId);
      this.usage.delete(sessionId);
      for (const [downId, pending] of this.pendingDownstreamRequests.entries()) {
        if (pending.rootSessionId === sessionId) {
          this.pendingDownstreamRequests.delete(downId);
          this.upstreamPermIdToDownstreamId.delete(String(pending.upstreamId));
        }
      }
    }
    return res;
  }

  private extractPromptText(params: unknown): string {
    if (!isRecord(params) || !Array.isArray(params['prompt'])) return '';
    const parts: string[] = [];
    for (const blk of params['prompt']) {
      if (isRecord(blk) && blk['type'] === 'text' && typeof blk['text'] === 'string') {
        parts.push(blk['text']);
      }
    }
    return parts.join('\n\n');
  }

  private async handleSessionPrompt(downstreamId: JsonRpcId, params: unknown): Promise<unknown> {
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    if (sessionId) {
      const text = this.extractPromptText(params);
      if (text) this.titles.recordFirstPrompt(sessionId, text);
    }

    try {
      return await this.callUpstreamTracked(
        downstreamId,
        'session/prompt',
        this.stripMetaForUpstream(params)
      );
    } finally {
      if (sessionId) {
        // Sync usage & emit turn-end turnId even if a multi-step turn failed midway
        await this.syncPostTurnMetadata(sessionId, true);
      }
    }
  }

  private async handleSetConfigOption(downstreamId: JsonRpcId, params: unknown): Promise<unknown> {
    const raw = (await this.callUpstreamTracked(
      downstreamId,
      'session/set_config_option',
      params
    )) as Record<string, unknown>;
    const merged = mergeModelConfigOptions(
      raw['configOptions'],
      this.catalogModels,
      this.modelControls
    );
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    const currentModelId = extractCurrentModelId(merged);
    if (sessionId && currentModelId) {
      const sess = this.sessions.get(sessionId);
      if (sess) sess.currentModelId = currentModelId;
    }
    return { ...raw, configOptions: merged };
  }

  private async handleSessionHistoryRead(params: unknown): Promise<Record<string, never>> {
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    if (!sessionId) {
      throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'sessionId is required');
    }

    let doc: OiCheckpointDocument;
    try {
      doc = await this.exportCheckpoint(sessionId);
    } catch (err) {
      if (err instanceof RpcError && err.code === JSON_RPC_ERROR_CODES.INVALID_PARAMS) {
        throw new RpcError(
          JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND,
          `Unknown session: ${sessionId}`,
          { sessionId }
        );
      }
      throw err;
    }

    const updates = buildHistoryReplayUpdates(doc);
    for (const update of updates) {
      this.sendNotification('session/update', { sessionId, update });
    }
    return {};
  }

  private handleSubagentsList(params: unknown): { tasks: unknown[] } {
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    if (!sessionId || !this.sessions.has(sessionId)) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND,
        `Unknown or inactive session: ${sessionId}`
      );
    }
    const activeOnly = isRecord(params) && params['activeOnly'] === true;
    return { tasks: this.subagents.listTasks(sessionId, activeOnly) };
  }

  private handleSubagentsCancel(params: unknown): Record<string, never> {
    const sessionId =
      isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
    const taskId = isRecord(params) && typeof params['taskId'] === 'string' ? params['taskId'] : '';
    if (!sessionId || !this.sessions.has(sessionId)) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND,
        `Unknown or inactive session: ${sessionId}`
      );
    }
    const childSessionId = this.subagents.getChildSessionIdByRunId(sessionId, taskId);
    if (!childSessionId) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND,
        `Unknown subagent taskId "${taskId}" for session "${sessionId}"`
      );
    }
    this.upstream.notify('session/cancel', { sessionId: childSessionId });
    return {};
  }

  private async exportCheckpoint(sessionId: string): Promise<OiCheckpointDocument> {
    return this.upstream.call<OiCheckpointDocument>('_oi/checkpoint/export', { sessionId });
  }

  private seedSessionFromDocument(sessionId: string, doc: OiCheckpointDocument): void {
    this.usage.seedBaselineFromCheckpoint(sessionId, doc);
    this.subagents.seedFromCheckpoint(sessionId, doc);
    if (doc.session.title) {
      this.titles.markExistingTitle(sessionId, doc.session.title);
    }
    const latestEventId = findLatestTurnEventId(doc);
    const sess = this.sessions.get(sessionId);
    if (latestEventId && sess) {
      sess.lastEmittedTurnId = formatTurnId(latestEventId);
    }
  }

  private async seedRestoredSessionState(sessionId: string): Promise<void> {
    try {
      const doc = await this.exportCheckpoint(sessionId);
      this.seedSessionFromDocument(sessionId, doc);
    } catch {
      // Best-effort restore metadata seeding
    }
  }

  private async syncPostTurnMetadata(sessionId: string, emitTurnId: boolean): Promise<void> {
    const existing = this.usageSyncInFlight.get(sessionId);
    if (existing) {
      const prevEmit = this.usageSyncPending.get(sessionId) ?? false;
      this.usageSyncPending.set(sessionId, prevEmit || emitTurnId);
      await existing;
      // Wait for any follow-up pass spawned when the first pass finished
      const followUp = this.usageSyncInFlight.get(sessionId);
      if (followUp) await followUp;
      return;
    }

    let shouldEmitTurnId = emitTurnId;
    const run = (async () => {
      try {
        while (true) {
          this.usageSyncPending.delete(sessionId);
          if (this.closed || !this.sessions.has(sessionId)) break;
          const fallbackModel = this.sessions.get(sessionId)?.currentModelId ?? '';
          const sqliteResult = await tryReadUsageEventsFromSqlite(this.dbPath, sessionId);
          if (this.closed || !this.sessions.has(sessionId)) break;
          let latestEventId: string | undefined;
          if (sqliteResult) {
            this.usage.syncFromEvents(sessionId, sqliteResult.events, fallbackModel);
            latestEventId = sqliteResult.headEventId;
          } else {
            const doc = await this.exportCheckpoint(sessionId);
            if (this.closed || !this.sessions.has(sessionId)) break;
            this.usage.syncFromCheckpoint(sessionId, doc, fallbackModel);
            latestEventId = findLatestTurnEventId(doc);
          }

          if (shouldEmitTurnId && latestEventId && !this.closed) {
            const sess = this.sessions.get(sessionId);
            const turnId = formatTurnId(latestEventId);
            if (sess && sess.lastEmittedTurnId !== turnId) {
              sess.lastEmittedTurnId = turnId;
              this.sendNotification('session/update', {
                sessionId,
                update: {
                  sessionUpdate: 'session_info_update',
                  _meta: { lody: { turnId } },
                },
              });
            }
          }

          const nextEmit = this.usageSyncPending.get(sessionId);
          if (nextEmit === undefined || this.closed) break;
          shouldEmitTurnId = nextEmit;
        }
      } catch {
        // Never fail a settled turn due to optional telemetry sync
      } finally {
        this.usageSyncInFlight.delete(sessionId);
        this.usageSyncPending.delete(sessionId);
      }
    })();

    this.usageSyncInFlight.set(sessionId, run);
    await run;
  }

  private handleUpstreamCancelRequest(params: unknown): void {
    if (!isRecord(params) || params['requestId'] === undefined) {
      this.sendNotification('$/cancel_request', params);
      return;
    }

    const upstreamKey = String(params['requestId']);
    const downstreamId = this.upstreamPermIdToDownstreamId.get(upstreamKey);
    if (!downstreamId) {
      this.sendNotification('$/cancel_request', params);
      return;
    }

    this.upstreamPermIdToDownstreamId.delete(upstreamKey);
    const pending = this.pendingDownstreamRequests.get(downstreamId);
    if (pending) {
      this.pendingDownstreamRequests.delete(downstreamId);
      if (pending.isSubagent) {
        this.finishSubagentPermissionMirror(pending.upstreamId, 'failed');
      }
    }

    this.sendNotification('$/cancel_request', {
      ...params,
      requestId: downstreamId,
    });
  }

  private async onUpstreamNotification(msg: JsonRpcNotification): Promise<void> {
    if (msg.method === '$/cancel_request') {
      this.handleUpstreamCancelRequest(msg.params);
      return;
    }

    if (msg.method !== 'session/update' || !isRecord(msg.params)) {
      return;
    }

    const sessionId = typeof msg.params['sessionId'] === 'string' ? msg.params['sessionId'] : '';
    const update = isRecord(msg.params['update']) ? msg.params['update'] : null;
    if (!sessionId || !update) return;

    const kind = typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : '';

    // 1. Subagent lifecycle announcement on parent session
    if (kind === 'subagent_update') {
      const res = await this.subagents.handleSubagentUpdate(sessionId, update);
      if (res) {
        if (res.parentTaskUpdate) {
          this.sendNotification('session/update', {
            sessionId: res.rootSessionId,
            update: res.parentTaskUpdate,
          });
        }
      }
      return;
    }

    // 2. Updates belonging to a child subagent session -> route through LodySubagentEmitter
    if (this.subagents.isChildSession(sessionId)) {
      await this.subagents.handleChildUpdate(sessionId, update);
      return;
    }

    // 3. Session title classification (`fallback` vs `generated`)
    if (kind === 'session_info_update' && typeof update['title'] === 'string') {
      const classified = this.titles.classifyTitle(sessionId, update['title']);
      if (!classified) {
        // Strip empty title without dropping other fields such as `_meta` or `updatedAt`
        const rest = { ...update };
        delete rest['title'];
        if (Object.keys(rest).length > 1) {
          this.sendNotification('session/update', { sessionId, update: rest });
        }
        return;
      }
      this.sendNotification('session/update', {
        sessionId,
        update: {
          ...update,
          title: classified.title,
          _meta: mergeLodyMeta(update['_meta'], { titleSource: classified.titleSource }),
        },
      });
      return;
    }

    // 4. Notice translation (preserve 'warning' as well as 'error' and 'info')
    if (kind === 'notice') {
      const severity =
        update['severity'] === 'error'
          ? 'error'
          : update['severity'] === 'warning'
            ? 'warning'
            : 'info';
      const title = typeof update['title'] === 'string' ? update['title'] : '';
      if (!title) return;
      const noticeMeta = mergeLodyMeta(update['_meta'], {
        notice: { level: severity, message: title, source: 'oi' },
      });
      this.sendNotification('session/update', {
        sessionId,
        update: { sessionUpdate: 'session_info_update', _meta: noticeMeta },
      });
      return;
    }

    // 5. Config option updates -> keep full multi-provider model list & active model controls in sync
    if (kind === 'config_option_update' && Array.isArray(update['configOptions'])) {
      const merged = mergeModelConfigOptions(
        update['configOptions'],
        this.catalogModels,
        this.modelControls
      );
      const currentModelId = extractCurrentModelId(merged);
      if (currentModelId) {
        const sess = this.sessions.get(sessionId);
        if (sess) sess.currentModelId = currentModelId;
      }
      this.sendNotification('session/update', {
        sessionId,
        update: {
          ...update,
          configOptions: merged,
        },
      });
      return;
    }

    // 6. Parent `tool_call` / `tool_call_update`: link child session and strip non-v1 `{type: "session"}`
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      const sanitized = await this.subagents.linkParentToolCallAndSanitize(update);
      const tagged = this.attachLoadReplayTurnId(sessionId, sanitized);
      this.sendNotification('session/update', { sessionId, update: tagged });
      return;
    }

    // 7. Standard `usage_update`: pass through AND trigger background usage sync (covers background-subagent root turns)
    if (kind === 'usage_update') {
      this.sendNotification('session/update', msg.params);
      if (this.sessions.has(sessionId)) {
        void this.syncPostTurnMetadata(sessionId, false);
      }
      return;
    }

    // 8. Strict allowlist passthrough (prevents unsupported v2/draft updates from crashing Lody's Zod parser)
    if (ALLOWED_PASSTHROUGH_SESSION_UPDATES.has(kind)) {
      const tagged = this.attachLoadReplayTurnId(sessionId, update);
      this.sendNotification('session/update', { sessionId, update: tagged });
    }
  }

  private async onUpstreamRequest(req: JsonRpcRequest): Promise<void> {
    if (req.method === 'session/request_permission' && isRecord(req.params)) {
      const sessionId = typeof req.params['sessionId'] === 'string' ? req.params['sessionId'] : '';
      const downstreamId = `p-${this.nextDownstreamId++}`;

      if (this.subagents.isChildSession(sessionId)) {
        const rewritten = this.subagents.rewriteChildPermissionRequest(req.id, req.params);
        if (rewritten) {
          this.pendingDownstreamRequests.set(downstreamId, {
            upstreamId: req.id,
            rootSessionId: rewritten.rootSessionId,
            isSubagent: true,
            allowOptionIds: rewritten.allowOptionIds,
          });
          this.upstreamPermIdToDownstreamId.set(String(req.id), downstreamId);
          this.sendNotification('session/update', {
            sessionId: rewritten.rootSessionId,
            update: rewritten.pendingToolCallUpdate,
          });
          this.writeDownstream({
            jsonrpc: '2.0',
            id: downstreamId,
            method: 'session/request_permission',
            params: rewritten.rewrittenParams,
          });
          return;
        }
      }

      this.pendingDownstreamRequests.set(downstreamId, {
        upstreamId: req.id,
        rootSessionId: sessionId,
        isSubagent: false,
        allowOptionIds: extractAllowOptionIds(req.params['options']),
      });
      this.upstreamPermIdToDownstreamId.set(String(req.id), downstreamId);
      this.writeDownstream({
        jsonrpc: '2.0',
        id: downstreamId,
        method: 'session/request_permission',
        params: req.params,
      });
      return;
    }

    this.upstream.replyError(
      req.id,
      JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
      `Unsupported client method: ${req.method}`
    );
  }
}
