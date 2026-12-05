import { z } from 'zod'
import { attachmentReferenceId, fileReadKind, isAttachmentReference, parsePageRange } from '../../file-read.ts'
import { PDF_VISUAL_MAX_PAGES } from '../../pdf/limits.ts'
import { buildTool } from '../tool.ts'
import { resolveAllowed, rethrowTargetError } from '../fs-utils.ts'
import type { ImageToolSession } from '../image-result.ts'
import { readImage } from './image.ts'
import { readPdf, type ReadPdfOptions } from './pdf.ts'
import { readText } from './text.ts'
import { READ_FILE_TOOL_NAME, readFilePrompt } from './prompt.ts'

export { READ_FILE_TOOL_NAME } from './prompt.ts'

// 保留正整数校验，省去模型参数中的数值边界。
const optionalPositiveInteger = z.int().min(1).meta({ minimum: undefined, maximum: undefined }).optional()

export interface ReadFileToolOptions {
  image?: ImageToolSession
  pdf?: ReadPdfOptions
}

export function createReadFileTool(options: ReadFileToolOptions = {}) {
  return buildTool({
    name: READ_FILE_TOOL_NAME,
    description: '读取文本、图片或 PDF 文件',
    prompt: readFilePrompt(!!options.image, options.pdf?.supportsVisual),
    inputSchema: z.strictObject({
      path: z.string().min(1).describe('工作区相对路径、绝对路径，或当前会话提供的附件引用'),
      offset: optionalPositiveInteger.describe('文本起始行号，从 1 开始'),
      limit: optionalPositiveInteger.describe('最多读取的文本行数，至少为 1'),
      column: optionalPositiveInteger.describe('起始行内的列号，按 Unicode 码点从 1 计数，省略时从行首读取'),
      pages: z.string().optional().describe('PDF 单页或连续页段，例如 "3"、"1-5"'),
    }).superRefine((input, ctx) => {
      const kind = fileReadKind(input.path)
      if (isAttachmentReference(input.path) && !attachmentReferenceId(input.path)) {
        ctx.addIssue({ code: 'custom', path: ['path'], message: '附件引用必须使用 attachment:// 后接当前会话提供的附件 UUID' })
      }
      for (const key of ['offset', 'limit', 'column'] as const) {
        if (kind !== 'text' && input[key] !== undefined) {
          ctx.addIssue({ code: 'custom', path: [key], message: `${key} 仅用于文本文件` })
        }
      }
      if (input.pages !== undefined) {
        const range = parsePageRange(input.pages)
        if (kind !== 'pdf' || !range || range.pageCount > PDF_VISUAL_MAX_PAGES) {
          ctx.addIssue({ code: 'custom', path: ['pages'], message: `pages 仅用于 PDF，填写正整数页码或连续页段，一次工具调用最多读取 ${PDF_VISUAL_MAX_PAGES} 页` })
        }
      }
    }),
    isReadOnly: true,
    kind: 'read',
    extractPaths: (input) => isAttachmentReference(input.path) ? [] : [input.path],
    async execute(input, ctx) {
      ctx.abortSignal.throwIfAborted()
      switch (fileReadKind(input.path)) {
        case 'image':
          if (!options.image) return { data: '当前模型或会话不支持读取图片', isError: true }
          return readImage(input.path, options.image, ctx)
        case 'pdf':
          if (!options.pdf) return { data: '当前环境未提供 PDF 读取能力', isError: true }
          return readPdf(input.path, input.pages === undefined ? undefined : parsePageRange(input.pages)!, options.pdf, ctx)
        case 'text': {
          const path = await resolveAllowed(ctx, input.path)
          return readText(path, input, ctx).catch(error => rethrowTargetError(error, '文件'))
        }
      }
    },
  })
}

export const readFileTool = createReadFileTool()
