import type { ModelMessage, ToolResultPart } from 'ai'
import { withQuestionReply } from '../context/question-state.ts'
import type { ConversationMessage } from '../context/user-turn.ts'
import { withPdfAttachmentReferences } from '../pdf/messages.ts'
import type { PdfAttachment } from '../pdf/types.ts'
import type { QuestionReply } from '../user-questions.ts'
import { serverReferenceText } from '../workspace/ssh.ts'
import { withFileReferences } from './file-messages.ts'
import type { FileAttachment } from './files.ts'
import { ANALYZE_IMAGE_TOOL_NAME } from '../tools/analyze-image/prompt.ts'
import { hydrateImageMessages } from './message-storage.ts'
import { projectToolContent } from './tool-results.ts'
import {
  createImageAttachmentIdReference,
  createImageAttachmentReference,
  analyzedImageRefs,
  parseImageAttachmentReference,
} from './references.ts'
import type { ImageAttachment, ImageDeliveryMode } from './types.ts'
import { browserReferenceContext } from './browser-reference.ts'

type ToolContentOutput = Extract<ToolResultPart['output'], { type: 'content' }>
type ToolContentPart = ToolContentOutput['value'][number]

export { dehydrateImageMessages } from './message-storage.ts'

/** 排队、编辑和中断恢复共用同一次附件绑定，正文中的编号不参与解析。 */
export function createUserInputMessage(input: {
  text: string
  attachments?: readonly ImageAttachment[]
  imageDelivery?: ImageDeliveryMode
  pdfAttachments?: readonly PdfAttachment[]
  fileAttachments?: readonly FileAttachment[]
  questionReply?: QuestionReply
}): ConversationMessage {
  const text = serverReferenceText(input.text)
  const message = withPdfAttachmentReferences(input.attachments?.length
    ? createImageUserMessage(text, input.attachments, input.imageDelivery)
    : { role: 'user', content: text }, input.pdfAttachments ?? [])
  const withFiles = withFileReferences(message, input.fileAttachments)
  return input.questionReply ? withQuestionReply(withFiles, input.questionReply) : withFiles
}

export function createImageUserMessage(
  text: string,
  attachments: readonly ImageAttachment[],
  deliveryMode: ImageDeliveryMode = 'native',
): Extract<ConversationMessage, { role: 'user' }> {
  return {
    role: 'user',
    ...(deliveryMode === 'auxiliary' ? { whycode: { auxiliaryImageIds: attachments.map(item => item.id) } } : {}),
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
            text: `${imageContext(attachment, index)}\n[像素需调用 AnalyzeImage。]\n${createImageAttachmentIdReference(attachment.ref)}`,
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
    const ids = auxiliaryImageAnalysisAvailable
      ? new Map(attachmentMetadata?.map(attachment => [attachment.storageName, attachment.ref])) : undefined
    return messages.map(message => stripImagesForNonVisualModel(message, ids))
  }
  return hydrateImageMessages(messages, attachmentDirectory, attachmentMetadata, abortSignal)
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
    const content = message.content.filter(part => {
      if (part.type === 'image' || (part.type === 'file' && part.mediaType.startsWith('image/'))) {
        images.push(part.type === 'file' ? storedImageId(part.data, ids) : undefined)
        return false
      }
      return true
    })
    if (!images.length) return message
    content.push(hiddenImageNotice(images))
    return { ...message, content }
  }
  if (message.role !== 'tool') return message
  return projectToolContent(message, output => {
    const retained: ToolContentOutput['value'] = []
    const images: (string | undefined)[] = []
    for (const item of output.value) {
      if (isToolImagePart(item)) {
        images.push(item.type === 'file' && item.data.type === 'data' ? storedImageId(item.data.data, ids) : undefined)
      } else retained.push(item)
    }
    if (!images.length) return output
    retained.push(hiddenImageNotice(images))
    return retained.every(item => item.type === 'text')
      ? { type: 'text', value: retained.map(item => item.text).join('\n') }
      : { type: 'content', value: retained }
  })
}

/** 返回当前活动模型历史仍直接或间接引用的图片 ID。 */
export function referencedImageAttachmentIds(
  messages: readonly ConversationMessage[],
  attachmentMetadata: readonly ImageAttachment[],
): Set<string> {
  const idByStorageName = new Map(attachmentMetadata.map(attachment => [attachment.storageName, attachment.id]))
  const ids = new Set<string>()
  const analyzed = new Set<string>()
  const collectReference = (value: unknown) => {
    const id = storedImageId(value, idByStorageName)
    if (id) ids.add(id)
  }
  for (const message of messages) {
    if (message.role === 'user') {
      for (const id of message.whycode?.auxiliaryImageIds ?? []) ids.add(id)
      if (typeof message.content !== 'string') {
        for (const part of message.content) if (part.type === 'file') collectReference(part.data)
      }
      continue
    }
    if (message.role !== 'tool') continue
    for (const part of message.content) {
      if (part.type !== 'tool-result') continue
      if (part.toolName === ANALYZE_IMAGE_TOOL_NAME && part.output.type === 'text') {
        for (const ref of analyzedImageRefs(part.output.value)) analyzed.add(ref)
      }
      if (part.output.type !== 'content') continue
      for (const item of part.output.value) {
        if (item.type === 'file' && item.data.type === 'data') collectReference(item.data.data)
      }
    }
  }
  if (analyzed.size) {
    for (const attachment of attachmentMetadata) if (analyzed.has(attachment.ref)) ids.add(attachment.id)
  }
  return ids
}

export function imageDeliveryModeFromMessage(message: ConversationMessage): ImageDeliveryMode | null {
  if (message.role !== 'user' || typeof message.content === 'string') return null
  if (message.whycode?.auxiliaryImageIds?.length) return 'auxiliary'
  return message.content.some(part => part.type === 'file'
    && typeof part.data === 'string' && parseImageAttachmentReference(part.data)) ? 'native' : null
}

function isToolImagePart(part: ToolContentPart): boolean {
  return (part.type === 'file' && part.mediaType.startsWith('image/'))
    || part.type === 'image-data'
    || part.type === 'image-url'
    || part.type === 'image-file-id'
    || part.type === 'image-file-reference'
}
