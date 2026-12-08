import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { APICallError, simulateReadableStream, type ModelMessage } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'
import { mockCompactionModel, summaryStream } from '../test-fixtures/compaction.ts'
import { TOOL_RESULT_HEAD_CHARS, TOOL_RESULT_PRUNED, TOOL_RESULT_TAIL_CHARS } from '../context/microcompact.ts'
import type { CoreEvent } from '../events.ts'
import { getModelEntry } from '../providers/registry.ts'
import { buildTool } from '../tools/tool.ts'
import { AgentSession } from './session.ts'

describe('上下文超限的有限恢复', () => {
  it('完整请求低于估算阈值但被供应商拒绝时，压缩后重试且不重放工具', async (t) => {
    let requests = 0
    let writes = 0
    const model = mockCompactionModel({
      summarize: async () => summary(),
      doStream: async () => {
        requests++
        if (requests === 1) return { stream: simulateReadableStream({ chunks: [
          { type: 'tool-call', toolCallId: 'saved', toolName: 'WriteProbe', input: '{}' },
          { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
        ] }) }
        if (requests === 2) return { stream: simulateReadableStream({ chunks: [
          { type: 'text-start', id: 'draft' },
          { type: 'text-delta', id: 'draft', delta: '未完成草稿' },
          { type: 'tool-call', toolCallId: 'incomplete', toolName: 'WriteProbe', input: '{}' },
          { type: 'error', error: overflow() },
        ] }) }
        return finalStep()
      },
    })
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    session.setPermissionMode('auto')
    session.setExtraTools([buildTool({
      name: 'WriteProbe', description: '写入探针', prompt: '测试', inputSchema: z.object({}),
      kind: 'edit', isReadOnly: false,
      execute: async () => { writes++; return { data: '已写入结果', isError: false } },
    })])
    assert.equal(await session.handleUserMessage('先修改再回答'), 'completed')
    assert.equal(requests, 3)
    assert.equal(writes, 1)
    assert.equal(model.summary.doStreamCalls.length, 1)
    assert.match(JSON.stringify(model.regular.doStreamCalls[2]!.prompt), /已写入结果/)
    assert.doesNotMatch(JSON.stringify(model.regular.doStreamCalls[2]!.prompt), /未完成草稿|incomplete/)
    assert.equal(events.filter(event => event.type === 'step-discarded').length, 1)
    assert.equal(events.filter(event => event.type === 'model-request-retry').length, 1)
    const compacted = events.find(event => event.type === 'context-compacted')
    assert.ok(compacted?.type === 'context-compacted' && compacted.postTokens < compacted.preTokens)
  })

  for (const savings of [19_999, 20_000]) {
    it(`保护近期整批工具结果，按旧结果合计净节省 ${savings} tokens 决定是否先剪枝`, async t => {
      const model = mockCompactionModel({ doStream: async () => finalStep(), summarize: async () => summary() })
      const { session, events } = fixture(model)
      t.after(() => session.dispose())
      // ASCII 每四字符约一个 token，填平剪枝标记在 JSON 中的长度以精确控制净差。
      const markerLength = JSON.stringify(TOOL_RESULT_PRUNED).length - 2
      const old = (tokens: number) => 'x'.repeat(TOOL_RESULT_HEAD_CHARS + markerLength + tokens * 4 + TOOL_RESULT_TAIL_CHARS)
      const first = old(10_000)
      const recent = 'a'.repeat(6000) + '刚读到的错误' + 'b'.repeat(6000)
      const last = 'z'.repeat(80_000)
      session.restoreMessageSnapshot([
        { role: 'user', content: '分析日志' },
        { role: 'assistant', content: '旧记录'.repeat(45_000) },
        // 上一轮的 Skill 结果在普通请求中已被替换，剪短存档正文不能计入收益。
        { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'skill', toolName: 'Skill', input: { name: 'demo' } }] },
        { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'skill', toolName: 'Skill',
          output: { type: 'text', value: '旧规范'.repeat(5000) } }] },
        ...readBatch('old', [first, old(savings - 10_000)]),
        ...readBatch('recent', [recent, last]),
      ])
      assert.equal(await session.handleUserMessage('继续'), 'completed')
      const levels = events.filter(event => event.type === 'context-compacted').map(event => event.level)
      assert.deepEqual(levels, savings === 20_000 ? ['micro', 'full'] : ['full'])
      const source = JSON.stringify(model.summary.doStreamCalls[0]!.prompt)
      assert.equal(source.includes(first), savings < 20_000)
      assert.doesNotMatch(source, /刚读到的错误/)
      const resumed = JSON.stringify(model.regular.doStreamCalls[0]!.prompt)
      assert.ok(resumed.includes(recent) && resumed.includes(last))
    })
  }

  it('供应商明确超限时优先剪短旧结果，收益足够就保留近期原文直接恢复', async t => {
    const model = overflowOnceModel()
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    const recent = '近期结果'.repeat(9000)
    session.restoreMessageSnapshot([...readBatch('old', ['x'.repeat(90_000)]), ...readBatch('recent', [recent])])
    assert.equal(await session.handleUserMessage('继续'), 'completed')
    assert.equal(model.summary.doStreamCalls.length, 0)
    assert.ok(JSON.stringify(model.regular.doStreamCalls[1]!.prompt).includes(recent))
    assert.deepEqual(events.filter(event => event.type === 'context-compacted').map(event => event.level), ['micro'])
  })

  it('供应商明确超限且只能剪短尾部时，达到最低收益才放宽保护并恢复', async (t) => {
    const model = overflowOnceModel()
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    session.restoreMessageSnapshot(readBatch('latest', ['x'.repeat(90_000)]))
    assert.equal(await session.handleUserMessage('继续'), 'completed')
    assert.equal(model.regular.doStreamCalls.length, 2)
    assert.equal(model.summary.doStreamCalls.length, 0)
    assert.ok(JSON.stringify(model.regular.doStreamCalls[1]!.prompt).includes(TOOL_RESULT_PRUNED.trim()))
    assert.deepEqual(events.filter(event => event.type === 'context-compacted').map(event => event.level), ['micro'])
  })

  it('供应商明确超限时，尾部节省不足也不改写历史或重试原请求', async t => {
    const model = mockCompactionModel({ doStream: async () => { throw overflow() } })
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    const text = 'x'.repeat(20_000)
    session.restoreMessageSnapshot(readBatch('latest', [text]))
    assert.equal(await session.handleUserMessage('继续'), 'error')
    assert.equal(model.regular.doStreamCalls.length, 1)
    assert.equal(events.some(event => event.type === 'context-compacted'), false)
    assert.ok(JSON.stringify(session.captureMessageSnapshot()).includes(text))
  })

  it('主请求和摘要先后超限时分别计数，摘要尾部原样进入恢复请求', async t => {
    let summaries = 0
    let requests = 0
    const model = mockCompactionModel({
      summarize: async () => {
        if (++summaries === 1) throw new APICallError({
          message: 'prompt is too long: 128100 tokens > 128000 maximum',
          statusCode: 400, url: 'http://localhost/model', requestBodyValues: {},
        })
        return summary('已完成最早任务')
      },
      doStream: async () => {
        if (++requests === 1) throw overflow()
        return finalStep()
      },
    })
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    assert.equal(await session.handleUserMessage('继续'), 'completed')
    assert.equal(requests, 2)
    assert.equal(summaries, 2)
    const retrySummary = JSON.stringify(model.summary.doStreamCalls[1]!.prompt)
    assert.match(retrySummary, /旧任务 0/)
    assert.doesNotMatch(retrySummary, /旧任务 1|旧任务 2/)
    const resumed = JSON.stringify(model.regular.doStreamCalls[1]!.prompt)
    assert.match(resumed, /已完成最早任务/)
    assert.ok(resumed.includes(`旧任务 1：${'x'.repeat(64_000)}`))
    assert.ok(resumed.includes(`旧任务 2：${'x'.repeat(64_000)}`))
    assert.deepEqual(events.filter(event => event.type === 'model-request-retry')
      .map(event => [event.retry, event.maxRetries]), [[1, 3], [1, 1]])
    const compacted = events.find(event => event.type === 'context-compacted')
    assert.ok(compacted?.type === 'context-compacted' && compacted.postTokens < compacted.preTokens)
  })

  it('摘要截断暂停自动压缩后，主请求明确超限仍可强制恢复', async t => {
    let requests = 0
    const model = mockCompactionModel({
      summarize: [summaryStream('<summary>截断', 'length'), summary()],
      doStream: async () => {
        if (++requests === 1) throw overflow()
        return finalStep()
      },
    })
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    await session.compactNow()
    assert.ok(events.some(event => event.type === 'context-compaction' && event.reason === '摘要达到输出上限'))
    assert.equal(await session.handleUserMessage('继续'), 'completed')
    assert.equal(model.summary.doStreamCalls.length, 2)
    assert.equal(requests, 2)
    assert.ok(events.some(event => event.type === 'context-compacted' && event.level === 'full'))
  })

  it('恢复后的请求仍然超限时停止，同一步不再次压缩', async (t) => {
    const model = mockCompactionModel({
      summarize: async () => summary(), doStream: async () => { throw overflow() },
    })
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    assert.equal(await session.handleUserMessage('继续'), 'error')
    assert.equal(model.regular.doStreamCalls.length, 2)
    assert.equal(model.summary.doStreamCalls.length, 1)
    assert.equal(events.filter(event => event.type === 'model-request-retry').length, 1)
  })

  for (const outcome of ['no-history', 'failed-summary', 'larger-summary'] as const) {
    it(`${outcome} 没有实际缩小请求时不重试，并给出原因`, async (t) => {
      const model = mockCompactionModel({
        summarize: async () => {
          if (outcome === 'failed-summary') throw new Error('摘要服务失败')
          return summary('摘要'.repeat(120_000))
        },
        doStream: async () => { throw overflow() },
      })
      const { session, events } = fixture(model)
      t.after(() => session.dispose())
      if (outcome === 'no-history') session.restoreMessageSnapshot([])
      assert.equal(await session.handleUserMessage('继续'), 'error')
      assert.equal(model.regular.doStreamCalls.length, 1)
      assert.equal(model.summary.doStreamCalls.length, outcome === 'no-history' ? 0 : 1)
      assert.equal(events.some(event => event.type === 'model-request-retry'), false)
      assert.equal(events.some(event => event.type === 'context-compacted'), false)
      assert.match(events.findLast(event => event.type === 'error')?.message ?? '', outcome === 'larger-summary'
        ? /压缩后的原始用户输入、保留尾部与必要上下文仍无法缩小请求/ : /未能缩小请求/)
    })
  }

  it('压缩恢复不重置同一步的临时网络错误预算', async (t) => {
    let requests = 0
    const model = mockCompactionModel({
      summarize: async () => summary(),
      doStream: async () => {
        if (++requests === 2) throw overflow()
        throw new APICallError({
          message: '服务暂时不可用', statusCode: 503, url: 'http://localhost/model',
          requestBodyValues: {}, responseHeaders: { 'retry-after': '0' },
        })
      },
    })
    const { session, events } = fixture(model)
    t.after(() => session.dispose())
    assert.equal(await session.handleUserMessage('继续'), 'error')
    assert.equal(requests, 5, '三次网络重试与一次压缩恢复分别有界')
    assert.equal(model.summary.doStreamCalls.length, 1)
    assert.deepEqual(events.filter(event => event.type === 'model-request-retry')
      .map(event => [event.retry, event.maxRetries]), [[1, 3], [1, 1], [2, 3], [3, 3]])
  })

  for (const boundary of ['summary', 'retry'] as const) {
    for (const action of ['stop', 'urgent'] as const) {
      it(`${boundary} 期间 ${action} 会取消旧请求恢复`, async (t) => {
        let requests = 0
        let interrupted = false
        const interrupt = () => {
          if (interrupted) return
          interrupted = true
          if (action === 'stop') session.abort()
          else session.handleUserMessage('改为新的要求', true)
        }
        const model = mockCompactionModel({
          summarize: async () => {
            if (boundary === 'summary') interrupt()
            return summary()
          },
          doStream: async () => {
            if (++requests === 1) throw overflow()
            return finalStep()
          },
        })
        const { session } = fixture(model, event => {
          if (boundary === 'retry' && event.type === 'model-request-retry') interrupt()
        })
        t.after(() => session.dispose())
        assert.equal(await session.handleUserMessage('继续'), action === 'stop' ? 'aborted' : 'completed')
        assert.equal(requests, action === 'stop' ? 1 : 2)
        if (action === 'urgent') assert.match(JSON.stringify(model.regular.doStreamCalls[1]!.prompt), /改为新的要求/)
      })
    }
  }
})

function overflowOnceModel() {
  let requests = 0
  return mockCompactionModel({ doStream: async () => {
    if (++requests === 1) throw overflow()
    return finalStep()
  } })
}

function readBatch(prefix: string, outputs: string[]): ModelMessage[] {
  const calls = outputs.map((_, index) => ({
    type: 'tool-call' as const, toolName: 'ReadFile', toolCallId: `${prefix}-${index}`, input: { path: `${index}.txt` },
  }))
  return [
    { role: 'assistant', content: calls },
    ...calls.map((call, index): ModelMessage => ({ role: 'tool', content: [{
      type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName,
      output: { type: 'text', value: outputs[index]! },
    }] })),
  ]
}

function fixture(model: MockLanguageModelV4, onEvent?: (event: CoreEvent) => void) {
  const events: CoreEvent[] = []
  const session = new AgentSession({
    model: { ...getModelEntry('openai:gpt-6.2-sol'),
      capabilities: { ...getModelEntry('openai:gpt-6.2-sol').capabilities, contextWindow: 128_000, maxOutput: 20_000 },
      create: () => model },
    providerConfig: { apiKey: 'test' },
    promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
    emit: event => { events.push(event); onEvent?.(event) }, requestApproval: async () => ({ approved: true }),
  })
  const history: ModelMessage[] = Array.from({ length: 3 }, (_, index) => [
    { role: 'user' as const, content: `旧任务 ${index}：${'x'.repeat(64_000)}` },
    { role: 'assistant' as const, content: '旧任务已完成。' },
  ]).flat()
  session.restoreMessageSnapshot(history)
  return { session, events }
}

function overflow() {
  return new APICallError({
    message: 'maximum context length exceeded', statusCode: 400,
    url: 'http://localhost/model', requestBodyValues: {},
    responseBody: JSON.stringify({ error: { code: 'context_length_exceeded' } }),
  })
}

const usage = {
  inputTokens: { total: 60_000, noCache: 60_000, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
}

function summary(text = '已完成旧任务，继续处理用户最新要求。') {
  return summaryStream(`<summary>${text}</summary>`)
}

function finalStep() {
  return { stream: simulateReadableStream({ chunks: [
    { type: 'text-start' as const, id: 'answer' },
    { type: 'text-delta' as const, id: 'answer', delta: '已完成。' },
    { type: 'text-end' as const, id: 'answer' },
    { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: undefined }, usage },
  ] }) }
}
