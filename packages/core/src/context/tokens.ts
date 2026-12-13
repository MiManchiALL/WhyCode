import type { ModelMessage } from 'ai'
import type { ModelCapabilities } from '../providers/registry.ts'

/**
 * Token 计量不在本地分词，算法见 docs/agent/context.md。
 * 优先以最后一次 API usage 为基线并粗估后续增量；没有基线时估算完整请求组成。
 */

/** 粗估一段文本的 token 数：CJK 字符 /1.7，其余 /4（保守混合估计） */
export function estimateTextTokens(text: string): number {
  // 代码和命令输出常有很长的 ASCII 前缀。计入 CJK 的三个区间都在 BMP 内。
  const start = text.search(/[\u3040-\uffff]/)
  if (start < 0) return Math.ceil(text.length / 4)
  let cjk = 0
  for (let index = start; index < text.length; index++) {
    const code = text.charCodeAt(index)
    if (code < 0x3040) continue
    if (code <= 0x30ff || (code >= 0x4e00 && code <= 0x9fff) || (code >= 0xac00 && code <= 0xd7af)) cjk++
  }
  const other = text.length - cjk
  return Math.ceil(cjk / 1.7 + other / 4)
}

/**
 * Provider 在消息块上附带的签名、加密推理载荷等协议元数据不是提示词正文。
 * 它们的真实影响由下一次 API usage 覆盖，字符长度不能作为本地 token 估算依据。
 */
function modelContentForEstimate(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const { providerOptions: _providerOptions, ...content } = value as Record<string, unknown>
  return content
}

function modelPartForEstimate(part: unknown): unknown {
  const content = modelContentForEstimate(part) as Record<string, unknown>
  if (content.type !== 'tool-result' || !content.output) return content
  return {
    ...content,
    output: modelContentForEstimate(content.output),
  }
}

/** 粗估单条消息（含 tool call/result 的可见 JSON 开销） */
export function estimateMessageTokens(message: ModelMessage): number {
  return estimateContentTokens(message.content)
}

function estimateContentTokens(content: ModelMessage['content']): number {
  if (typeof content === 'string') {
    return estimateTextTokens(content) + 4
  }
  let total = 4
  for (const part of content) {
    if (
      part.type === 'image'
      || (part.type === 'file' && part.mediaType.startsWith('image/'))
    ) {
      // Base64 长度不是视觉 token；按 2048px PDF/截图的实测量级留更保守预算。
      total += 3_000
      continue
    }
    if (part.type === 'tool-result' && part.output.type === 'content') {
      total += estimateTextTokens(JSON.stringify({
        ...(modelPartForEstimate(part) as Record<string, unknown>),
        output: {
          ...(modelContentForEstimate(part.output) as Record<string, unknown>),
          value: [],
        },
      }))
      for (const item of part.output.value) {
        total += item.type === 'file' && item.mediaType.startsWith('image/')
          ? 3_000
          : estimateTextTokens(JSON.stringify(modelContentForEstimate(item)))
      }
      continue
    }
    // 统一按 stringify 估：文本部分即正文，工具部分包含名称、参数或结果 JSON。
    total += estimateTextTokens(JSON.stringify(modelPartForEstimate(part)))
  }
  return total
}

/** 粗估一组已经投影到 Provider 边界的消息。 */
export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
}

/** 只计正文的净变化。投影可能重排消息或移除宿主字段，未改变的工具结果无需再次序列化。 */
export function estimateMessageTokenDelta(
  before: readonly ModelMessage[],
  after: readonly ModelMessage[],
): number {
  const counts = new Map<ModelMessage['content'], number>()
  const length = Math.max(before.length, after.length)
  for (let index = 0; index < length; index++) {
    const previous = before[index]?.content
    const next = after[index]?.content
    if (previous === next) continue
    if (previous !== undefined) counts.set(previous, (counts.get(previous) ?? 0) - 1)
    if (next !== undefined) counts.set(next, (counts.get(next) ?? 0) + 1)
  }
  let delta = 0
  for (const [content, count] of counts) {
    if (count) delta += count * estimateContentTokens(content)
  }
  return delta
}

export interface TokenBaseline {
  /** Provider 对已覆盖消息报告的输入用量及可用的输出用量。 */
  usageTokens: number
  /** 已覆盖的消息数，也是待估算的第一条消息下标。 */
  coveredMessageCount: number
}

/**
 * 当前请求压力的唯一口径：有 usage 时取 Provider 基线并估算其后增量；
 * 尚无 usage 时才以 System、工具目录等固定开销加全部消息粗估兜底。
 */
export function estimateContextTokens(
  messages: ModelMessage[],
  baseline: TokenBaseline | null,
  fallbackOverheadTokens = 0,
): number {
  if (!baseline) {
    return Math.max(0, fallbackOverheadTokens) + estimateMessagesTokens(messages)
  }
  let total = baseline.usageTokens
  for (let i = baseline.coveredMessageCount; i < messages.length; i++) {
    total += estimateMessageTokens(messages[i]!)
  }
  return total
}

type CompactCapacity = Pick<ModelCapabilities, 'contextWindow' | 'maxOutput'>

export function compactOutputBudget({ contextWindow, maxOutput }: CompactCapacity): number {
  return Math.min(maxOutput, Math.max(21_000, Math.floor(contextWindow * 0.08)))
}

export function autoCompactThreshold(capabilities: ModelCapabilities): number {
  const buffer = Math.max(13_000, Math.round(capabilities.contextWindow * 0.07))
  return capabilities.contextWindow - compactOutputBudget(capabilities) - buffer
}

export function compactTailBudget(capabilities: CompactCapacity): number {
  return Math.floor((capabilities.contextWindow - compactOutputBudget(capabilities)) * 0.16)
}
