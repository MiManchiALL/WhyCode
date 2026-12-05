import { prepareImageAttachmentForModel, removeImageAttachmentFiles, type PreparedImage } from '../attachments/renditions.ts'
import { importImageAttachments } from '../attachments/storage.ts'
import type { ImageDetail } from '../attachments/types.ts'
import type { ToolResult } from './tool.ts'

export interface ImageToolSession {
  attachmentDirectory: string
  sessionId: string
}

export async function imageToolResult(
  source: { name: string; bytes: Uint8Array; description?: string },
  session: ImageToolSession,
  signal: AbortSignal,
  detail: ImageDetail,
): Promise<ToolResult> {
  const attachments = await importImageAttachments(
    [{ kind: 'bytes', name: source.name, bytes: source.bytes }],
    session.attachmentDirectory, session.sessionId, signal,
  )
  const imageTransform = { detail }
  try {
    const image = await prepareImageAttachmentForModel(session.attachmentDirectory, attachments[0]!, signal, imageTransform)
    const dimensions = describeDimensions(image)
    return {
      data: source.description ? `${source.description}\n${dimensions}` : dimensions,
      isError: false,
      attachments,
      imageTransform,
    }
  } catch (error) {
    await removeImageAttachmentFiles(session.attachmentDirectory, attachments).catch(() => {})
    throw error
  }
}

function describeDimensions(image: PreparedImage): string {
  const size = `${image.width}×${image.height}`
  const source = image.autoOriented ? '转正后的原图' : '原图'
  const x = image.modelToSourceScaleX
  const y = image.modelToSourceScaleY
  if (x === 1 && y === 1) return image.autoOriented ? `${source}尺寸 ${size}` : `图片尺寸 ${size}`
  const scale = x === y
    ? `坐标乘 ${Number(x.toFixed(6))}`
    : `x 乘 ${Number(x.toFixed(6))}、y 乘 ${Number(y.toFixed(6))}`
  return `${source} ${image.sourceWidth}×${image.sourceHeight}，显示为 ${size}。${scale} 可换算为${source}坐标。`
}
