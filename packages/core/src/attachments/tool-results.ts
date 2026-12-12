import type { ModelMessage, ToolResultPart } from 'ai'
import { createImageAttachmentReference } from './references.ts'
import type { ImageAttachment, ImageTransform } from './types.ts'

type ToolMessage = Extract<ModelMessage, { role: 'tool' }>
type ContentOutput = Extract<ToolResultPart['output'], { type: 'content' }>

/** 仅在需要改写多模态结果时复制消息，纯文本工具历史由各请求只读共享。 */
export function projectToolContent(
  message: ToolMessage,
  project: (output: ContentOutput, toolCallId: string) => ToolResultPart['output'],
): ToolMessage {
  let content: ToolMessage['content'] | undefined
  for (let index = 0; index < message.content.length; index++) {
    const part = message.content[index]!
    if (part.type !== 'tool-result' || part.output.type !== 'content') continue
    const output = project(part.output, part.toolCallId)
    if (output === part.output) continue
    content ??= [...message.content]
    content[index] = { ...part, output }
  }
  return content ? { ...message, content } : message
}

export interface ImageToolResult {
  toolCallId: string
  attachments: readonly ImageAttachment[]
  transform: ImageTransform
}

/** 把视觉字节绑定到原始 tool_call_id；持久历史不再伪造 user 消息。 */
export function attachImagesToToolResults(
  messages: readonly ModelMessage[],
  imageResults: readonly ImageToolResult[],
): ModelMessage[] {
  if (imageResults.length === 0) return [...messages]
  const pending = new Map<string, ImageToolResult>()
  for (const result of imageResults) {
    if (pending.has(result.toolCallId)) {
      throw new Error(`图片工具结果重复：${result.toolCallId}`)
    }
    pending.set(result.toolCallId, result)
  }

  const attached = new Set<string>()
  const output = messages.map((message): ModelMessage => {
    if (message.role !== 'tool') return message
    return {
      ...message,
      content: message.content.map((part) => {
        if (part.type !== 'tool-result') return part
        const imageResult = pending.get(part.toolCallId)
        if (!imageResult) return part
        if (attached.has(part.toolCallId)) {
          throw new Error(`工具结果 ID 不唯一：${part.toolCallId}`)
        }
        attached.add(part.toolCallId)
        return withImages(part, imageResult)
      }),
    }
  })

  const missing = [...pending.keys()].filter((toolCallId) => !attached.has(toolCallId))
  if (missing.length > 0) {
    throw new Error(`找不到图片对应的工具结果：${missing.join(', ')}`)
  }
  return output
}

function withImages(part: ToolResultPart, result: ImageToolResult): ToolResultPart {
  const existing = part.output.type === 'content'
    ? part.output.value
    : [{ type: 'text' as const, text: toolOutputText(part.output) }]
  return {
    ...part,
    output: {
      type: 'content',
      value: [
        ...existing,
        ...result.attachments.map(attachment => ({
          type: 'file' as const,
          data: {
            type: 'data' as const,
            data: createImageAttachmentReference(attachment.storageName, result.transform),
          },
          filename: attachment.storageName,
          mediaType: attachment.mediaType,
        })),
      ],
    },
  }
}

export function toolOutputText(output: ToolResultPart['output']): string {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return output.value
    case 'execution-denied':
      return output.reason ?? '工具调用被拒绝。'
    case 'json':
    case 'error-json':
      return JSON.stringify(output.value)
    case 'content':
      return output.value.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n')
  }
}
