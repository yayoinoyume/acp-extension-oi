export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  REQUEST_CANCELLED: -32800,
  RESOURCE_NOT_FOUND: -32002,
  UNSUPPORTED_VERSION: -32022,
} as const;

export class RpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }

  toErrorObject(): JsonRpcErrorObject {
    return this.data !== undefined
      ? { code: this.code, message: this.message, data: this.data }
      : { code: this.code, message: this.message };
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface OiModelInfo {
  modelId: string;
  name: string;
  api: string;
  context: number;
}

export interface OiModelsResponse {
  current: string;
  models: OiModelInfo[];
}

export interface OiCheckpointSession {
  id: string;
  cwd: string;
  head: string;
  title: string;
  created_ns: number;
  parent_session: string;
  spawn_event: string;
  agent: string;
}

export interface OiCheckpointEvent {
  id: string;
  parent_id: string;
  ts_ns: number;
  kind: string;
  plugin_id: string;
  tokens_in: number;
  tokens_out: number;
  tainted: boolean;
  payload: Record<string, unknown>;
}

export interface OiCheckpointChild {
  session: OiCheckpointSession;
  events: OiCheckpointEvent[];
}

export interface OiCheckpointDocument {
  format: string;
  version: number;
  session: OiCheckpointSession;
  events: OiCheckpointEvent[];
  children?: OiCheckpointChild[];
  blobs?: Record<string, string>;
}

export function mergeLodyMeta(
  existingMeta: unknown,
  lodyPatch: Record<string, unknown>
): Record<string, unknown> {
  const meta = isRecord(existingMeta) ? existingMeta : {};
  const lody = isRecord(meta['lody']) ? meta['lody'] : {};
  return {
    ...meta,
    lody: {
      ...lody,
      ...lodyPatch,
    },
  };
}
