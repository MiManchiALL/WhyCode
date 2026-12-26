import type { ModelMessage } from 'ai'
import { parseCompactSummaryMessage, type CompactSummaryState } from '../prompts/compact.ts'
import { createTurnAbortedMessage, findPendingTurnAbortedIndex } from '../session/interruption.ts'
import { isCommandTaskNotificationText } from '../tools/background-command/notification.ts'
import { isSubagentSettlementText } from '../subagents/notification.ts'
import { modelMessageText } from '../text.ts'
import { estimateMessageTokens } from './tokens.ts'
import { latestUserTurnIndex, userTurn, type ConversationMessage } from './user-turn.ts'

export interface SummarySource {
  previousSummary: string | null
  completedTurnPrefixSummary: string | null
  messages: ModelMessage[]
  userMessage?: ModelMessage
}

export interface CompactionPreparation {
  carriedHistorySummary: string | null
  carriedTurnPrefixSummary: string | null
  historySource: SummarySource | null
  turnPrefixSource: SummarySource | null
  turnId: string | null
  rollbackStop: ModelMessage | null
  pinnedUser: ModelMessage | null
  pendingControls: ModelMessage[]
  tail: ModelMessage[]
}

/** 旧摘要是结构化前缀，不参与尾部切点选择；正式 turn 身份来自宿主输入。 */
export function prepareCompaction(
  messages: ConversationMessage[],
  keepRecentTokens: number,
  manual = false,
  firstKeptMessage?: ModelMessage,
): CompactionPreparation | null {
  const summary: CompactSummaryState = { historySummary: null, turnPrefixSummary: null, turnId: null }
  const raw = messages.filter(message => {
    if (userTurn(message)) return true
    const parsed = parseCompactSummaryMessage(message)
    if (!parsed) return true
    if (parsed.historySummary) summary.historySummary = parsed.historySummary
    if (parsed.turnPrefixSummary) {
      summary.turnPrefixSummary = parsed.turnPrefixSummary
      summary.turnId = parsed.turnId
    }
    return false
  })
  const interruption = findPendingTurnAbortedIndex(raw)
  const pending = interruption === null ? undefined : raw[interruption]
  const trailingInput = findTrailingTurnInputBatchStart(raw)
  const protectedStart = pending?.whycode?.turnInterruption === 'user-cancel' ? null : interruption
  const turnStart = latestUserTurnIndex(raw)
  // PTL 的切点由原始消息身份指定，重新划分 H/U/P/T，不局部拼接某份摘要的尾部。
  const budgetStart = firstKeptMessage ? raw.indexOf(firstKeptMessage) : pickBudgetStart(raw, keepRecentTokens)
  let tailStart = manual ? raw.length
    : safeBoundaryBefore(raw, Math.min(budgetStart, protectedStart ?? raw.length, trailingInput ?? raw.length))
  let prefixMessages: ModelMessage[] = []
  if (!manual && turnStart >= 0 && turnStart < tailStart) {
    prefixMessages = raw.slice(turnStart + 1, tailStart).filter(message => message !== pending && !isEmptyUserStop(message))
    // U 后没有被移出的工作记录时，把 U 一起留在尾部。
    if (!prefixMessages.length) tailStart = safeBoundaryBefore(raw, turnStart)
  }
  if (!manual && tailStart === 0) return null

  // 越过停止位置时单独携带通知唤醒所需的标记，不为它保留整段后缀。
  const pendingControls = interruption !== null && interruption < tailStart ? [raw[interruption]!] : []
  if (manual && trailingInput !== null) pendingControls.push(...raw.slice(trailingInput).filter(message => !userTurn(message)))
  const splitCurrentTurn = prefixMessages.length > 0
  const turnId = !manual && turnStart >= 0 ? userTurn(raw[turnStart]!)!.id : null
  const sameTurn = turnId !== null && turnId === summary.turnId
  const historyMessages = raw.slice(0, splitCurrentTurn ? turnStart : tailStart)
    .filter(message => !isEmptyUserStop(message) && !pendingControls.includes(message))
  const completedPrefix = sameTurn ? null : summary.turnPrefixSummary
  const historySource = historyMessages.length || completedPrefix || (manual && summary.historySummary)
    ? { previousSummary: summary.historySummary, completedTurnPrefixSummary: completedPrefix, messages: historyMessages }
    : null
  if (!historySource && !splitCurrentTurn) return null
  // 回滚会移除最新用户原文。若切点越过了此前仍有效的停止位置，只带回空标记，子代理清单留给历史摘要。
  const prior = turnId === null ? null : findPendingTurnAbortedIndex(raw, turnStart)
  const rollbackStop = prior !== null && prior < tailStart && raw[prior]!.whycode?.turnInterruption === 'user-cancel'
    ? createTurnAbortedMessage() : null
  return {
    carriedHistorySummary: summary.historySummary,
    carriedTurnPrefixSummary: sameTurn && !splitCurrentTurn ? summary.turnPrefixSummary : null,
    historySource,
    turnPrefixSource: splitCurrentTurn ? {
      previousSummary: sameTurn ? summary.turnPrefixSummary : null,
      completedTurnPrefixSummary: null,
      userMessage: raw[turnStart]!,
      messages: prefixMessages,
    } : null,
    turnId,
    rollbackStop,
    pinnedUser: splitCurrentTurn ? raw[turnStart]! : null,
    pendingControls,
    tail: raw.slice(tailStart),
  }
}

/** 返回完整调用批次的起点，工具结果不能独自成为摘要或尾部。 */
export function pickBudgetStart(messages: readonly ModelMessage[], keepRecentTokens: number): number {
  if (keepRecentTokens <= 0) return messages.length
  let tokens = 0
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isEmptyUserStop(messages[index]!)) continue
    tokens += estimateMessageTokens(messages[index]!)
    if (tokens < keepRecentTokens) continue
    return safeBoundaryBefore(messages, index)
  }
  return 0
}

export function safeBoundaryBefore(messages: readonly ModelMessage[], index: number): number {
  if (index >= messages.length) return messages.length
  const pending = new Set<string>()
  for (let i = 0; i < index; i++) {
    const message = messages[i]!
    if (typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type === 'tool-call') pending.add(part.toolCallId)
      else if (part.type === 'tool-result') pending.delete(part.toolCallId)
    }
  }
  if (pending.size === 0 && messages[index]?.role !== 'tool') return index
  for (let i = index - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'assistant' && typeof message.content !== 'string'
      && message.content.some(part => part.type === 'tool-call' && pending.has(part.toolCallId))) {
      return safeBoundaryBefore(messages, i)
    }
  }
  return 0
}

function isEmptyUserStop(message: ConversationMessage): boolean {
  return message.whycode?.turnInterruption === 'user-cancel' && message.content === ''
}

export function findTrailingTurnInputBatchStart(messages: readonly ModelMessage[]): number | null {
  if (!messages.length || !isPendingTurnInput(messages.at(-1)!)) return null
  let start = messages.length - 1
  while (start > 0 && isPendingTurnInput(messages[start - 1]!)) start--
  return start
}

function isPendingTurnInput(message: ModelMessage): boolean {
  if (message.role !== 'user') return false
  const text = modelMessageText(message)
  return Boolean(userTurn(message)) || isCommandTaskNotificationText(text) || isSubagentSettlementText(text)
}
