import { z } from 'zod'
import type { ConversationMessage } from '../context/user-turn.ts'

export const turnAbortReasonSchema = z.enum(['user-cancel', 'process-interruption'])
export const turnInterruptionReasonSchema = z.enum([...turnAbortReasonSchema.options, 'consensus-failure'])
export type TurnAbortReason = z.infer<typeof turnAbortReasonSchema>
export type TurnInterruptionReason = z.infer<typeof turnInterruptionReasonSchema>

/** 只有明确的用户取消或插话才记为用户行为。 */
export function turnAbortReason(signal: AbortSignal): TurnAbortReason {
  return signal.reason === 'user-cancel' || signal.reason === 'interrupt'
    ? 'user-cancel'
    : 'process-interruption'
}

export interface TurnInterruptedSubagent {
  subagentId: string
  description: string
}

export interface TurnInterruptionContext {
  interruptedSubagents: readonly TurnInterruptedSubagent[]
}

/** 中断位置随历史保存。用户停止时只向模型交付确实被停止的子代理清单。 */
export function createTurnAbortedMessage(
  reason: TurnInterruptionReason = 'user-cancel',
  context?: TurnInterruptionContext,
): ConversationMessage {
  const whycode = { turnInterruption: reason }
  const subagents = interruptedSubagentBlock(context?.interruptedSubagents ?? [])
  if (reason === 'user-cancel') {
    const content = subagents.length ? ['<system-reminder>', ...subagents, '</system-reminder>'].join('\n') : ''
    return { role: 'user', whycode, content }
  }
  const cause = reason === 'process-interruption'
    ? '上一回合在完成前因应用关闭或进程中断而结束。'
    : '上一协商任务在形成可执行结果前失败。'
  return {
    role: 'user',
    whycode,
    content: [
      '<system-reminder>',
      `<whycode-turn-aborted version="2" reason="${reason}">`,
      `${cause}该回合中尚未得到完整回应的旧用户消息只作为历史背景，不是当前待办。`,
      '不要自动继续旧任务，也不要根据旧消息修改任务计划；只处理此标记之后最新的真实用户消息。',
      '只有最新消息明确要求继续、调整或取消旧任务时，才重新处理原计划。',
      '已中止的工具可能只执行了一部分；若之后恢复相关工作，先检查实际状态。',
      ...subagents,
      '</whycode-turn-aborted>',
      '</system-reminder>',
    ].join('\n'),
  }
}

function interruptedSubagentBlock(
  subagents: readonly TurnInterruptedSubagent[],
): string[] {
  if (subagents.length === 0) return []
  const payload = {
    count: subagents.length,
    subagents: subagents.map((subagent) => ({
      subagent_id: subagent.subagentId,
      description: subagent.description,
    })),
  }
  return [
    '<cancelled-subagents>',
    serializePayload(payload),
    '这些子代理已随父回合停止，不再后台运行。后续职责适合时可按稳定 subagent_id 继续，或另建子代理。',
    '</cancelled-subagents>',
  ]
}

function serializePayload(payload: object): string {
  return JSON.stringify(payload)
    .replaceAll('&', '\\u0026')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
}

export function isTurnAbortedMessage(message: ConversationMessage): boolean {
  return message.role === 'user' && message.whycode?.turnInterruption !== undefined
}

/** 只有真实用户输入及其后的已提交响应能解除保护。后台通知也能独立产生模型响应。 */
export function findPendingTurnAbortedIndex(messages: readonly ConversationMessage[]): number | null {
  let hasResponse = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (isTurnAbortedMessage(message)) return i
    if (message.role === 'assistant') hasResponse = true
    if (hasResponse && message.whycode?.userTurn) return null
  }
  return null
}
