import type { ModelMessage, ToolResultPart } from 'ai'
import type { ProviderProtocol } from './catalog.ts'

type ToolContentOutput = Extract<ToolResultPart['output'], { type: 'content' }>
type ToolContentPart = ToolContentOutput['value'][number]
type ToolFilePart = Extract<ToolContentPart, { type: 'file' }>

interface ChatImageGroup {
  toolCallId: string
  files: ToolFilePart[]
}

/** OpenAI Chat 的 tool message 只能承载文本；其它协议保留原生多模态工具结果。 */
export function adaptMessagesForProvider(
  messages: readonly ModelMessage[],
  protocol: ProviderProtocol,
): ModelMessage[] {
  if (protocol === 'openai-responses') {
    // Responses 只能重放有 itemId 或加密内容的推理项。SDK 会把其余项的全文写入警告。
    return normalizeResponseMessagesForProvider(messages, protocol).flatMap<ModelMessage>(message => {
      if (message.role !== 'assistant' || !Array.isArray(message.content)) return [message]
      const content = message.content.filter(part => part.type !== 'reasoning'
        || typeof part.providerOptions?.openai?.itemId === 'string'
        || typeof part.providerOptions?.openai?.reasoningEncryptedContent === 'string')
      if (content.length === message.content.length) return [message]
      return content.length ? [{ ...message, content }] : []
    })
  }
  if (protocol !== 'openai-chat') return [...messages]
  const adapted: ModelMessage[] = []
  let index = 0
  while (index < messages.length) {
    const message = messages[index]!
    if (message.role !== 'tool') {
      adapted.push(message)
      index++
      continue
    }

    // 并行工具结果必须连续出现；不能在尚未齐全时插入 user 图片消息。
    const imageGroups: ChatImageGroup[] = []
    while (index < messages.length && messages[index]!.role === 'tool') {
      const toolMessage = messages[index]!
      if (toolMessage.role !== 'tool') throw new Error('工具消息序列发生变化')
      adapted.push(projectToolMessage(toolMessage, imageGroups))
      index++
    }
    if (imageGroups.length > 0) adapted.push(createChatImageMessage(imageGroups))
  }
  return adapted
}

/**
 * Responses 使用 WhyCode 自己的无状态规范历史。少数兼容网关会擅自注入未声明的
 * OpenAI 服务端工具；AI SDK 会同时产生 providerExecuted 调用/结果和一条伪本地
 * NoSuchTool 结果。后者回放时会变成没有配对 function_call 的 output，导致整段
 * 会话永久报 call_id 错误。供应商执行项不属于 WhyCode 工具事实源，因此整组移除。
 */
export function normalizeResponseMessagesForProvider(
  messages: readonly ModelMessage[],
  protocol: ProviderProtocol,
): ModelMessage[] {
  if (protocol !== 'openai-responses') return [...messages]
  const providerCallIds = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === 'tool-call' && part.providerExecuted === true) {
        providerCallIds.add(part.toolCallId)
      }
    }
  }
  if (providerCallIds.size === 0) return [...messages]

  const normalized: ModelMessage[] = []
  for (const message of messages) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      const content = message.content.filter((part) =>
        !referencesToolCall(part, providerCallIds))
      if (content.length > 0) normalized.push({ ...message, content })
      continue
    }
    if (message.role === 'tool') {
      const content = message.content.filter((part) =>
        !referencesToolCall(part, providerCallIds))
      if (content.length > 0) normalized.push({ ...message, content })
      continue
    }
    normalized.push(message)
  }
  return normalized
}

function referencesToolCall(part: object, callIds: ReadonlySet<string>): boolean {
  if (!('toolCallId' in part)) return false
  const toolCallId = part.toolCallId
  return typeof toolCallId === 'string' && callIds.has(toolCallId)
}

function projectToolMessage(
  message: Extract<ModelMessage, { role: 'tool' }>,
  imageGroups: ChatImageGroup[],
): ModelMessage {
  return {
    ...message,
    content: message.content.map((part): typeof part => {
      if (part.type !== 'tool-result' || part.output.type !== 'content') return part
      const files = part.output.value.filter(isImageFile)
      if (files.length === 0) return part
      imageGroups.push({
        toolCallId: part.toolCallId,
        files,
      })
      const text = part.output.value
        .flatMap((item) => item.type === 'text' ? [item.text] : [])
        .join('\n')
      return {
        ...part,
        output: {
          type: 'text' as const,
          value: text || '已返回图片。',
        },
      }
    }),
  }
}

function createChatImageMessage(groups: readonly ChatImageGroup[]): ModelMessage {
  return {
    role: 'user',
    content: groups.flatMap(group => [
      { type: 'text' as const, text: `[工具返回的图片，tool_call_id=${JSON.stringify(group.toolCallId)}]` },
      ...group.files.map(file => ({
        type: 'file' as const,
        data: imageData(file),
        filename: file.filename,
        mediaType: file.mediaType,
      })),
    ]),
  }
}

function isImageFile(part: ToolContentPart): part is ToolFilePart {
  return part.type === 'file' && part.mediaType.startsWith('image/')
}

function imageData(file: ToolFilePart) {
  if (file.data.type === 'data') return file.data.data
  if (file.data.type === 'url') return file.data.url
  throw new Error('OpenAI Chat 工具图片在请求投影前尚未水合')
}
