import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildModelControlMeta,
  filterModelsByProvider,
  loadConfiguredProviders,
  loadOiModelControls,
  mergeModelConfigOptions,
  parseModelProviderFilter,
  parseSessionConfigMeta,
  resolveModelProviderFilter,
} from '../src/models-config.js';
import { JSON_RPC_ERROR_CODES, RpcError } from '../src/types.js';

describe('models-config', () => {
  it('merges full multi-provider catalog into provider groups', () => {
    const raw = [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'anthropic/claude-opus-5-5',
        options: [{ value: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5' }],
      },
    ];
    const merged = mergeModelConfigOptions(raw, [
      { modelId: 'anthropic/claude-opus-5-5', name: 'Claude Opus 5.5', api: 'anthropic', context: 200000 },
      { modelId: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', api: 'responses', context: 256000 },
      { modelId: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro', api: 'completions', context: 128000 },
    ]);
    const modelOpt = merged[0] as { options: Array<{ group: string; options: unknown[] }> };
    expect(modelOpt.options.map((g) => g.group)).toEqual(['anthropic', 'deepseek', 'openai']);
  });

  it('gives modelId precedence over configOptionValues.model and rejects invalid options', () => {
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
              configOptionValues: { unsupported_key: 'x' },
            },
          },
        },
      })
    ).toThrow(RpcError);

    try {
      parseSessionConfigMeta({
        _meta: { lody: { sessionConfig: { version: 2, configOptionValues: {} } } },
      });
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
    expect([...parseModelProviderFilter(' cpamp, openai ') ]).toEqual(['cpamp', 'openai']);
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
  it('uses providers declared in oi config.json when no env override is set', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-cfg-'));
    try {
      fs.mkdirSync(path.join(tmp, 'oi'));
      fs.writeFileSync(
        path.join(tmp, 'oi', 'config.json'),
        JSON.stringify({ model: 'cpamp/x', providers: { cpamp: { api: 'openai-responses' } } })
      );
      const env = { ...process.env, XDG_CONFIG_HOME: tmp };
      expect([...loadConfiguredProviders(env)]).toEqual(['cpamp']);
      expect([...resolveModelProviderFilter(undefined, env)]).toEqual(['cpamp']);
      expect([...resolveModelProviderFilter('*', env)]).toEqual([]);
      expect([...resolveModelProviderFilter('openai,anthropic', env)]).toEqual(['openai', 'anthropic']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('keeps the full catalog when oi config declares no providers', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-cfg-'));
    try {
      const env = { ...process.env, XDG_CONFIG_HOME: tmp };
      expect([...resolveModelProviderFilter(undefined, env)]).toEqual([]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('oi per-model controls', () => {
  it('reads efforts/fast/images from oi config and catalog cache', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'oi-controls-'));
    try {
      const cfgDir = path.join(tmp, 'config', 'oi');
      const cacheDir = path.join(tmp, 'cache', 'oi');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.mkdirSync(cacheDir, { recursive: true });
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
              },
            },
          },
        })
      );
      fs.writeFileSync(
        path.join(cacheDir, 'catalog.json'),
        JSON.stringify({
          anthropic: {
            api: 'anthropic-messages',
            models: { 'claude-x': { efforts: ['low', 'medium', 'high'], reasoning: true } },
          },
          openai: { api: 'responses', models: { 'gpt-x': { fast: { tier: 'priority' } } } },
        })
      );
      const env = { ...process.env, XDG_CONFIG_HOME: path.join(tmp, 'config'), XDG_CACHE_HOME: path.join(tmp, 'cache') };
      const controls = loadOiModelControls(env);
      expect(controls['cpamp/a']?.effortValues).toEqual(['low', 'high']);
      expect(controls['cpamp/b']?.effortValues).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
      expect(controls['cpamp/c']?.effortValues).toEqual([]);
      expect(controls['cpamp/d']?.effortValues).toEqual(['low']);
      expect(controls['cpamp/d']?.fastMode).toBe(true);
      expect(controls['anthropic/claude-x']?.effortValues).toEqual(['low', 'medium', 'high']);
      expect(controls['openai/gpt-x']?.fastMode).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('builds modelCapabilities and the legacy map from controls', () => {
    const models = [
      { modelId: 'cpamp/a', name: 'A', api: 'responses', context: 1000000 },
      { modelId: 'cpamp/c', name: 'C', api: 'responses', context: 1000000 },
    ];
    const controls = {
      'cpamp/a': { effortValues: ['low', 'high'], fastMode: false },
    };
    const meta = buildModelControlMeta(models, controls, 'cpamp/a');
    expect(meta.modelCapabilities.version).toBe(1);
    expect(meta.modelCapabilities.models['cpamp/a']).toEqual({
      effortValues: ['low', 'high'],
      fastMode: false,
    });
    expect(meta.modelCapabilities.models['cpamp/c']?.effortValues).toEqual([
      'none',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(meta.modelReasoningEfforts['cpamp/a']).toEqual(['low', 'high']);
  });
});
