export const JSON_RPC_ERROR_CODES = {
    PARSE_ERROR: -32700,
    INVALID_REQUEST: -32600,
    METHOD_NOT_FOUND: -32601,
    INVALID_PARAMS: -32602,
    INTERNAL_ERROR: -32603,
    REQUEST_CANCELLED: -32800,
    RESOURCE_NOT_FOUND: -32002,
    UNSUPPORTED_VERSION: -32022,
};
export class RpcError extends Error {
    code;
    data;
    constructor(code, message, data) {
        super(message);
        this.name = 'RpcError';
        this.code = code;
        this.data = data;
    }
    toErrorObject() {
        return this.data !== undefined
            ? { code: this.code, message: this.message, data: this.data }
            : { code: this.code, message: this.message };
    }
}
export function isRecord(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
export function mergeLodyMeta(existingMeta, lodyPatch) {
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
//# sourceMappingURL=types.js.map