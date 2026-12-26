import { streamText, type FinishReason, type LanguageModel, type LanguageModelUsage, type ModelMessage, type ProviderMetadata, type ToolSet } from 'ai'
import { isDeepStrictEqual } from 'node:util'
import {
  COMPACT_HISTORY_SUMMARY_PROMPT, COMPACT_SYSTEM_PROMPT, COMPACT_TURN_PREFIX_SUMMARY_PROMPT,
  compactSummaryReference, createCompactApplicationContextMessage, createCompactSummaryMessage,
} from '../prompts/compact.ts'
import { applyProjectInstructions, findProjectInstructionsMessage } from '../instructions/project.ts'
import { ModelContextOverflowError, ModelRequestError, readModelStream, withModelRequestRetry, type ModelRequestRetry } from '../providers/model-request.ts'
import type { ModelCapabilities } from '../providers/registry.ts'
import { carryPendingQuestions } from './question-state.ts'
import { findTrailingTurnInputBatchStart, prepareCompaction, type SummarySource } from './compact-boundary.ts'
import { compactionConversation } from './compact-context.ts'
import { COMPACT_PTL_MAX_RETRIES, expandCompactionTail } from './compact-retry.ts'
import { compactOutputBudget, compactTailBudget } from './tokens.ts'
import { withoutProviderUsage } from './provider-usage.ts'
import { carryFileReferences } from '../attachments/file-messages.ts'
import { carryCompactPdfReferences } from '../pdf/messages.ts'
import type { PdfAttachment } from '../pdf/types.ts'
import { carryRecentPdfTurns, latestUserTurnIndex, recentPdfUserTurns, userTurn, withoutConversationMetadata } from './user-turn.ts'
import { dateForSummary } from '../prompts/current-date.ts'

export interface CompactResult { messages: ModelMessage[]; summaryText: string }
export interface CompactOptions {
  model: LanguageModel
  messages: ModelMessage[]
  capabilities: Pick<ModelCapabilities, 'contextWindow' | 'maxOutput'>
  abortSignal: AbortSignal
  mode: 'auto' | 'manual'
  tools?: ToolSet
  taskContext?: string
  pdfAttachments?: readonly PdfAttachment[]
  prepareMessagesForModel?: (messages: ModelMessage[]) => ModelMessage[] | Promise<ModelMessage[]>
  providerOptions?: ProviderMetadata
  onSummaryRequest?: () => void
  onDiagnostic?: (details: SummaryDiagnostic) => void
  onRetry?: (retry: ModelRequestRetry) => void
}
type SummaryKind = 'history' | 'turn-prefix'

export interface SummaryDiagnostic {
  kind: SummaryKind
  durationMs: number
  outputLimit: number
  finishReason?: FinishReason
  outputCount?: number
  reasoningCount?: number
  failure?: string
}

export class SummaryError extends Error {}
export class SummaryOutputLimitError extends SummaryError {}

export function summaryFailureReason(error: unknown): string {
  if (error instanceof SummaryError) return error.message
  if (error instanceof ModelContextOverflowError) return '摘要输入超出上下文窗口'
  if (error instanceof ModelRequestError) return error.shortReason
  return '无法生成摘要'
}

/** 先完成全部摘要和校验，再返回候选链；调用者负责原子保存，失败不采纳任何半份摘要。 */
export async function compactMessages(options: CompactOptions): Promise<CompactResult> {
  const { messages, capabilities } = options
  const conversation = compactionConversation(messages)
  const tailBudget = compactTailBudget(capabilities)
  let preparation = prepareCompaction(conversation, tailBudget, options.mode === 'manual')
  if (!preparation) return { messages: [...messages], summaryText: '' }
  options.abortSignal.throwIfAborted()
  const historyBudget = compactOutputBudget(capabilities)
  let historySummary: string | null = null
  let turnPrefixSummary: string | null = null
  // P 退避未改变 H 的输入时复用本次已生成的 H；只在整次压缩成功后提交。
  let historyResult: { source: SummarySource; text: string } | null = null
  for (let retry = 0; ; retry++) {
    options.abortSignal.throwIfAborted()
    let source = preparation.historySource
    try {
      historySummary = preparation.carriedHistorySummary
      if (source) {
        if (!historyResult || !sameSummarySource(historyResult.source, source)) {
          historyResult = { source, text: await summarizeSource(options, source, 'history', historyBudget) }
        }
        historySummary = historyResult.text
      }
      source = preparation.turnPrefixSource
      turnPrefixSummary = source ? await summarizeSource(
        options, source, 'turn-prefix', Math.max(1, Math.floor(historyBudget / 2)),
      ) : preparation.carriedTurnPrefixSummary
      break
    } catch (error) {
      if (options.abortSignal.aborted || !(error instanceof ModelContextOverflowError)
        || !source || retry >= COMPACT_PTL_MAX_RETRIES) throw error
      const next = expandCompactionTail(conversation, source, tailBudget, error.tokenGap)
      if (!next) throw error
      preparation = next
      options.onRetry?.({ retry: retry + 1, maxRetries: COMPACT_PTL_MAX_RETRIES, delayMs: 0,
        message: '摘要请求超限，已将较新的完整记录移至保留尾部后重试' })
    }
  }
  const rebuilt: ModelMessage[] = [
    ...(historySummary ? [createCompactSummaryMessage({ historySummary, turnPrefixSummary: null, turnId: null })] : []),
    ...(preparation.rollbackStop ? [preparation.rollbackStop] : []),
    ...(preparation.pinnedUser ? [preparation.pinnedUser] : []),
    ...preparation.pendingControls,
    ...preparation.tail.map(withoutProviderUsage),
  ]
  if (!rebuilt.length) return { messages: [...messages], summaryText: '' }
  const root = latestUserTurnIndex(rebuilt)
  if (turnPrefixSummary) {
    rebuilt.splice(root + 1, 0, createCompactSummaryMessage({ historySummary: null, turnPrefixSummary, turnId: preparation.turnId }))
  }
  const sourceRoot = latestUserTurnIndex(messages)
  if (root > 0) {
    // 编辑会截到原文之前，这个前缀也要能独立恢复当时的待答题和附件窗口。
    const before = rebuilt.slice(0, root)
    const history = messages.slice(0, sourceRoot)
    carryCompactedState(before, history, 0)
    carryFileReferences(before, history, 0)
    rebuilt[0] = before[0]!
    rebuilt[root - 1] = before.at(-1)!
  }
  const carrier = turnPrefixSummary ? root + 1 : Math.max(0, root)
  carryCompactedState(rebuilt, messages, carrier)
  carryFileReferences(rebuilt, root > 0 ? messages.slice(sourceRoot) : messages, carrier)
  if (options.pdfAttachments?.length) {
    carryCompactPdfReferences(rebuilt, messages, options.pdfAttachments, sourceRoot, turnPrefixSummary ? root + 1 : null)
  }
  if (options.taskContext) {
    const insertAt = findTrailingTurnInputBatchStart(rebuilt) ?? rebuilt.length
    rebuilt.splice(insertAt, 0, createCompactApplicationContextMessage(options.taskContext))
  }
  return {
    messages: applyProjectInstructions(rebuilt, findProjectInstructionsMessage(messages)),
    summaryText: [historySummary, turnPrefixSummary].filter(Boolean).join('\n\n---\n\n'),
  }
}

function carryCompactedState(target: ModelMessage[], source: readonly ModelMessage[], pdfIndex: number): void {
  carryPendingQuestions(target, source)
  const carrier = carryRecentPdfTurns(target[pdfIndex]!, source)
  if (!isDeepStrictEqual(carrier.whycode.recentUserTurns, recentPdfUserTurns(target))) target[pdfIndex] = carrier
}

async function summarizeSource(
  options: CompactOptions, source: SummarySource, kind: SummaryKind, outputBudget: number,
): Promise<string> {
  options.abortSignal.throwIfAborted()
  const input = summaryContextMessages(source, kind)
  // 声明可以复用缓存，但摘要入口不持有任何执行或输入回调。
  const tools = options.tools && Object.fromEntries(Object.entries(options.tools).map(([name, tool]) => {
    const { execute: _execute, onInputStart: _start, onInputDelta: _delta, onInputAvailable: _available, ...definition } = tool
    return [name, definition]
  })) as ToolSet | undefined
  const prepared = options.prepareMessagesForModel ? await options.prepareMessagesForModel(input) : withoutConversationMetadata(input)
  const prompt = kind === 'history' ? COMPACT_HISTORY_SUMMARY_PROMPT : COMPACT_TURN_PREFIX_SUMMARY_PROMPT
  options.abortSignal.throwIfAborted()
  options.onSummaryRequest?.()
  return withModelRequestRetry(async () => {
    const startedAt = Date.now()
    let finishReason: FinishReason | undefined
    let usage: LanguageModelUsage | undefined
    let failure: string | undefined
    try {
      const result = streamText({
        // 沿用普通请求的默认选择方式；Anthropic SDK 会在 none 下删除工具声明。
        model: options.model, maxRetries: 0, tools, maxOutputTokens: outputBudget,
        system: COMPACT_SYSTEM_PROMPT,
        messages: [...prepared, { role: 'user', content: prompt }],
        abortSignal: options.abortSignal, providerOptions: options.providerOptions,
        onError: () => {}, // readModelStream 统一处理错误，避免 SDK 将请求内容写入控制台。
      })
      let text = ''
      let calledTool = false
      for await (const part of readModelStream(result.fullStream)) {
        if (part.type === 'text-delta') text += part.text
        if (part.type === 'tool-call' || part.type === 'tool-input-start') calledTool = true
        if (part.type === 'finish') {
          finishReason = part.finishReason
          usage = part.totalUsage
        }
      }
      options.abortSignal.throwIfAborted()
      if (finishReason === 'length') throw new SummaryOutputLimitError('摘要达到输出上限')
      if (calledTool) throw new SummaryError('摘要模型试图调用工具')
      if (finishReason === 'content-filter') throw new SummaryError('摘要被模型服务拦截')
      if (finishReason !== 'stop') throw new SummaryError('摘要未正常完成')
      // 摘要本身可能引用 </summary>，取最后一个结束标签。
      const summary = /<summary>([\s\S]*)<\/summary>/u.exec(text)?.[1]?.trim()
      if (!summary) throw new SummaryError('摘要为空或格式不完整')
      return summary
    } catch (error) {
      failure = options.abortSignal.aborted ? '已停止' : summaryFailureReason(error)
      throw error
    } finally {
      options.onDiagnostic?.({
        kind, durationMs: Date.now() - startedAt, outputLimit: outputBudget, finishReason,
        outputCount: usage?.outputTokens, reasoningCount: usage?.outputTokenDetails.reasoningTokens, failure,
      })
    }
  }, options.abortSignal, options.onRetry)
}

function sameSummarySource(left: SummarySource, right: SummarySource): boolean {
  return left.previousSummary === right.previousSummary
    && left.completedTurnPrefixSummary === right.completedTurnPrefixSummary
    && left.userMessage === right.userMessage
    && left.messages.length === right.messages.length
    && left.messages.every((message, index) => message === right.messages[index])
}

function summaryContextMessages(source: SummarySource, kind: SummaryKind): ModelMessage[] {
  const messages: ModelMessage[] = []
  if (source.previousSummary) messages.push(compactSummaryReference(
    kind === 'history' ? 'whycode-previous-history-summary' : 'whycode-previous-turn-prefix-summary', source.previousSummary,
  ))
  if (source.completedTurnPrefixSummary) messages.push(compactSummaryReference(
    'whycode-completed-turn-prefix-summary', source.completedTurnPrefixSummary,
  ))
  if (source.userMessage) messages.push(source.userMessage)
  return [...messages, ...source.messages.map(message => userTurn(message) ? message : dateForSummary(message))]
}
