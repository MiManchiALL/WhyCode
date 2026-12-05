import type { ModelMessage, ToolResultPart } from 'ai'
import {
  dehydrateImageMessages,
  hasStoredImageReferences,
  hydrateImageMessages,
} from './message-storage.ts'
import {
  createImageAttachmentIdReference,
  createImageAttachmentReference,
  findImageAttachmentIdReferences,
  parseImageAttachmentReference,
} from './references.ts'
import type { ImageAttachment, ImageDeliveryMode } from './types.ts'
import { browserReferenceContext } from './browser-reference.ts'

type ToolContentOutput = Extract<ToolResultPart['output'], { type: 'content' }>
type ToolContentPart = ToolContentOutput['value'][number]

export { dehydrateImageMessages, hydrateImageMessages }

export function createImageUserMessage(
  text: string,
  attachments: readonly ImageAttachment[],
  deliveryMode: ImageDeliveryMode = 'native',
): ModelMessage {
  return {
    role: 'user',
    content: [
      ...(text.length > 0 ? [{ type: 'text' as const, text }] : []),
      ...attachments.flatMap((attachment, index) => deliveryMode === 'native'
        ? [
            ...(attachment.source?.kind === 'browser-reference' ? [{
              type: 'text' as const,
              text: imageContext(attachment, index),
            }] : []),
            {
              type: 'file' as const,
              data: createImageAttachmentReference(attachment.storageName),
              filename: attachment.storageName,
              mediaType: attachment.mediaType,
            },
          ]
        : [{
            type: 'text' as const,
            text: `${imageContext(attachment, index)}\n[像素需调用 AnalyzeImage。]\n${createImageAttachmentIdReference(attachment.id)}`,
          }]),
    ],
  }
}

function imageContext(attachment: ImageAttachment, index: number): string {
  const label = `[图片 ${index + 1}：${attachment.name}]`
  return attachment.source?.kind === 'browser-reference'
    ? `${label}\n[原始截图尺寸：${attachment.width}×${attachment.height}]\n${browserReferenceContext(attachment.source)}` : label
}

/** 请求副本适配：视觉模型临时水合，非视觉模型明确降级且不收到图片字节。 */
export async function messagesForModel(
  messages: readonly ModelMessage[],
  supportsImageInput: boolean,
  attachmentDirectory?: string,
  attachmentMetadata?: readonly ImageAttachment[],
  abortSignal?: AbortSignal,
  auxiliaryImageAnalysisAvailable = false,
): Promise<ModelMessage[]> {
  if (!supportsImageInput) {
    const ids = auxiliaryImageAnalysisAvailable ? imageIdsByStorageName(attachmentMetadata ?? []) : undefined
    return messages.map(message => stripImagesForNonVisualModel(message, ids))
  }
  if (!hasStoredImageReferences(messages)) return [...messages]
  if (!attachmentDirectory) throw new Error('视觉模型请求缺少会话附件目录')
  return hydrateImageMessages(
    messages,
    attachmentDirectory,
    attachmentMetadata,
    abortSignal,
  )
}

function imageIdsByStorageName(attachments: readonly ImageAttachment[]) {
  return new Map(attachments.map(attachment => [attachment.storageName, attachment.id]))
}

function storedImageId(value: unknown, ids?: ReadonlyMap<string, string>): string | undefined {
  if (!ids || typeof value !== 'string') return
  const reference = parseImageAttachmentReference(value)
  return reference ? ids.get(reference.storageName) : undefined
}

function hiddenImageNotice(ids: readonly (string | undefined)[]) {
  const text = ids.some(Boolean)
    ? `[可用 AnalyzeImage 查看，附件 ID 按图片顺序排列：${ids.map(id => id ?? '不可用').join('、')}]`
    : `[包含 ${ids.length} 张图片，当前模型不支持识图。]`
  return { type: 'text' as const, text }
}

function stripImagesForNonVisualModel(
  message: ModelMessage,
  ids?: ReadonlyMap<string, string>,
): ModelMessage {
  if (message.role === 'user' && typeof message.content !== 'string') {
    const images: (string | undefined)[] = []
    const content = message.content.flatMap(part => {
      if (part.type === 'image' || (part.type === 'file' && part.mediaType.startsWith('image/'))) {
        images.push(part.type === 'file' ? storedImageId(part.data, ids) : undefined)
        return []
      }
      return [part]
    })
    if (images.length) content.push(hiddenImageNotice(images))
    return { ...message, content }
  }
  if (message.role !== 'tool') return message
  return {
    ...message,
    content: message.content.map((part): typeof part => {
      if (part.type !== 'tool-result' || part.output.type !== 'content') return part
      const retained: ToolContentOutput['value'] = []
      const images: (string | undefined)[] = []
      for (const item of part.output.value) {
        if (isToolImagePart(item)) {
          images.push(item.type === 'file' && item.data.type === 'data' ? storedImageId(item.data.data, ids) : undefined)
        } else retained.push(item)
      }
      if (!images.length) return part
      retained.push(hiddenImageNotice(images))
      if (retained.every(item => item.type === 'text')) {
        return { ...part, output: { type: 'text', value: retained.map(item => item.text).join('\n') } }
      }
      return { ...part, output: { type: 'content', value: retained } }
    }),
  }
}

/** 返回当前活动模型历史仍直接或间接引用的图片 ID。 */
export function referencedImageAttachmentIds(
  messages: readonly ModelMessage[],
  attachmentMetadata: readonly ImageAttachment[],
): Set<string> {
  const idByStorageName = imageIdsByStorageName(attachmentMetadata)
  const ids = new Set<string>()
  const collectText = (text: string) => {
    for (const id of findImageAttachmentIdReferences(text)) ids.add(id)
  }
  const collectReference = (value: unknown) => {
    const id = storedImageId(value, idByStorageName)
    if (id) ids.add(id)
  }
  for (const message of messages) {
    if (message.role === 'user') {
      if (typeof message.content === 'string') {
        collectText(message.content)
        continue
      }
      for (const part of message.content) {
        if (part.type === 'text') collectText(part.text)
        if (part.type === 'file') collectReference(part.data)
      }
      continue
    }
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      if (part.type !== 'tool-result') continue
      if (part.output.type === 'text') collectText(part.output.value)
      if (part.output.type !== 'content') continue
      for (const item of part.output.value) {
        if (item.type === 'text') collectText(item.text)
        if (item.type === 'file' && item.data.type === 'data') {
          collectReference(item.data.data)
        }
      }
    }
  }
  return ids
}

export function imageDeliveryModeFromMessage(
  message: ModelMessage,
): ImageDeliveryMode | null {
  if (message.role !== 'user' || typeof message.content === 'string') return null
  let hasNativeReference = false
  let hasAuxiliaryReference = false
  for (const part of message.content) {
    if (
      part.type === 'text'
      && findImageAttachmentIdReferences(part.text).length > 0
    ) hasAuxiliaryReference = true
    if (
      part.type === 'file'
      && typeof part.data === 'string'
      && parseImageAttachmentReference(part.data)
    ) hasNativeReference = true
  }
  if (hasNativeReference) return 'native'
  return hasAuxiliaryReference ? 'auxiliary' : null
}

function isToolImagePart(part: ToolContentPart): boolean {
  return (part.type === 'file' && part.mediaType.startsWith('image/'))
    || part.type === 'image-data'
    || part.type === 'image-url'
    || part.type === 'image-file-id'
    || part.type === 'image-file-reference'
}
