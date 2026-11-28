import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { contextUsagePresentation, formatCompactionTokens, formatContextTokens } from './context-usage.ts'

describe('上下文圆环投影', () => {
  it('限制圆环比例并按分项切分已占用区间', () => {
    const presentation = contextUsagePresentation({
      usedTokens: 29_400,
      contextWindow: 100_000,
      autoCompactThreshold: 80_000,
      breakdown: {
        systemPromptTokens: 2_000,
        toolTokens: 8_000,
        messageTokens: 19_400,
      },
      details: {
        system: { builtIn: 2_000, custom: 0, mode: 'off' },
        tools: { builtIn: 8_000, mcp: 0 },
        messages: { agents: 0, subagents: 0, skills: 0, context: 19_400 },
      },
    })

    assert.equal(presentation?.percent, 29)
    assert.equal(presentation?.autoCompactPending, false)
    assert.equal(
      Math.round(presentation?.segments.reduce((sum, segment) => sum + segment.width, 0) ?? 0),
      29,
    )
    assert.deepEqual(presentation?.segments.map((segment) => segment.key), [
      'system',
      'tools',
      'messages',
    ])
  })

  it('无效窗口不展示，超窗比例封顶且 token 使用紧凑格式', () => {
    assert.equal(contextUsagePresentation({
      usedTokens: 1,
      contextWindow: 0,
      autoCompactThreshold: 0,
      breakdown: { systemPromptTokens: 0, toolTokens: 0, messageTokens: 1 },
      details: {
        system: { builtIn: 0, custom: 0, mode: 'off' },
        tools: { builtIn: 0, mcp: 0 },
        messages: { agents: 0, subagents: 0, skills: 0, context: 1 },
      },
    }), null)
    assert.equal(contextUsagePresentation({
      usedTokens: 150_000,
      contextWindow: 100_000,
      autoCompactThreshold: 80_000,
      breakdown: { systemPromptTokens: 0, toolTokens: 0, messageTokens: 150_000 },
      details: {
        system: { builtIn: 0, custom: 0, mode: 'off' },
        tools: { builtIn: 0, mcp: 0 },
        messages: { agents: 0, subagents: 0, skills: 0, context: 150_000 },
      },
    })?.percent, 100)
    assert.equal(contextUsagePresentation({
      usedTokens: 85_000,
      contextWindow: 100_000,
      autoCompactThreshold: 80_000,
      breakdown: { systemPromptTokens: 5_000, toolTokens: 10_000, messageTokens: 70_000 },
      details: {
        system: { builtIn: 5_000, custom: 0, mode: 'off' },
        tools: { builtIn: 10_000, mcp: 0 },
        messages: { agents: 0, subagents: 0, skills: 0, context: 70_000 },
      },
    })?.autoCompactPending, true)
    assert.equal(formatContextTokens(75_300), '75.3K')
    assert.equal(formatContextTokens(262_000), '262K')
    assert.equal(formatContextTokens(1_000_000), '1M')
  })

  it('压缩记录标明压缩后的预计用量', () => {
    assert.equal(formatCompactionTokens(306_540, 54_760), '307K → 预计 54.8K tokens')
  })
})
