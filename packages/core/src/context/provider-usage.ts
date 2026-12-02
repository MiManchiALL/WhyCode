import type { LanguageModelUsage, ModelMessage } from 'ai'
import { projectInstructionsVersion } from '../instructions/project.ts'
import type { ProviderProtocol } from '../providers/catalog.ts'
import type { ConversationMessage, ProviderContextUsage } from './user-turn.ts'

/** Chat 适配器会把缺失的 completion_tokens 填成 0，单步的原始 usage 保留了两者的区别。 */
export function reportedOutputTokens(usage: LanguageModelUsage, protocol: ProviderProtocol): number | undefined {
  if (protocol === 'openai-chat' && usage.outputTokens === 0 && usage.raw && usage.raw.completion_tokens == null) {
    return undefined
  }
  return usage.outputTokens
}

/** 用量随模型答复一起提交；宿主随后追加的工具结果仍需估算。 */
export function attachProviderUsage(response: ConversationMessage[], providerUsage: ProviderContextUsage): void {
  const index = response.findLastIndex(message => message.role === 'assistant')
  if (index < 0) return
  const message = response[index]!
  response[index] = { ...message, whycode: { ...message.whycode, providerUsage } }
}

/** 项目指令位于规范历史首部，更新时同样会替换已保存回合的前缀。 */
export function usageInstructionsVersion(messages: readonly ModelMessage[]): string | null {
  return messages[0] ? projectInstructionsVersion(messages[0]) : null
}

export function retainedTokenBaseline(messages: readonly ConversationMessage[], modelId: string) {
  const instructionsVersion = usageInstructionsVersion(messages)
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    const usage = message.whycode?.providerUsage
    if (message.role !== 'assistant' || !usage || usage.modelId !== modelId
      || usage.instructionsVersion !== instructionsVersion) continue
    return {
      ...usage,
      usageTokens: usage.inputTokens + (usage.outputTokens ?? 0),
      // 只有输入用量时，回复本身也属于待估算的增量。
      coveredMessageCount: usage.outputTokens === undefined ? i : i + 1,
    }
  }
  return null
}

/** 改写了已计量的前缀时，只移除对应的 Provider 用量。 */
export function withoutProviderUsage(message: ConversationMessage): ConversationMessage {
  if (!message.whycode?.providerUsage) return message
  const { whycode, ...plain } = message
  const { providerUsage: _usage, ...rest } = whycode
  return Object.keys(rest).length ? { ...plain, whycode: rest } : plain
}
