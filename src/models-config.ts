import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { JSON_RPC_ERROR_CODES, RpcError, isRecord, type OiModelInfo } from './types.js';

export const OI_EFFORT_LEVELS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

const VALID_EFFORT_SET = new Set<string>(OI_EFFORT_LEVELS);
const MAX_CONFIG_FILE_BYTES = 16 * 1024 * 1024;

// Built-in oi providers that authenticate via standard env vars (egoist/oi/src/catalog.zig)
const ENV_KEY_TO_PROVIDER: ReadonlyArray<readonly [envKey: string, provider: string]> = [
  ['ANTHROPIC_API_KEY', 'anthropic'],
  ['ANTHROPIC_AUTH_TOKEN', 'anthropic'],
  ['OPENAI_API_KEY', 'openai'],
  ['GEMINI_API_KEY', 'google'],
  ['GOOGLE_API_KEY', 'google'],
  ['GOOGLE_GENERATIVE_AI_API_KEY', 'google'],
  ['DEEPSEEK_API_KEY', 'deepseek'],
  ['OPENROUTER_API_KEY', 'openrouter'],
  ['XAI_API_KEY', 'xai'],
  ['OPENCODE_API_KEY', 'opencode'],
  ['OLLAMA_API_KEY', 'ollama'],
  ['LMSTUDIO_API_KEY', 'lmstudio'],
];

// Do not use .strict() so unknown future optional Core v1 metadata keys stay forward-compatible.
const SessionConfigSchema = z.object({
  version: z.literal(1),
  modelId: z.string().min(1).optional(),
  configOptionValues: z.record(z.union([z.string(), z.boolean()])).default({}),
});

export interface ParsedSessionConfig {
  model?: string;
  mode?: string;
  effort?: string;
  fast?: 'on' | 'off';
}

/**
 * Parses and validates `_meta.lody.sessionConfig` (version 1).
 * `modelId` takes precedence over `configOptionValues.model`.
 * Follows Lody adapter conventions (codex/pi/grok): consumes recognized keys
 * (`model`, `mode`, `effort`, `fast`) and ignores unknown keys for forward-compatibility.
 */
export function parseSessionConfigMeta(params: unknown): ParsedSessionConfig | null {
  if (!isRecord(params) || !isRecord(params['_meta'])) return null;
  const lody = params['_meta']['lody'];
  if (!isRecord(lody) || lody['sessionConfig'] === undefined) return null;

  const parsed = SessionConfigSchema.safeParse(lody['sessionConfig']);
  if (!parsed.success) {
    throw new RpcError(
      JSON_RPC_ERROR_CODES.INVALID_PARAMS,
      `Invalid _meta.lody.sessionConfig: ${parsed.error.issues.map((i) => i.message).join('; ')}`
    );
  }

  const { modelId, configOptionValues } = parsed.data;
  const result: ParsedSessionConfig = {};

  if (modelId !== undefined) {
    result.model = modelId;
  } else if (configOptionValues['model'] !== undefined) {
    if (typeof configOptionValues['model'] !== 'string' || !configOptionValues['model']) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'sessionConfig.configOptionValues.model must be a non-empty string'
      );
    }
    result.model = configOptionValues['model'];
  }

  if (configOptionValues['mode'] !== undefined) {
    if (typeof configOptionValues['mode'] !== 'string') {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'sessionConfig.configOptionValues.mode must be a string'
      );
    }
    result.mode = configOptionValues['mode'];
  }

  if (configOptionValues['effort'] !== undefined) {
    if (typeof configOptionValues['effort'] !== 'string') {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'sessionConfig.configOptionValues.effort must be a string'
      );
    }
    result.effort = configOptionValues['effort'];
  }

  if (configOptionValues['fast'] !== undefined) {
    const fastVal = configOptionValues['fast'];
    if (fastVal === true || fastVal === 'on') {
      result.fast = 'on';
    } else if (fastVal === false || fastVal === 'off') {
      result.fast = 'off';
    } else {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        'sessionConfig.configOptionValues.fast must be boolean or "on"/"off"'
      );
    }
  }

  return Object.keys(result).length > 0 ? result : null;
}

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

function providerOf(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash > 0 ? modelId.slice(0, slash) : 'default';
}

/** Resolves home directory respecting `env.HOME` / `env.USERPROFILE` first (matching `oi/src/util.zig:99-121`). */
export function resolveHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv =
    process.platform === 'win32'
      ? env['USERPROFILE']?.trim() || env['HOME']?.trim()
      : env['HOME']?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

function resolveXdgPath(
  xdgEnvKey: string,
  fallbackSubdir: string,
  filename: string,
  env: NodeJS.ProcessEnv = process.env
): string {
  const xdg = env[xdgEnvKey]?.trim();
  if (xdg && xdg.length > 0) return path.join(xdg, 'oi', filename);
  const home = resolveHomeDir(env);
  return home ? path.join(home, fallbackSubdir, 'oi', filename) : '';
}

export function oiConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveXdgPath('XDG_CONFIG_HOME', '.config', 'config.json', env);
}

export function oiCatalogPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolveXdgPath('XDG_CACHE_HOME', '.cache', 'catalog.json', env);
}

function oiCacheFilePath(filename: string, env: NodeJS.ProcessEnv = process.env): string {
  return resolveXdgPath('XDG_CACHE_HOME', '.cache', filename, env);
}

function readJsonFileSafe(file: string): unknown {
  if (!file) return undefined;
  try {
    const st = statSync(file);
    if (!st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return undefined;
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

export function parseModelProviderFilter(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(/[,;\s]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
  );
}

export function filterModelsByProvider(
  models: readonly OiModelInfo[],
  providers: ReadonlySet<string>
): OiModelInfo[] {
  if (providers.size === 0) return [...models];
  return models.filter((model) => providers.has(providerOf(model.modelId)));
}

/** Per-model controls oi itself knows: reasoning efforts and the Fast toggle. */
export interface OiModelControls {
  effortValues: string[];
  fastMode?: boolean;
}

/**
 * Evaluates Fast mode availability matching `egoist/oi/src/catalog.zig:129-139,185-188`:
 * - `codex` on OpenAI Responses API always supports Fast (`service_tier`).
 * - Otherwise `meta.fast` must be an object with `tier === 'fast' | 'priority'`.
 * - `anthropic` / `anthropic-messages` only accepts `tier === 'fast'`.
 * - `google` / `gemini` APIs never support Fast.
 */
function inferFastMode(providerId: string, api: string, rawFast: unknown): boolean {
  const normApi = api.toLowerCase();
  if (
    providerId === 'codex' &&
    (normApi === 'responses' || normApi === 'openai-responses' || normApi === '')
  ) {
    return true;
  }
  if (!isRecord(rawFast)) return false;
  const tier = typeof rawFast['tier'] === 'string' ? rawFast['tier'] : '';
  if (tier !== 'fast' && tier !== 'priority') return false;
  if (providerId === 'vercel') return true;
  if (normApi.includes('google') || normApi.includes('gemini')) return false;
  if (normApi.includes('anthropic') && tier !== 'fast') return false;
  return true;
}

export interface LoadedOiConfigState {
  configuredProviders: Set<string>;
  modelControls: Map<string, OiModelControls>;
}

/**
 * Loads oi's provider scope and per-model controls in a single pass across:
 * 1. Cache catalogs (`catalog.json`, `codex-catalog.json`, `grok-catalog.json`)
 * 2. Global `~/.config/oi/config.json` and optional project `<cwd>/.oi/config.json`
 * 3. Active env-var providers (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.) so
 *    declaring a custom provider in `config.json` never hides env/subscription providers.
 */
export function loadOiConfigState(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string
): LoadedOiConfigState {
  const configuredProviders = new Set<string>();
  const modelControls = new Map<string, OiModelControls>();
  const providerApis = new Map<string, string>();

  const mergeProviderModels = (
    providerId: string,
    provider: unknown,
    isUserOverride: boolean
  ): void => {
    if (!isRecord(provider)) return;
    if (typeof provider['api'] === 'string' && provider['api']) {
      providerApis.set(providerId, provider['api']);
    }
    if (!isRecord(provider['models'])) return;
    const providerApi = providerApis.get(providerId) ?? '';
    for (const [modelId, meta] of Object.entries(provider['models'])) {
      if (!modelId || !isRecord(meta)) continue;
      const key = `${providerId}/${modelId}`;
      const existing = modelControls.get(key);
      const modelApi = typeof meta['api'] === 'string' ? meta['api'] : providerApi;

      const hasEffortsField = Array.isArray(meta['efforts']);
      const hasReasoningField = typeof meta['reasoning'] === 'boolean';
      const hasFastField = meta['fast'] !== undefined;

      const declaredEfforts = hasEffortsField
        ? (meta['efforts'] as unknown[]).filter(
            (entry): entry is string =>
              typeof entry === 'string' && VALID_EFFORT_SET.has(entry)
          )
        : [];

      let effortValues: string[];
      if (declaredEfforts.length > 0) {
        effortValues = declaredEfforts;
      } else if (hasReasoningField) {
        effortValues = meta['reasoning'] === true ? [...OI_EFFORT_LEVELS] : [];
      } else if (hasEffortsField) {
        effortValues = [];
      } else if (isUserOverride && existing) {
        // Preserve catalog effortValues when user config only overrides unrelated fields (e.g. images)
        effortValues = existing.effortValues;
      } else {
        effortValues = [];
      }

      let fastMode: boolean;
      if (hasFastField) {
        fastMode = inferFastMode(providerId, modelApi, meta['fast']);
      } else if (isUserOverride && existing && existing.fastMode !== undefined) {
        fastMode = existing.fastMode;
      } else {
        fastMode = inferFastMode(providerId, modelApi, undefined);
      }

      modelControls.set(key, { effortValues, fastMode });
    }
  };

  // 1. Load models.dev & subscription catalog caches (and record provider env keys)
  const catalogProviderEnvKeys = new Map<string, string[]>();
  const catalog = readJsonFileSafe(oiCatalogPath(env));
  if (isRecord(catalog)) {
    for (const [providerId, provider] of Object.entries(catalog)) {
      mergeProviderModels(providerId, provider, false);
      if (isRecord(provider) && Array.isArray(provider['env'])) {
        const keys = provider['env'].filter(
          (k): k is string => typeof k === 'string' && k.trim().length > 0
        );
        if (keys.length > 0) catalogProviderEnvKeys.set(providerId, keys);
      }
    }
  }
  for (const subProvider of ['codex', 'grok'] as const) {
    const subCatalog = readJsonFileSafe(oiCacheFilePath(`${subProvider}-catalog.json`, env));
    if (isRecord(subCatalog)) {
      if (isRecord(subCatalog['models'])) {
        mergeProviderModels(subProvider, subCatalog, false);
        configuredProviders.add(subProvider);
      } else if (isRecord(subCatalog[subProvider])) {
        mergeProviderModels(subProvider, subCatalog[subProvider], false);
        configuredProviders.add(subProvider);
      }
    }
  }

  // 2. Load global config.json and project .oi/config.json (field-level merge)
  const configPaths = [oiConfigPath(env)];
  if (cwd) {
    configPaths.push(path.join(cwd, '.oi', 'config.json'));
  }

  for (const cfgPath of configPaths) {
    const config = readJsonFileSafe(cfgPath);
    if (isRecord(config) && isRecord(config['providers'])) {
      for (const [providerId, provider] of Object.entries(config['providers'])) {
        if (!providerId) continue;
        configuredProviders.add(providerId);
        mergeProviderModels(providerId, provider, true);
      }
    }
  }

  // 3. Whenever configuredProviders is non-empty (from config.json or subscription caches),
  //    still retain any built-in or catalog providers authenticated via environment variables.
  if (configuredProviders.size > 0) {
    for (const [envKey, providerId] of ENV_KEY_TO_PROVIDER) {
      const val = env[envKey];
      if (typeof val === 'string' && val.trim().length > 0) {
        configuredProviders.add(providerId);
      }
    }
    for (const [providerId, envKeys] of catalogProviderEnvKeys) {
      if (envKeys.some((k) => typeof env[k] === 'string' && env[k]!.trim().length > 0)) {
        configuredProviders.add(providerId);
      }
    }
  }

  return { configuredProviders, modelControls };
}

export function loadConfiguredProviders(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string
): Set<string> {
  return loadOiConfigState(env, cwd).configuredProviders;
}

export function loadOiModelControls(
  env: NodeJS.ProcessEnv = process.env,
  cwd?: string
): Map<string, OiModelControls> {
  return loadOiConfigState(env, cwd).modelControls;
}

/**
 * Resolves the model-picker scope:
 * - `OI_MODEL_PROVIDERS=*` → the whole oi catalog;
 * - an explicit list → exactly those providers;
 * - unset → providers from oi's config + active env/subscription providers,
 *   or the whole catalog when none are declared.
 */
export function resolveModelProviderFilter(
  raw: string | undefined,
  configuredProviders: ReadonlySet<string>
): Set<string> {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '*') return new Set();
  if (trimmed.length > 0) return parseModelProviderFilter(trimmed);
  return new Set(configuredProviders);
}

/**
 * Builds Lody's standard `_meta.lody.modelCapabilities` v1 payload (`{ version: 1, models }`),
 * matching `pi`/`claude`/`codex` adapters and `readAcpModelCapabilitiesMeta`:
 * - No proprietary `sourceVersion` field.
 * - Unknown models are omitted (stay `unknown` in Lody rather than fabricating 7 effort levels).
 * - Returns `undefined` when no model has known controls.
 */
export function buildModelCapabilitiesMeta(
  models: readonly OiModelInfo[],
  controls: ReadonlyMap<string, OiModelControls>,
  currentModelId?: string
):
  | {
      version: 1;
      models: Record<string, { effortValues: string[]; fastMode?: boolean }>;
    }
  | undefined {
  const declaredModels: Record<string, { effortValues: string[]; fastMode?: boolean }> =
    Object.create(null);
  let count = 0;

  const add = (modelId: string): void => {
    if (!modelId || Object.prototype.hasOwnProperty.call(declaredModels, modelId)) return;
    const control = controls.get(modelId);
    if (!control) return;
    declaredModels[modelId] = {
      effortValues: [...control.effortValues],
      ...(control.fastMode !== undefined ? { fastMode: control.fastMode } : {}),
    };
    count += 1;
  };

  for (const model of models) {
    if (model.modelId) add(model.modelId);
  }
  if (currentModelId) add(currentModelId);

  if (count === 0) return undefined;
  return { version: 1, models: { ...declaredModels } };
}

/**
 * Clamps a configured effort value to the active model's allowed ladder matching
 * `egoist/oi/src/catalog.zig:147-169`: exact match, else highest allowed effort
 * `<= want`, else the lowest allowed effort.
 */
function clampEffortToAllowed(want: string, allowedEfforts: readonly string[]): string {
  if (allowedEfforts.includes(want)) return want;
  const wantRank = OI_EFFORT_LEVELS.indexOf(want as (typeof OI_EFFORT_LEVELS)[number]);
  if (wantRank >= 0) {
    let best = '';
    let bestRank = -1;
    for (const effort of allowedEfforts) {
      const rank = OI_EFFORT_LEVELS.indexOf(effort as (typeof OI_EFFORT_LEVELS)[number]);
      if (rank >= 0 && rank <= wantRank && rank > bestRank) {
        best = effort;
        bestRank = rank;
      }
    }
    if (best) return best;
  }
  return allowedEfforts[0]!;
}

/**
 * Merges the filtered `_oi/models` catalog into `configOptions` AND aligns the
 * `effort` and `fast` options with the active model's real controls when known
 * (matching `claude`/`codex` adapter conventions).
 */
export function mergeModelConfigOptions(
  rawConfigOptions: unknown,
  catalogModels: readonly OiModelInfo[],
  controls?: ReadonlyMap<string, OiModelControls>
): unknown[] {
  if (!Array.isArray(rawConfigOptions)) return [];

  const currentModelId = extractCurrentModelId(rawConfigOptions);
  const activeControl = currentModelId && controls ? controls.get(currentModelId) : undefined;

  const out: unknown[] = [];

  for (const opt of rawConfigOptions) {
    if (!isRecord(opt)) {
      out.push(opt);
      continue;
    }

    if (opt['id'] === 'model' && opt['type'] === 'select' && catalogModels.length > 0) {
      const currentValue = typeof opt['currentValue'] === 'string' ? opt['currentValue'] : '';
      const groups = new Map<string, SelectOptionItem[]>();
      const seen = new Set<string>();

      const addModel = (modelId: string, name: string) => {
        if (!modelId || seen.has(modelId)) return;
        seen.add(modelId);
        const prov = providerOf(modelId);
        let list = groups.get(prov);
        if (!list) {
          list = [];
          groups.set(prov, list);
        }
        list.push({ value: modelId, name: name || modelId });
      };

      for (const m of catalogModels) {
        addModel(m.modelId, m.name || m.modelId);
      }
      if (currentValue && !seen.has(currentValue)) {
        addModel(currentValue, currentValue);
      }

      const groupedOptions: SelectOptionGroup[] = Array.from(groups.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([provider, options]) => ({
          group: provider,
          name: provider,
          options,
        }));

      out.push({ ...opt, options: groupedOptions });
      continue;
    }

    if (opt['id'] === 'effort' && opt['type'] === 'select' && activeControl) {
      if (activeControl.effortValues.length === 0) {
        // Non-reasoning model: omit effort selector so configOptions agrees with modelCapabilities
        continue;
      }
      const allowed = new Set(activeControl.effortValues);
      const rawOpts = Array.isArray(opt['options']) ? opt['options'] : [];
      const filteredOpts = rawOpts.filter(
        (entry) => isRecord(entry) && typeof entry['value'] === 'string' && allowed.has(entry['value'])
      );
      const currentVal = typeof opt['currentValue'] === 'string' ? opt['currentValue'] : '';
      const nextCurrent = clampEffortToAllowed(currentVal, activeControl.effortValues);
      out.push({
        ...opt,
        currentValue: nextCurrent,
        options:
          filteredOpts.length > 0
            ? filteredOpts
            : activeControl.effortValues.map((v) => ({ value: v, name: v })),
      });
      continue;
    }

    if (opt['id'] === 'fast' && activeControl && activeControl.fastMode === false) {
      // Model does not support Fast mode: omit selector
      continue;
    }

    out.push(opt);
  }

  return out;
}

export function extractCurrentModelId(configOptions: unknown): string | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  for (const opt of configOptions) {
    if (isRecord(opt) && opt['id'] === 'model' && typeof opt['currentValue'] === 'string') {
      return opt['currentValue'];
    }
  }
  return undefined;
}

export function extractCurrentModeId(configOptions: unknown): string | undefined {
  if (!Array.isArray(configOptions)) return undefined;
  for (const opt of configOptions) {
    if (isRecord(opt) && opt['id'] === 'mode' && typeof opt['currentValue'] === 'string') {
      return opt['currentValue'];
    }
  }
  return undefined;
}
