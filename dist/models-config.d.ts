import { type OiModelInfo } from './types.js';
export declare const OI_EFFORT_LEVELS: readonly ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
export interface ParsedSessionConfig {
    model?: string;
    mode?: string;
    effort?: string;
    fast?: 'on' | 'off';
}
/**
 * Parses and validates `_meta.lody.sessionConfig` (version 1).
 * `modelId` takes precedence over `configOptionValues.model`.
 * Unknown or malformed configOptionValues keys fail with `-32602` (invalidParams).
 */
export declare function parseSessionConfigMeta(params: unknown): ParsedSessionConfig | null;
export interface SelectOptionItem {
    value: string;
    name: string;
    description?: string;
}
export interface SelectOptionGroup {
    group: string;
    name: string;
    options: SelectOptionItem[];
}
/**
 * Parses `OI_MODEL_PROVIDERS` (comma/space separated provider ids, e.g. "cpamp")
 * into an allowlist for the advertised model catalog. An empty set keeps every
 * provider from `_oi/models` (the default, backward compatible).
 */
export declare function parseModelProviderFilter(raw: string | undefined): Set<string>;
/** Keeps only models whose provider (text before the first `/`) is allowlisted. */
export declare function filterModelsByProvider(models: readonly OiModelInfo[], providers: ReadonlySet<string>): OiModelInfo[];
export declare function mergeModelConfigOptions(rawConfigOptions: unknown, catalogModels: readonly OiModelInfo[]): unknown[];
export declare function buildModelReasoningEfforts(catalogModels: readonly OiModelInfo[], currentModelId?: string): Record<string, string[]>;
export declare function extractCurrentModelId(configOptions: unknown): string | undefined;
