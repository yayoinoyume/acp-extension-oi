import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildModelCapabilitiesMeta,
  filterModelsByProvider,
  loadOiConfigState,
  mergeModelConfigOptions,
  parseModelProviderFilter,
  parseSessionConfigMeta,
  resolveModelProviderFilter,
} from '../src/models-config.js';
import { JSON_RPC_ERROR_CODES, RpcError } from '../src/types.js';

describe('models-config', () => {
  it('merges full multi-provider catalog into provider groups and syncs active model effort/fast controls', () => {
    const raw = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'anthropic/claude-opus-5-5',
        options: [{ value: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5' }],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'high',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
      {
        id: 'fast',
        name: 'Fast',
        type: 'select',
        currentValue: 'off',
        options: [
          { value: 'off', name: 'Off' },
          { value: 'on', name: 'On' },
        ],
      },
    ];
    const controls = new Map([
      ['anthropic/claude-opus-5-5', { effortValues: ['low', 'high'], fastMode: false }],
    ]);
    const merged = mergeModelConfigOptions(
      raw,
      [
        { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', api: 'anthropic', context: 200000 },
        { modelId: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', api: 'responses', context: 256000 },
        { modelId: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', api: 'completions', context: 128000 },
      ],
      controls
    );
    const modelOpt = merged[0] as { options: Array<{ group: string; options: unknown[] }> };
    expect(modelOpt.options.map((g) => g.group)).toEqual(['anthropic', 'deepseek', 'openai']);
    const effortOpt = merged.find((o) => (o as { id?: string }).id === 'effort') as {
      options: Array<{ value: string }>;
    };
    expect(effortOpt.options.map((o) => o.value)).toEqual(['low', 'high']);
    expect(merged.find((o) => (o as { id?: string }).id === 'fast')).toBeUndefined();
  });

  it('gives modelId precedence over configOptionValues.model, ignores unknown keys, and rejects invalid versions/types', () => {
    const parsed = parseSessionConfigMeta({
      _meta: {
        lody: {
          sessionConfig: {
            version: 1,
            modelId: 'openai/gpt-6.2-sol',
            configOptionValues: {
              model: 'anthropic/claude-opus-5-5',
              mode: 'ask',
              effort: 'high',
              fast: true,
              future_unknown_option: 'ignored',
            },
          },
        },
      },
    });
    expect(parsed).toEqual({
      model: 'openai/gpt-6.2-sol',
      mode: 'ask',
      effort: 'high',
      fast: 'on',
    });

    expect(() =>
      parseSessionConfigMeta({
        _meta: {
          lody: {
            sessionConfig: {
              version: 1,
              configOptionValues: { effort: 123 },
            },
          },
        },
      })
    ).toThrow(RpcError);

    try {
      parseSessionConfigMeta({
        _meta: { lody: { sessionConfig: { version: 2, configOptionValues: {} } } },
      });
      expect.unreachable('expected version 2 to throw');
    } catch (err) {
      expect((err as RpcError).code).toBe(JSON_RPC_ERROR_CODES.INVALID_PARAMS);
    }
  });
});

describe('model provider allowlist', () => {
  const models = [
    { modelId: 'cpamp/group/auto-deepseek-flash', name: 'DeepSeek Flash', api: 'responses', context: 1000000 },
    { modelId: 'cpamp/group/auto-glm-5-3-flash', name: 'GLM Flash', api: 'responses', context: 1000000 },
    { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', api: 'anthropic', context: 200000 },
  ];

  it('parses a comma or space separated list', () => {
    expect([...parseModelProviderFilter(' cpamp, openai ')]).toEqual(['cpamp', 'openai']);
    expect([...parseModelProviderFilter('')]).toEqual([]);
  });

  it('keeps only allowlisted providers and keeps everything when empty', () => {
    expect(filterModelsByProvider(models, new Set(['cpamp'])).map((m) => m.modelId)).toEqual([
      'cpamp/group/auto-deepseek-flash',
      'cpamp/group/auto-glm-5-3-flash',
    ]);
    expect(filterModelsByProvider(models, new Set())).toHaveLength(3);
  });
});

describe('provider scope resolution', () => {
  it('uses providers declared in oi config.json plus env-authenticated built-in providers when no env override is set', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-cfg-'));
    try {
      fs.mkdirSync(path.join(tmp, 'oi'));
      fs.writeFileSync(
        path.join(tmp, 'oi', 'config.json'),
        JSON.stringify({ model: 'cpamp/x', providers: { cpamp: { api: 'openai-responses' } } })
      );
      const envOnlyCustom: NodeJS.ProcessEnv = { HOME: tmp, XDG_CONFIG_HOME: tmp };
      const stateCustom = loadOiConfigState(envOnlyCustom);
      expect([...stateCustom.configuredProviders]).toEqual(['cpamp']);
      expect([...resolveModelProviderFilter(undefined, stateCustom.configuredProviders)]).toEqual(['cpamp']);
      expect([...resolveModelProviderFilter('*', stateCustom.configuredProviders)]).toEqual([]);
      expect([...resolveModelProviderFilter('openai,anthropic', stateCustom.configuredProviders)]).toEqual([
        'openai',
        'anthropic',
      ]);

      const envWithOpenAI: NodeJS.ProcessEnv = { HOME: tmp, XDG_CONFIG_HOME: tmp, OPENAI_API_KEY: 'sk-test' };
      const stateWithOpenAI = loadOiConfigState(envWithOpenAI);
      expect([...stateWithOpenAI.configuredProviders].sort()).toEqual(['cpamp', 'openai']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps the full catalog when oi config declares no providers', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-cfg-'));
    try {
      const env: NodeJS.ProcessEnv = { HOME: tmp, XDG_CONFIG_HOME: tmp };
      const state = loadOiConfigState(env);
      expect([...resolveModelProviderFilter(undefined, state.configuredProviders)]).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('oi per-model controls', () => {
  it('merges catalog cache, global config, and project .oi/config.json at field level with exact oi fast semantics', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-controls-'));
    try {
      const cfgDir = path.join(tmp, 'config', 'oi');
      const cacheDir = path.join(tmp, 'cache', 'oi');
      const projectDir = path.join(tmp, 'repo');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.mkdirSync(path.join(projectDir, '.oi'), { recursive: true });
      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({
          anthropic: {
            api: 'anthropic-messages',
            models: {
              'claude-fast': { efforts: ['low', 'medium', 'high'], reasoning: true, fast: { tier: 'fast' } },
              'claude-nonfast': { efforts: ['low', 'high'], reasoning: true, fast: { tier: 'priority' } },
            },
          },
          openai: {
            api: 'responses',
            models: {
              'gpt-x': { efforts: ['low', 'high'], fast: { tier: 'priority' } },
            },
          },
          codex: {
            api: 'responses',
            models: {
              'codex-1': { reasoning: true },
            },
          },
          google: {
            api: 'google',
            models: {
              'gemini-x': { reasoning: true, fast: { tier: 'priority' } },
            },
          },
        })
      );
      fs.writeFileSync(
        path.join(cfgDir, 'config.json'),
        JSON.stringify({
          providers: {
            cpamp: {
              api: 'openai-responses',
              models: {
                a: { efforts: ['low', 'high'], images: true, reasoning: true },
                b: { images: true, reasoning: true },
                c: { reasoning: false },
                d: { efforts: ['low'], fast: { tier: 'priority' } },
                e: { efforts: ['low'], fast: false },
              },
            },
            openai: {
              models: {
                // Override only fast: false while preserving catalog efforts via field-level merge
                'gpt-x': { fast: false },
              },
            },
          },
        })
      );
      fs.writeFileSync(
        path.join(projectDir, '.oi', 'config.json'),
        JSON.stringify({
          providers: {
            cpamp: {
              models: {
                a: { fast: { tier: 'priority' } },
              },
            },
          },
        })
      );

      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        XDG_CONFIG_HOME: path.join(tmp, 'config'),
        XDG_CACHE_HOME: path.join(tmp, 'cache'),
      };
      const { modelControls: controls } = loadOiConfigState(env, projectDir);
      // Project .oi/config.json added fast: true while preserving efforts from global config
      expect(controls.get('cpamp/a')).toEqual({ effortValues: ['low', 'high'], fastMode: true });
      expect(controls.get('cpamp/b')?.effortValues).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
      expect(controls.get('cpamp/c')?.effortValues).toEqual([]);
      expect(controls.get('cpamp/d')).toEqual({ effortValues: ['low'], fastMode: true });
      expect(controls.get('cpamp/e')).toEqual({ effortValues: ['low'], fastMode: false });
      // Field-level merge kept catalog efforts ['low', 'high'] while global config disabled fast
      expect(controls.get('openai/gpt-x')).toEqual({ effortValues: ['low', 'high'], fastMode: false });
      // Anthropic fast requires tier === 'fast'; codex on responses defaults fastMode true; google is false
      expect(controls.get('anthropic/claude-fast')?.fastMode).toBe(true);
      expect(controls.get('anthropic/claude-nonfast')?.fastMode).toBe(false);
      expect(controls.get('codex/codex-1')?.fastMode).toBe(true);
      expect(controls.get('google/gemini-x')?.fastMode).toBe(false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('builds Lody modelCapabilities v1 without sourceVersion and omits unknown models', () => {
    const models = [
      { modelId: 'cpamp/a', name: 'A', api: 'responses', context: 1000000 },
      { modelId: 'cpamp/unknown', name: 'Unknown', api: 'responses', context: 1000000 },
    ];
    const controls = new Map([['cpamp/a', { effortValues: ['low', 'high'], fastMode: false }]]);
    const meta = buildModelCapabilitiesMeta(models, controls, 'cpamp/a');
    expect(meta).toEqual({
      version: 1,
      models: {
        'cpamp/a': {
          effortValues: ['low', 'high'],
          fastMode: false,
        },
      },
    });
    expect(buildModelCapabilitiesMeta([models[1]!], controls)).toBeUndefined();
  });

  it('retains env-authenticated built-in and catalog providers when codex-catalog.json exists without config.json', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-sub-env-'));
    try {
      const cacheDir = path.join(tmp, 'cache', 'oi');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(
        path.join(cacheDir, 'codex-catalog.json'),
        JSON.stringify({ models: { 'gpt-codex': { reasoning: true } } })
      );
      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({
          groq: { api: 'openai-completions', env: ['GROQ_API_KEY'], models: { 'llama-3': {} } },
        })
      );
      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        XDG_CONFIG_HOME: path.join(tmp, 'config'),
        XDG_CACHE_HOME: path.join(tmp, 'cache'),
        ANTHROPIC_API_KEY: 'sk-ant',
        GOOGLE_GENERATIVE_AI_API_KEY: 'gm-key',
        GROQ_API_KEY: 'gsk-key',
      };
      const state = loadOiConfigState(env);
      expect([...state.configuredProviders].sort()).toEqual(['anthropic', 'codex', 'google', 'groq']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('treats efforts: [] with reasoning: true as full 7-level ladder and supports vercel gateway fast', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-efforts-vercel-'));
    try {
      const cacheDir = path.join(tmp, 'cache', 'oi');
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({
          openai: {
            api: 'responses',
            models: { 'o-reason': { efforts: [], reasoning: true } },
          },
          vercel: {
            api: 'anthropic-messages',
            models: { 'claude-via-vercel': { fast: { tier: 'priority' } } },
          },
        })
      );
      const env: NodeJS.ProcessEnv = {
        HOME: tmp,
        XDG_CONFIG_HOME: path.join(tmp, 'config'),
        XDG_CACHE_HOME: path.join(tmp, 'cache'),
      };
      const { modelControls } = loadOiConfigState(env);
      expect(modelControls.get('openai/o-reason')?.effortValues).toEqual([
        'none',
        'minimal',
        'low',
        'medium',
        'high',
        'xhigh',
        'max',
      ]);
      expect(modelControls.get('vercel/claude-via-vercel')?.fastMode).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('clamps unsupported effort downward to highest <= want (matching oi catalog.zig) and recognizes ANTHROPIC_AUTH_TOKEN', () => {
    const raw = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'google/gemini-pro',
        options: [{ value: 'google/gemini-pro', name: 'Gemini Pro' }],
      },
      {
        id: 'effort',
        name: 'Effort',
        category: 'thought_level',
        type: 'select',
        currentValue: 'max',
        options: [
          { value: 'low', name: 'Low' },
          { value: 'medium', name: 'Medium' },
          { value: 'high', name: 'High' },
          { value: 'max', name: 'Max' },
        ],
      },
    ];
    const controls = new Map([['google/gemini-pro', { effortValues: ['low', 'medium', 'high'], fastMode: false }]]);
    const merged = mergeModelConfigOptions(
      raw,
      [{ modelId: 'google/gemini-pro', name: 'Gemini Pro', api: 'google', context: 1000000 }],
      controls
    );
    const effortOpt = merged.find((o) => (o as { id?: string }).id === 'effort') as { currentValue: string };
    expect(effortOpt.currentValue).toBe('high');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-ant-tok-'));
    try {
      fs.mkdirSync(path.join(tmp, 'oi'));
      fs.writeFileSync(
        path.join(tmp, 'oi', 'config.json'),
        JSON.stringify({ providers: { cpamp: { api: 'openai-responses' } } })
      );
      const state = loadOiConfigState({ HOME: tmp, XDG_CONFIG_HOME: tmp, ANTHROPIC_AUTH_TOKEN: 'tok-123' });
      expect([...state.configuredProviders].sort()).toEqual(['anthropic', 'cpamp']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
