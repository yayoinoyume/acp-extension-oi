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
/** `$XDG_CONFIG_HOME/oi/config.json`, else `~/.config/oi/config.json`. */
export declare function oiConfigPath(env?: NodeJS.ProcessEnv): string;
/**
 * Providers the user declared in oi's own config file. This is the "models"
 * config a user edits, so it doubles as the default model-picker scope: a
 * setup that only defines `cpamp` should not advertise oi's 8000-model
 * models.dev catalog. Returns an empty set when the file is missing, unreadable
 * or declares no providers (callers then keep the full catalog).
 */
export declare function loadConfiguredProviders(env?: NodeJS.ProcessEnv): Set<string>;
/**
 * Resolves the model-picker scope:
 * - `OI_MODEL_PROVIDERS=*` → the whole oi catalog;
 * - an explicit list → exactly those providers;
 * - unset → providers from oi's own `config.json`, or the whole catalog when it
 *   declares none (backward compatible).
 */
export declare function resolveModelProviderFilter(raw: string | undefined, env?: NodeJS.ProcessEnv): Set<string>;
/** Per-model controls oi itself knows: reasoning efforts and the Fast toggle. */
export interface OiModelControls {
    effortValues: string[];
    fastMode?: boolean;
}
/** `$XDG_CACHE_HOME/oi/catalog.json`, else `~/.cache/oi/catalog.json`. */
export declare function oiCatalogPath(env?: NodeJS.ProcessEnv): string;
/**
 * Reads oi's own per-model metadata (`efforts`, `reasoning`, `fast`) from the
 * user config (custom providers) and the models.dev catalog cache. `_oi/models`
 * only reports id/name/api/context, so this is where the real controls live.
 */
export declare function loadOiModelControls(env?: NodeJS.ProcessEnv): Record<string, OiModelControls>;
/**
 * Builds the Lody session-response metadata for every advertised model:
 * the current `modelCapabilities` v1 declaration plus the legacy
 * `modelReasoningEfforts` map, both from oi's real per-model controls.
 */
export declare function buildModelControlMeta(models: readonly OiModelInfo[], controls: Record<string, OiModelControls>, currentModelId?: string): {
    modelReasoningEfforts: Record<string, string[]>;
    modelCapabilities: {
        version: 1;
        sourceVersion: string;
        models: Record<string, {
            effortValues: string[];
            fastMode?: boolean;
        }>;
    };
};
export declare function mergeModelConfigOptions(rawConfigOptions: unknown, catalogModels: readonly OiModelInfo[]): unknown[];
export declare function extractCurrentModelId(configOptions: unknown): string | undefined;
