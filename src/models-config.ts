import { readFileSync } from 'node:fs';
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

const SUPPORTED_CONFIG_KEYS = new Set(['model', 'mode', 'effort', 'fast']);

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
 * Unknown or malformed configOptionValues keys fail with `-32602` (invalidParams).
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
  for (const key of Object.keys(configOptionValues)) {
    if (!SUPPORTED_CONFIG_KEYS.has(key)) {
      throw new RpcError(
        JSON_RPC_ERROR_CODES.INVALID_PARAMS,
        `Unsupported sessionConfig option: "${key}"`
      );
    }
  }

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

/**
 * Parses `OI_MODEL_PROVIDERS` (comma/space separated provider ids, e.g. "cpamp")
 * into an allowlist for the advertised model catalog. An empty set keeps every
 * provider from `_oi/models` (the default, backward compatible).
 */
export function parseModelProviderFilter(raw: string | undefined): Set<string> {
  if (!raw) return new Set();
  return new Set(
    raw
      .split(/[,;\s]+/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
  );
}

/** Keeps only models whose provider (text before the first `/`) is allowlisted. */
export function filterModelsByProvider(
  models: readonly OiModelInfo[],
  providers: ReadonlySet<string>
): OiModelInfo[] {
  if (providers.size === 0) return [...models];
  return models.filter((model) => providers.has(providerOf(model.modelId)));
}

/** `$XDG_CONFIG_HOME/oi/config.json`, else `~/.config/oi/config.json`. */
export function oiConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env['XDG_CONFIG_HOME']?.trim();
  if (xdg && xdg.length > 0) return path.join(xdg, 'oi', 'config.json');
  return path.join(os.homedir(), '.config', 'oi', 'config.json');
}

/**
 * Providers the user declared in oi's own config file. This is the "models"
 * config a user edits, so it doubles as the default model-picker scope: a
 * setup that only defines `cpamp` should not advertise oi's 8000-model
 * models.dev catalog. Returns an empty set when the file is missing, unreadable
 * or declares no providers (callers then keep the full catalog).
 */
export function loadConfiguredProviders(env: NodeJS.ProcessEnv = process.env): Set<string> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(oiConfigPath(env), 'utf8'));
    if (!isRecord(parsed) || !isRecord(parsed['providers'])) return new Set();
    return new Set(Object.keys(parsed['providers']).filter((id) => id.length > 0));
  } catch {
    return new Set();
  }
}

/**
 * Resolves the model-picker scope:
 * - `OI_MODEL_PROVIDERS=*` → the whole oi catalog;
 * - an explicit list → exactly those providers;
 * - unset → providers from oi's own `config.json`, or the whole catalog when it
 *   declares none (backward compatible).
 */
export function resolveModelProviderFilter(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env
): Set<string> {
  const trimmed = raw?.trim() ?? '';
  if (trimmed === '*') return new Set();
  if (trimmed.length > 0) return parseModelProviderFilter(trimmed);
  return loadConfiguredProviders(env);
}

export function mergeModelConfigOptions(
  rawConfigOptions: unknown,
  catalogModels: readonly OiModelInfo[]
): unknown[] {
  if (!Array.isArray(rawConfigOptions)) return [];
  if (catalogModels.length === 0) return rawConfigOptions;

  return rawConfigOptions.map((opt) => {
    if (!isRecord(opt) || opt['id'] !== 'model' || opt['type'] !== 'select') {
      return opt;
    }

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

    return {
      ...opt,
      options: groupedOptions,
    };
  });
}

export function buildModelReasoningEfforts(
  catalogModels: readonly OiModelInfo[],
  currentModelId?: string
): Record<string, string[]> {
  const map: Record<string, string[]> = {};
  const levels = [...OI_EFFORT_LEVELS];
  for (const m of catalogModels) {
    if (m.modelId) {
      map[m.modelId] = levels;
    }
  }
  if (currentModelId && !map[currentModelId]) {
    map[currentModelId] = levels;
  }
  return map;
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
