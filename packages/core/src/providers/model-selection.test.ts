import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getModelEntry } from './registry.ts'
import { normalizeModelSettings, providerOptionsForSelection } from './model-selection.ts'

describe('模型请求选项', () => {
  it('default 不覆盖厂商参数，显式档位按 Responses 与 Messages 协议翻译', () => {
    const gpt = getModelEntry('openai:gpt-6.2-sol')
    assert.deepEqual(providerOptionsForSelection(gpt, { reasoningEffort: 'default' }), {
      openai: { forceReasoning: true, reasoningSummary: 'auto', store: false },
    })
    assert.deepEqual(providerOptionsForSelection(gpt, { reasoningEffort: 'xhigh' }), {
      openai: {
        forceReasoning: true,
        reasoningSummary: 'auto',
        store: false,
        reasoningEffort: 'xhigh',
      },
    })

    const claude = getModelEntry('anthropic:claude-sonnet-4-6')
    assert.deepEqual(providerOptionsForSelection(claude, { reasoningEffort: 'medium' }), {
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'adaptive' },
        effort: 'medium',
      },
    })
  })

  it('OpenAI Chat 兼容厂商使用各自 provider key 的 reasoning_effort', () => {
    const gemini = getModelEntry('google:gemini-3.8-flash')
    assert.deepEqual(providerOptionsForSelection(gemini, { reasoningEffort: 'low' }), {
      google: {
        extra_body: {
          google: { thinking_config: { include_thoughts: true } },
        },
        reasoningEffort: 'low',
      },
    })

    const deepseek = getModelEntry('deepseek:deepseek-v4-pro')
    assert.deepEqual(providerOptionsForSelection(deepseek, { reasoningEffort: 'max' }), {
      deepseek: {
        thinking: { type: 'enabled' },
        reasoningEffort: 'max',
      },
    })
  })

  it('不支持的档位回到默认，绕过 UI 强传时仍 fail-closed', () => {
    const gemini = getModelEntry('google:gemini-3.8-flash')
    const settings = { reasoningEffort: 'low', fastMode: true } as const
    assert.deepEqual(normalizeModelSettings(gemini.capabilities, settings), { reasoningEffort: 'low' })
    assert.throws(() => providerOptionsForSelection(gemini, settings), /不支持快速模式/)
    assert.throws(
      () => providerOptionsForSelection(gemini, { reasoningEffort: 'max' }),
      /不支持推理强度 max/,
    )
  })

  it('不支持的推理档位不可选，Terra 保留官方 none 档位', () => {
    for (const [modelId, invalid] of [
      ['openai:gpt-6.2-astra', 'none'],
      ['openai:gpt-6.2-astra', 'minimal'],
      ['openai:gpt-6.2-sol', 'none'],
      ['openai:gpt-6.2-sol', 'minimal'],
      ['google:gemini-4-argon', 'minimal'],
      ['google:gemini-3.8-flash', 'minimal'],
    ] as const) {
      const model = getModelEntry(modelId)
      assert.equal(normalizeModelSettings(model.capabilities, { reasoningEffort: invalid }).reasoningEffort, 'default')
      assert.throws(() => providerOptionsForSelection(model, { reasoningEffort: invalid }), /不支持推理强度/)
    }
    const terra = getModelEntry('openai:gpt-6.1-terra')
    const settings = { reasoningEffort: 'none', fastMode: true } as const
    assert.deepEqual(normalizeModelSettings(terra.capabilities, settings), settings)
  })
})
