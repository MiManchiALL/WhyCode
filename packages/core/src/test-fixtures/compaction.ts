import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { COMPACT_SYSTEM_PROMPT } from '../prompts/compact.ts'

type Stream = NonNullable<ConstructorParameters<typeof MockLanguageModelV4>[0]>['doStream']

/** 普通请求和摘要共用模型，按实际 System 分派各自的响应序列。 */
export function mockCompactionModel(options: { doStream?: Stream; summarize?: Stream }) {
  const regular = new MockLanguageModelV4({ doStream: options.doStream })
  const summary = new MockLanguageModelV4({ doStream: options.summarize })
  const model = new MockLanguageModelV4({
    doStream: call => (isSummaryRequest(call) ? summary : regular).doStream(call),
  })
  return Object.assign(model, { regular, summary })
}

export function isSummaryRequest(call: MockLanguageModelV4['doStreamCalls'][number]) {
  return call.prompt[0]?.role === 'system' && call.prompt[0].content === COMPACT_SYSTEM_PROMPT
}

export function summaryStream(text: string, finish: 'stop' | 'length' = 'stop',
  counts: { total?: number; reasoning?: number } = { total: 10 }) {
  return { stream: simulateReadableStream({ chunks: [
    { type: 'text-start' as const, id: 'summary' },
    { type: 'text-delta' as const, id: 'summary', delta: text },
    { type: 'text-end' as const, id: 'summary' },
    { type: 'finish' as const, finishReason: { unified: finish, raw: undefined }, usage: {
      inputTokens: { total: 100, noCache: 100, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: counts.total, text: undefined, reasoning: counts.reasoning },
    } },
  ] }) }
}
