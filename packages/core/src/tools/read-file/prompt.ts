import { TOOL_IMAGE_ATTACHMENT_MAX_COUNT } from '../../attachments/limits.ts'
import { PDF_TEXT_DEFAULT_PAGES, PDF_VISUAL_MAX_PAGES } from '../../pdf/limits.ts'

export const READ_FILE_TOOL_NAME = 'ReadFile'

export function readFilePrompt(images: boolean, pdfVisual: boolean | undefined): string {
  return [
    '读取文本文件、图片或 PDF。',
    '`path` 可以是相对于当前工作区的路径、绝对路径，或当前会话提供的附件引用（例如 attachment://22222222-2222-4222-8222-222222222222）。',
    '文本带行号，单次最多返回 256 KiB。超限后需要读取后文时，按结果给出的 `offset` 和可选的 `column` 继续。',
    images
      ? `支持读取 PNG、JPEG、WebP 图片，直接作为视觉内容返回。同一步普通图片结果合计最多 ${TOOL_IMAGE_ATTACHMENT_MAX_COUNT} 张。`
      : '当前模型或会话不支持通过本工具读取图片。',
    pdfVisual !== undefined
      ? `一次工具调用最多读取 ${PDF_VISUAL_MAX_PAGES} 页 PDF。省略 \`pages\` 时从第一页读取。${pdfVisual ? '' : `当前模型仅接收提取的文字，默认最多读取 ${PDF_TEXT_DEFAULT_PAGES} 页。扫描页可能无法提取文字。`}`
      : '当前环境未提供 PDF 读取能力。',
    '`offset`、`limit`、`column` 仅用于文本，`pages` 仅用于 PDF。',
  ].join('\n')
}
