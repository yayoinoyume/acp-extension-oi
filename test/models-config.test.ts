import { describe, expect, it } from 'vitest';
import {
  buildModelReasoningEfforts,
  filterModelsByProvider,
  mergeModelConfigOptions,
  parseModelProviderFilter,
  parseSessionConfigMeta,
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

  it('builds modelReasoningEfforts for all catalog models', () => {
    const map = buildModelReasoningEfforts([
      { modelId: 'openai/gpt-6.2-sol', name: 'GPT-6.2 Sol', api: 'responses', context: 256000 },
    ]);
    expect(map['openai/gpt-6.2-sol']).toContain('high');
    expect(map['openai/gpt-6.2-sol']).toContain('max');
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
