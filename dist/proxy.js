import { LODY_EXTENSION_METHODS } from 'acp-extension-core';
import { ActivityTracker } from './activity.js';
import { ADAPTER_NAME, ADAPTER_VERSION, UPSTREAM_CLIENT_CAPABILITIES, buildInitializeResponse, parseClientCapabilities, } from './capabilities.js';
import { findLatestTurnEventId, formatTurnId, parseForkAtTurnId, remapCheckpointForFork, } from './fork.js';
import { buildHistoryReplayUpdates } from './history.js';
import { buildModelReasoningEfforts, extractCurrentModelId, mergeModelConfigOptions, parseSessionConfigMeta, } from './models-config.js';
import { OiRpcProcess } from './oi-process.js';
import { SubagentBridge, extractAllowOptionIds, withSubagentPermissionMeta, } from './subagents.js';
import { TitleTracker } from './titles.js';
import { JSON_RPC_ERROR_CODES, RpcError, isRecord, } from './types.js';
import { UsageTracker } from './usage.js';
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
    upstream;
    input;
    output;
    onFatal;
    onClose;
    subagents;
    titles = new TitleTracker();
    usage;
    activity;
    sessions = new Map();
    pendingDownstreamRequests = new Map();
    upstreamPermIdToDownstreamId = new Map();
    inflightDownstreamToUpstreamId = new Map();
    usageSyncInFlight = new Set();
    loadReplayTurnMaps = new Map();
    catalogModels = [];
    nextDownstreamId = 1;
    inBuffer = '';
    closed = false;
    fatalInProgress = false;
    initialized = false;
    initPromise = null;
    clientNoticesEnabled = false;
    upstreamQueue = Promise.resolve();
    constructor(options = {}) {
        this.input = options.input ?? process.stdin;
        this.output = options.output ?? process.stdout;
        this.onFatal = options.onFatal;
        this.onClose = options.onClose;
        this.upstream = new OiRpcProcess(options);
        this.subagents = new SubagentBridge((method, event) => this.sendNotification(method, event));
        this.usage = new UsageTracker((method, update) => this.sendNotification(method, update));
        this.activity = new ActivityTracker((method, update) => this.sendNotification(method, update));
        this.bindUpstream();
    }
    start() {
        this.upstream.start();
        this.input.setEncoding('utf8');
        this.input.on('data', (chunk) => this.onDownstreamData(chunk));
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
    enqueueUpstream(task) {
        this.upstreamQueue = this.upstreamQueue.then(task).catch((err) => {
            process.stderr.write(`acp-extension-oi upstream handler error: ${err instanceof Error ? err.message : String(err)}\n`);
        });
    }
    bindUpstream() {
        this.upstream.on('notification', (msg) => {
            this.enqueueUpstream(() => this.onUpstreamNotification(msg));
        });
        this.upstream.on('request', (req) => {
            this.enqueueUpstream(() => this.onUpstreamRequest(req));
        });
        this.upstream.on('fatal', (err) => {
            this.handleFatal(err);
        });
        this.upstream.on('unexpectedExit', (info) => {
            this.handleFatal(new Error(info.message));
        });
    }
    handleFatal(err) {
        if (this.fatalInProgress || this.closed)
            return;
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
                }
                else {
                    process.stderr.write(`acp-extension-oi fatal: ${err.message}\n`);
                    process.exit(1);
                }
            });
        });
    }
    forceKillUpstream() {
        this.closed = true;
        this.upstream.forceKill();
    }
    async shutdown(forceImmediately = false, invokeOnClose = false) {
        if (forceImmediately) {
            this.forceKillUpstream();
            return;
        }
        if (this.closed)
            return;
        this.closed = true;
        await this.upstream.close(false);
        if (invokeOnClose) {
            this.onClose?.();
        }
    }
    writeDownstream(payload) {
        if (this.closed || !this.output.writable)
            return;
        this.output.write(`${JSON.stringify(payload)}\n`);
    }
    sendNotification(method, params) {
        this.writeDownstream(params !== undefined ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method });
    }
    sendResult(id, result) {
        this.writeDownstream({ jsonrpc: '2.0', id, result });
    }
    sendError(id, code, message, data) {
        this.writeDownstream({
            jsonrpc: '2.0',
            id,
            error: data !== undefined ? { code, message, data } : { code, message },
        });
    }
    onDownstreamData(chunk) {
        this.inBuffer += chunk;
        let idx = this.inBuffer.indexOf('\n');
        while (idx !== -1) {
            const line = this.inBuffer.slice(0, idx).trim();
            this.inBuffer = this.inBuffer.slice(idx + 1);
            if (line.length > 0) {
                void this.onDownstreamLine(line);
            }
            idx = this.inBuffer.indexOf('\n');
        }
    }
    async onDownstreamLine(line) {
        let parsed;
        try {
            parsed = JSON.parse(line);
        }
        catch {
            this.sendError(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, 'parse error');
            return;
        }
        if (!isRecord(parsed) || parsed['jsonrpc'] !== '2.0') {
            this.sendError(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'invalid JSON-RPC 2.0 message');
            return;
        }
        const method = typeof parsed['method'] === 'string' ? parsed['method'] : '';
        const hasId = parsed['id'] !== undefined && parsed['id'] !== null;
        const id = hasId ? parsed['id'] : null;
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
            }
            catch (err) {
                process.stderr.write(`acp-extension-oi notification error (${method}): ${err.message}\n`);
            }
            return;
        }
        try {
            const result = await this.handleDownstreamRequest(id, method, params);
            this.sendResult(id, result);
        }
        catch (err) {
            if (err instanceof RpcError) {
                this.sendError(id, err.code, err.message, err.data);
            }
            else {
                this.sendError(id, JSON_RPC_ERROR_CODES.INTERNAL_ERROR, err instanceof Error ? err.message : String(err));
            }
        }
    }
    finishSubagentPermissionMirror(upstreamId, status) {
        const rewritten = this.subagents.consumePendingPermission(upstreamId);
        if (!rewritten)
            return;
        this.sendNotification('session/update', {
            sessionId: rewritten.rootSessionId,
            update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: rewritten.rewrittenToolCallId,
                status,
                _meta: withSubagentPermissionMeta(undefined, rewritten.runId, rewritten.origToolCallId),
            },
        });
    }
    onDownstreamResponse(downstreamId, msg) {
        const key = String(downstreamId);
        const pending = this.pendingDownstreamRequests.get(key);
        if (!pending)
            return;
        this.pendingDownstreamRequests.delete(key);
        this.upstreamPermIdToDownstreamId.delete(String(pending.upstreamId));
        this.activity.decrementPermission(pending.rootSessionId);
        if (pending.isSubagent) {
            const resultObj = isRecord(msg['result']) ? msg['result'] : null;
            const outcome = resultObj && isRecord(resultObj['outcome']) ? resultObj['outcome'] : null;
            const selectedOptionId = outcome?.['outcome'] === 'selected' && typeof outcome['optionId'] === 'string'
                ? outcome['optionId']
                : '';
            const allowed = selectedOptionId.length > 0 && pending.allowOptionIds.has(selectedOptionId);
            this.finishSubagentPermissionMirror(pending.upstreamId, allowed ? 'completed' : 'failed');
        }
        if ('error' in msg && isRecord(msg['error'])) {
            const code = typeof msg['error']['code'] === 'number'
                ? msg['error']['code']
                : JSON_RPC_ERROR_CODES.INTERNAL_ERROR;
            const message = typeof msg['error']['message'] === 'string' ? msg['error']['message'] : 'client error';
            this.upstream.replyError(pending.upstreamId, code, message, msg['error']['data']);
        }
        else {
            this.upstream.replyResult(pending.upstreamId, msg['result']);
        }
    }
    async handleDownstreamNotification(method, params) {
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
    async callUpstreamTracked(downstreamId, method, params) {
        const upstreamId = this.upstream.allocateCallId();
        const key = String(downstreamId);
        this.inflightDownstreamToUpstreamId.set(key, upstreamId);
        try {
            return await this.upstream.call(method, params, upstreamId);
        }
        finally {
            this.inflightDownstreamToUpstreamId.delete(key);
        }
    }
    async handleDownstreamRequest(downstreamId, method, params) {
        if (method === 'initialize') {
            if (this.initialized || this.initPromise) {
                throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_REQUEST, 'initialize must only be called once');
            }
            this.initPromise = this.handleInitialize(params);
            try {
                return await this.initPromise;
            }
            finally {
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
                return this.callUpstreamTracked(downstreamId, 'authenticate', params);
            case 'session/new':
                return this.handleSessionNew(downstreamId, params);
            case 'session/load':
                return this.handleSessionLoad(downstreamId, params);
            case 'session/resume':
                return this.handleSessionResume(downstreamId, params);
            case 'session/fork':
                return this.handleSessionFork(params);
            case 'session/list':
                return this.callUpstreamTracked(downstreamId, 'session/list', params);
            case 'session/close':
                return this.handleSessionClose(params);
            case 'session/prompt':
                return this.handleSessionPrompt(downstreamId, params);
            case 'session/set_config_option':
                return this.handleSetConfigOption(params);
            case 'session/set_mode':
                return this.callUpstreamTracked(downstreamId, 'session/set_mode', params);
            case LODY_EXTENSION_METHODS.sessionHistoryRead:
                return this.handleSessionHistoryRead(params);
            case LODY_EXTENSION_METHODS.subagentsList:
                return this.handleSubagentsList(params);
            case LODY_EXTENSION_METHODS.subagentsCancel:
                return this.handleSubagentsCancel(params);
            default:
                if (method.startsWith('_oi/')) {
                    return this.callUpstreamTracked(downstreamId, method, params);
                }
                throw new RpcError(JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `method not found: ${method}`);
        }
    }
    async handleInitialize(params) {
        if (!isRecord(params) || typeof params['protocolVersion'] !== 'number' || !Number.isInteger(params['protocolVersion'])) {
            throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'protocolVersion must be an integer in 0..65535');
        }
        const pv = params['protocolVersion'];
        if (pv < 0 || pv > 65535) {
            throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'protocolVersion must be an integer in 0..65535');
        }
        if (pv < 1) {
            throw new RpcError(JSON_RPC_ERROR_CODES.UNSUPPORTED_VERSION, 'Unsupported protocol version', {
                requested: pv,
                supported: [1],
            });
        }
        const negotiated = parseClientCapabilities(params);
        this.subagents.setSubagentEventsEnabled(negotiated.subagentEvents);
        this.clientNoticesEnabled = negotiated.notices;
        const upstreamResult = await this.upstream.call('initialize', {
            protocolVersion: 1,
            clientCapabilities: UPSTREAM_CLIENT_CAPABILITIES,
            clientInfo: { name: ADAPTER_NAME, version: ADAPTER_VERSION },
        });
        this.initialized = true;
        await this.refreshModelCatalog();
        return buildInitializeResponse(upstreamResult);
    }
    async refreshModelCatalog() {
        try {
            const res = await this.upstream.call('_oi/models', {});
            if (res && Array.isArray(res.models)) {
                this.catalogModels = res.models;
            }
        }
        catch {
            // Non-fatal fallback
        }
    }
    enrichSessionResponse(raw) {
        const mergedConfigOptions = mergeModelConfigOptions(raw['configOptions'], this.catalogModels);
        const currentModelId = extractCurrentModelId(mergedConfigOptions);
        const modelReasoningEfforts = buildModelReasoningEfforts(this.catalogModels, currentModelId);
        const existingMeta = isRecord(raw['_meta']) ? raw['_meta'] : {};
        const existingLody = isRecord(existingMeta['lody']) ? existingMeta['lody'] : {};
        return {
            ...raw,
            configOptions: mergedConfigOptions,
            ...(Object.keys(modelReasoningEfforts).length > 0
                ? {
                    _meta: {
                        ...existingMeta,
                        lody: {
                            ...existingLody,
                            modelReasoningEfforts,
                        },
                    },
                }
                : {}),
        };
    }
    async applyStartupSessionConfig(sessionId, params, baseResponse) {
        const cfg = parseSessionConfigMeta(params);
        if (!cfg)
            return baseResponse;
        let latestConfigOptions = baseResponse['configOptions'];
        let latestModes = baseResponse['modes'];
        const applyOption = async (configId, value) => {
            const res = (await this.upstream.call('session/set_config_option', {
                sessionId,
                configId,
                value,
            }));
            if (res && 'configOptions' in res) {
                latestConfigOptions = res['configOptions'];
            }
            if (configId === 'mode' && isRecord(latestModes)) {
                latestModes = { ...latestModes, currentModeId: value };
            }
        };
        if (cfg.model !== undefined)
            await applyOption('model', cfg.model);
        if (cfg.mode !== undefined)
            await applyOption('mode', cfg.mode);
        if (cfg.effort !== undefined)
            await applyOption('effort', cfg.effort);
        if (cfg.fast !== undefined)
            await applyOption('fast', cfg.fast);
        return {
            ...baseResponse,
            configOptions: latestConfigOptions,
            ...(latestModes !== undefined ? { modes: latestModes } : {}),
        };
    }
    stripMetaForUpstream(params) {
        if (!isRecord(params))
            return {};
        const copy = { ...params };
        delete copy['_meta'];
        return copy;
    }
    async handleSessionNew(downstreamId, params) {
        parseSessionConfigMeta(params);
        const raw = (await this.callUpstreamTracked(downstreamId, 'session/new', this.stripMetaForUpstream(params)));
        const sessionId = typeof raw['sessionId'] === 'string' ? raw['sessionId'] : '';
        const cwd = isRecord(params) && typeof params['cwd'] === 'string' ? params['cwd'] : '';
        let configured;
        try {
            configured = await this.applyStartupSessionConfig(sessionId, params, raw);
        }
        catch (err) {
            if (sessionId) {
                await this.upstream.call('session/close', { sessionId }).catch(() => undefined);
            }
            throw err;
        }
        const enriched = this.enrichSessionResponse(configured);
        const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';
        if (sessionId) {
            this.sessions.set(sessionId, { sessionId, currentModelId, cwd });
        }
        return enriched;
    }
    buildLoadReplayTurnMap(doc) {
        const byKey = new Map();
        for (const ev of doc.events ?? []) {
            if (ev.kind !== 'assistant' || !isRecord(ev.payload))
                continue;
            const mid = typeof ev.payload['message_id'] === 'string' && ev.payload['message_id']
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
    attachLoadReplayTurnId(sessionId, update) {
        const map = this.loadReplayTurnMaps.get(sessionId);
        if (!map)
            return update;
        const kind = update['sessionUpdate'];
        let key;
        if (kind === 'agent_message_chunk' && typeof update['messageId'] === 'string') {
            key = `msg:${update['messageId']}`;
        }
        else if (kind === 'tool_call' && typeof update['toolCallId'] === 'string') {
            key = `tool:${update['toolCallId']}`;
        }
        if (!key)
            return update;
        const eventId = map.byKey.get(key);
        if (!eventId || map.emitted.has(eventId))
            return update;
        map.emitted.add(eventId);
        const existingMeta = isRecord(update['_meta']) ? update['_meta'] : {};
        const existingLody = isRecord(existingMeta['lody']) ? existingMeta['lody'] : {};
        return {
            ...update,
            _meta: {
                ...existingMeta,
                lody: {
                    ...existingLody,
                    turnId: formatTurnId(eventId),
                },
            },
        };
    }
    async handleSessionLoad(downstreamId, params) {
        parseSessionConfigMeta(params);
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const cwd = isRecord(params) && typeof params['cwd'] === 'string' ? params['cwd'] : '';
        let preDoc;
        if (sessionId) {
            try {
                preDoc = await this.exportCheckpoint(sessionId);
                this.loadReplayTurnMaps.set(sessionId, this.buildLoadReplayTurnMap(preDoc));
            }
            catch {
                // Proceed with upstream session/load (which will return -32002 if unknown)
            }
        }
        let raw;
        try {
            raw = (await this.callUpstreamTracked(downstreamId, 'session/load', this.stripMetaForUpstream(params)));
            // Drain queued replay notifications before clearing the replay map
            await this.upstreamQueue;
        }
        finally {
            if (sessionId)
                this.loadReplayTurnMaps.delete(sessionId);
        }
        const configured = await this.applyStartupSessionConfig(sessionId, params, raw);
        const enriched = this.enrichSessionResponse(configured);
        const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';
        if (sessionId) {
            this.sessions.set(sessionId, { sessionId, currentModelId, cwd });
            if (preDoc) {
                this.usage.seedBaselineFromCheckpoint(sessionId, preDoc);
                if (preDoc.session.title) {
                    this.titles.markExistingTitle(sessionId, preDoc.session.title);
                }
            }
            else {
                await this.seedRestoredSessionState(sessionId, false);
            }
        }
        return enriched;
    }
    async handleSessionResume(downstreamId, params) {
        parseSessionConfigMeta(params);
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const cwd = isRecord(params) && typeof params['cwd'] === 'string' ? params['cwd'] : '';
        const raw = (await this.callUpstreamTracked(downstreamId, 'session/resume', this.stripMetaForUpstream(params)));
        const configured = await this.applyStartupSessionConfig(sessionId, params, raw);
        const enriched = this.enrichSessionResponse(configured);
        const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';
        if (sessionId) {
            this.sessions.set(sessionId, { sessionId, currentModelId, cwd });
            await this.seedRestoredSessionState(sessionId, false);
        }
        return enriched;
    }
    async handleSessionFork(params) {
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
        if (!cwd) {
            throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'cwd is required');
        }
        const exported = await this.exportCheckpoint(sourceSessionId);
        const { document, forkedSessionId } = remapCheckpointForFork(exported, {
            targetEventId,
            cwd,
        });
        await this.upstream.call('_oi/checkpoint/import', {
            checkpoint: document,
            cwd,
        });
        try {
            const resumeParams = {
                sessionId: forkedSessionId,
                cwd,
                ...(params['mcpServers'] !== undefined ? { mcpServers: params['mcpServers'] } : {}),
            };
            const raw = (await this.upstream.call('session/resume', resumeParams));
            const configured = await this.applyStartupSessionConfig(forkedSessionId, params, raw);
            const enriched = this.enrichSessionResponse({ ...configured, sessionId: forkedSessionId });
            const currentModelId = extractCurrentModelId(enriched['configOptions']) ?? '';
            this.sessions.set(forkedSessionId, { sessionId: forkedSessionId, currentModelId, cwd });
            this.usage.seedBaselineFromCheckpoint(forkedSessionId, document);
            if (document.session.title) {
                this.titles.markExistingTitle(forkedSessionId, document.session.title);
            }
            return enriched;
        }
        catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new RpcError(err instanceof RpcError ? err.code : JSON_RPC_ERROR_CODES.INTERNAL_ERROR, `Failed to attach forked session "${forkedSessionId}": ${msg}`, { forkedSessionId });
        }
    }
    async handleSessionClose(params) {
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const res = await this.upstream.call('session/close', params);
        if (sessionId) {
            this.sessions.delete(sessionId);
            this.subagents.clearSession(sessionId);
            this.titles.delete(sessionId);
            this.usage.delete(sessionId);
            this.activity.delete(sessionId);
            for (const [downId, pending] of this.pendingDownstreamRequests.entries()) {
                if (pending.rootSessionId === sessionId) {
                    this.pendingDownstreamRequests.delete(downId);
                    this.upstreamPermIdToDownstreamId.delete(String(pending.upstreamId));
                }
            }
        }
        return res;
    }
    extractPromptText(params) {
        if (!isRecord(params) || !Array.isArray(params['prompt']))
            return '';
        const parts = [];
        for (const blk of params['prompt']) {
            if (isRecord(blk) && blk['type'] === 'text' && typeof blk['text'] === 'string') {
                parts.push(blk['text']);
            }
        }
        return parts.join('\n\n');
    }
    async handleSessionPrompt(downstreamId, params) {
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        if (sessionId) {
            const text = this.extractPromptText(params);
            if (text)
                this.titles.recordFirstPrompt(sessionId, text);
            this.activity.beginPrompt(sessionId);
        }
        try {
            return await this.callUpstreamTracked(downstreamId, 'session/prompt', this.stripMetaForUpstream(params));
        }
        finally {
            if (sessionId) {
                // Sync usage & turnId even if a multi-step turn failed midway
                await this.syncPostTurnMetadata(sessionId);
                this.activity.endPrompt(sessionId);
            }
        }
    }
    async handleSetConfigOption(params) {
        const raw = (await this.upstream.call('session/set_config_option', params));
        const merged = mergeModelConfigOptions(raw['configOptions'], this.catalogModels);
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const currentModelId = extractCurrentModelId(merged);
        if (sessionId && currentModelId) {
            const sess = this.sessions.get(sessionId);
            if (sess)
                sess.currentModelId = currentModelId;
        }
        return { ...raw, configOptions: merged };
    }
    async handleSessionHistoryRead(params) {
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        if (!sessionId) {
            throw new RpcError(JSON_RPC_ERROR_CODES.INVALID_PARAMS, 'sessionId is required');
        }
        let doc;
        try {
            doc = await this.exportCheckpoint(sessionId);
        }
        catch (err) {
            if (err instanceof RpcError && err.code === JSON_RPC_ERROR_CODES.INVALID_PARAMS) {
                throw new RpcError(JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND, `Unknown session: ${sessionId}`, { sessionId });
            }
            throw err;
        }
        const updates = buildHistoryReplayUpdates(doc);
        for (const update of updates) {
            this.sendNotification('session/update', { sessionId, update });
        }
        return {};
    }
    handleSubagentsList(params) {
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        if (!sessionId || !this.sessions.has(sessionId)) {
            throw new RpcError(JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND, `Unknown or inactive session: ${sessionId}`);
        }
        const activeOnly = isRecord(params) && params['activeOnly'] === true;
        return { tasks: this.subagents.listTasks(sessionId, activeOnly) };
    }
    handleSubagentsCancel(params) {
        const sessionId = isRecord(params) && typeof params['sessionId'] === 'string' ? params['sessionId'] : '';
        const taskId = isRecord(params) && typeof params['taskId'] === 'string' ? params['taskId'] : '';
        if (!sessionId || !this.sessions.has(sessionId)) {
            throw new RpcError(JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND, `Unknown or inactive session: ${sessionId}`);
        }
        const childSessionId = this.subagents.getChildSessionIdByRunId(sessionId, taskId);
        if (!childSessionId) {
            throw new RpcError(JSON_RPC_ERROR_CODES.RESOURCE_NOT_FOUND, `Unknown subagent taskId "${taskId}" for session "${sessionId}"`);
        }
        this.upstream.notify('session/cancel', { sessionId: childSessionId });
        return {};
    }
    async exportCheckpoint(sessionId) {
        return this.upstream.call('_oi/checkpoint/export', { sessionId });
    }
    async seedRestoredSessionState(sessionId, emitLoadedTurnId) {
        try {
            const doc = await this.exportCheckpoint(sessionId);
            this.usage.seedBaselineFromCheckpoint(sessionId, doc);
            if (doc.session.title) {
                this.titles.markExistingTitle(sessionId, doc.session.title);
            }
            if (emitLoadedTurnId) {
                const latestEventId = findLatestTurnEventId(doc);
                if (latestEventId) {
                    this.sendNotification('session/update', {
                        sessionId,
                        update: {
                            sessionUpdate: 'session_info_update',
                            _meta: { lody: { turnId: formatTurnId(latestEventId) } },
                        },
                    });
                }
            }
        }
        catch {
            // Best-effort restore metadata seeding
        }
    }
    async syncPostTurnMetadata(sessionId) {
        if (this.usageSyncInFlight.has(sessionId))
            return;
        this.usageSyncInFlight.add(sessionId);
        try {
            const doc = await this.exportCheckpoint(sessionId);
            const fallbackModel = this.sessions.get(sessionId)?.currentModelId ?? '';
            this.usage.syncFromCheckpoint(sessionId, doc, fallbackModel);
            const latestEventId = findLatestTurnEventId(doc);
            if (latestEventId) {
                this.sendNotification('session/update', {
                    sessionId,
                    update: {
                        sessionUpdate: 'session_info_update',
                        _meta: { lody: { turnId: formatTurnId(latestEventId) } },
                    },
                });
            }
        }
        catch {
            // Never fail a settled turn due to optional telemetry sync
        }
        finally {
            this.usageSyncInFlight.delete(sessionId);
        }
    }
    handleUpstreamCancelRequest(params) {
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
            this.activity.decrementPermission(pending.rootSessionId);
            if (pending.isSubagent) {
                this.finishSubagentPermissionMirror(pending.upstreamId, 'failed');
            }
        }
        this.sendNotification('$/cancel_request', {
            ...params,
            requestId: downstreamId,
        });
    }
    async onUpstreamNotification(msg) {
        if (msg.method === '$/cancel_request') {
            this.handleUpstreamCancelRequest(msg.params);
            return;
        }
        if (msg.method !== 'session/update' || !isRecord(msg.params)) {
            return;
        }
        const sessionId = typeof msg.params['sessionId'] === 'string' ? msg.params['sessionId'] : '';
        const update = isRecord(msg.params['update']) ? msg.params['update'] : null;
        if (!sessionId || !update)
            return;
        const kind = typeof update['sessionUpdate'] === 'string' ? update['sessionUpdate'] : '';
        // 1. Subagent lifecycle announcement on parent session
        if (kind === 'subagent_update') {
            const res = await this.subagents.handleSubagentUpdate(sessionId, update);
            if (res) {
                this.activity.setSubagentRunning(res.rootSessionId, res.childSessionId, res.running);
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
            const existingMeta = isRecord(update['_meta']) ? update['_meta'] : {};
            const existingLody = isRecord(existingMeta['lody']) ? existingMeta['lody'] : {};
            this.sendNotification('session/update', {
                sessionId,
                update: {
                    ...update,
                    title: classified.title,
                    _meta: {
                        ...existingMeta,
                        lody: {
                            ...existingLody,
                            titleSource: classified.titleSource,
                        },
                    },
                },
            });
            return;
        }
        // 4. Notice translation (preserve 'warning' as well as 'error' and 'info')
        if (kind === 'notice') {
            const severity = update['severity'] === 'error'
                ? 'error'
                : update['severity'] === 'warning'
                    ? 'warning'
                    : 'info';
            const title = typeof update['title'] === 'string' ? update['title'] : '';
            if (!title)
                return;
            const existingMeta = isRecord(update['_meta']) ? update['_meta'] : {};
            const existingLody = isRecord(existingMeta['lody']) ? existingMeta['lody'] : {};
            const noticeMeta = {
                ...existingMeta,
                lody: {
                    ...existingLody,
                    notice: { level: severity, message: title, source: 'oi' },
                },
            };
            this.sendNotification('session/update', {
                sessionId,
                update: this.clientNoticesEnabled
                    ? { ...update, _meta: noticeMeta }
                    : { sessionUpdate: 'session_info_update', _meta: noticeMeta },
            });
            return;
        }
        // 5. Config option updates -> keep full multi-provider model list intact
        if (kind === 'config_option_update' && Array.isArray(update['configOptions'])) {
            this.sendNotification('session/update', {
                sessionId,
                update: {
                    ...update,
                    configOptions: mergeModelConfigOptions(update['configOptions'], this.catalogModels),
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
                void this.syncPostTurnMetadata(sessionId);
            }
            return;
        }
        // 8. Strict allowlist passthrough (prevents unsupported v2/draft updates from crashing Lody's Zod parser)
        if (ALLOWED_PASSTHROUGH_SESSION_UPDATES.has(kind)) {
            const tagged = this.attachLoadReplayTurnId(sessionId, update);
            this.sendNotification('session/update', { sessionId, update: tagged });
        }
    }
    async onUpstreamRequest(req) {
        if (req.method === 'session/request_permission' && isRecord(req.params)) {
            const sessionId = typeof req.params['sessionId'] === 'string' ? req.params['sessionId'] : '';
            const downstreamId = `p-${this.nextDownstreamId++}`;
            if (this.subagents.isChildSession(sessionId)) {
                const rewritten = this.subagents.rewriteChildPermissionRequest(req.id, req.params);
                if (rewritten) {
                    this.pendingDownstreamRequests.set(downstreamId, {
                        downstreamId,
                        upstreamId: req.id,
                        rootSessionId: rewritten.rootSessionId,
                        isSubagent: true,
                        allowOptionIds: rewritten.allowOptionIds,
                    });
                    this.upstreamPermIdToDownstreamId.set(String(req.id), downstreamId);
                    this.activity.incrementPermission(rewritten.rootSessionId);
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
                downstreamId,
                upstreamId: req.id,
                rootSessionId: sessionId,
                isSubagent: false,
                allowOptionIds: extractAllowOptionIds(req.params['options']),
            });
            this.upstreamPermIdToDownstreamId.set(String(req.id), downstreamId);
            if (sessionId)
                this.activity.incrementPermission(sessionId);
            this.writeDownstream({
                jsonrpc: '2.0',
                id: downstreamId,
                method: 'session/request_permission',
                params: req.params,
            });
            return;
        }
        this.upstream.replyError(req.id, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, `Unsupported client method: ${req.method}`);
    }
}
//# sourceMappingURL=proxy.js.map