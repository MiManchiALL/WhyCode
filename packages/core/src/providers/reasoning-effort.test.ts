import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getModelEntry } from './registry.ts'
import {
  normalizeReasoningEffortSelection,
  providerOptionsWithReasoningEffort,
} from './reasoning-effort.ts'

describe('推理强度协议适配', () => {
  it('default 不覆盖厂商参数，显式档位按 Responses 与 Messages 协议翻译', () => {
    const gpt = getModelEntry('openai:gpt-6.2-sol')
    assert.deepEqual(providerOptionsWithReasoningEffort(gpt, 'default'), {
      openai: { forceReasoning: true, reasoningSummary: 'auto', store: false },
    })
    assert.deepEqual(providerOptionsWithReasoningEffort(gpt, 'xhigh'), {
      openai: {
        forceReasoning: true,
        reasoningSummary: 'auto',
        store: false,
        reasoningEffort: 'xhigh',
      },
    })

    const claude = getModelEntry('anthropic:claude-sonnet-4-6')
    assert.deepEqual(providerOptionsWithReasoningEffort(claude, 'medium'), {
      anthropic: {
        cacheControl: { type: 'ephemeral' },
        thinking: { type: 'adaptive' },
        effort: 'medium',
      },
    })
  })

  it('OpenAI Chat 兼容厂商使用各自 provider key 的 reasoning_effort', () => {
    const gemini = getModelEntry('google:gemini-3.8-flash')
    assert.deepEqual(providerOptionsWithReasoningEffort(gemini, 'low'), {
      google: {
        extra_body: {
          google: { thinking_config: { include_thoughts: true } },
        },
        reasoningEffort: 'low',
      },
    })

    const deepseek = getModelEntry('deepseek:deepseek-v4-pro')
    assert.deepEqual(providerOptionsWithReasoningEffort(deepseek, 'max'), {
      deepseek: {
        thinking: { type: 'enabled' },
        reasoningEffort: 'max',
      },
    })
  })

  it('不支持的档位回到默认，绕过 UI 强传时仍 fail-closed', () => {
    const gemini = getModelEntry('google:gemini-3.8-flash')
    assert.equal(normalizeReasoningEffortSelection(gemini.capabilities, 'max'), 'default')
    assert.throws(
      () => providerOptionsWithReasoningEffort(gemini, 'max'),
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
      assert.equal(normalizeReasoningEffortSelection(model.capabilities, invalid), 'default')
      assert.throws(() => providerOptionsWithReasoningEffort(model, invalid), /不支持推理强度/)
    }
    assert.equal(normalizeReasoningEffortSelection(
      getModelEntry('openai:gpt-6.1-terra').capabilities,
      'none',
    ), 'none')
  })
})
