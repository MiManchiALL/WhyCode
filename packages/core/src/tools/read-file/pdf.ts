import { join } from 'node:path'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { importImageAttachments } from '../../attachments/storage.ts'
import { removeImageAttachmentFiles } from '../../attachments/renditions.ts'
import type { ImageAttachment } from '../../attachments/types.ts'
import {
  PDF_TEXT_DEFAULT_PAGES,
  PDF_ATTACHMENT_MAX_SOURCE_BYTES,
  PDF_VISUAL_MAX_BYTES,
  PDF_VISUAL_MAX_PAGES,
  type PdfAttachment,
} from '../../pdf/types.ts'
import type { PdfProcessor } from '../../pdf/processor.ts'
import { formatPdfResult } from '../../pdf/content.ts'
import type { ToolContext, ToolResult } from '../tool.ts'
import { resolveAllowed, rethrowTargetError } from '../fs-utils.ts'
import { attachmentReferenceId, isAttachmentReference } from '../../file-read.ts'
import { localWorkspaceIO } from '../../workspace/io.ts'
import { readBoundedWorkspaceFile } from '../../workspace/read.ts'

export interface ResolvedPdfAttachment {
  attachment: PdfAttachment
  path: string
}

export interface ReadPdfOptions {
  attachmentDirectory: string
  sessionId: string
  processor: PdfProcessor
  supportsVisual: boolean
  resolveAttachment(ref: string): ResolvedPdfAttachment | null
  resolvePageImage?(pdf: PdfAttachment, pageNumber: number): ImageAttachment | null
}

export async function readPdf(
  path: string,
  range: { startPage: number; pageCount: number } | undefined,
  options: ReadPdfOptions,
  ctx: ToolContext,
): Promise<ToolResult> {
  const startPage = range?.startPage ?? 1
  const source = await resolvePdfSource(path, options, ctx)
  const pageCount = range?.pageCount ?? (options.supportsVisual ? PDF_VISUAL_MAX_PAGES : PDF_TEXT_DEFAULT_PAGES)
  const visual = options.supportsVisual
  const io = ctx.workspaceIO ?? localWorkspaceIO
  const remoteFile = !isAttachmentReference(path) && io.identity !== 'local'

  const outputDirectory = visual || remoteFile
    ? await mkdtemp(join(tmpdir(), 'whycode-pdf-render-'))
    : undefined
  try {
    let localPath = source.path
    if (remoteFile) {
      localPath = join(outputDirectory!, 'source.pdf')
      const bytes = await readBoundedWorkspaceFile(source.path, PDF_ATTACHMENT_MAX_SOURCE_BYTES, io, ctx.abortSignal)
        .catch(error => rethrowTargetError(error, '文件'))
      await writeFile(localPath, bytes, { mode: 0o600, flag: 'wx', signal: ctx.abortSignal })
    }
    const result = await options.processor.readPages(
      localPath,
      visual
        ? {
            startPage,
            pageCount,
            mode: 'visual',
            outputDirectory: outputDirectory!,
            ...(source.attachment ? { expectedSha256: source.attachment.sha256 } : {}),
          }
        : {
            startPage,
            pageCount,
            mode: 'text',
            ...(source.attachment ? { expectedSha256: source.attachment.sha256 } : {}),
          },
      ctx.abortSignal,
    ).catch(error => {
      if (!remoteFile && !source.attachment) rethrowTargetError(error, '文件', 'source-not-found')
      throw error
    })
    if (!visual) {
      if (result.mode !== 'text') throw new Error('PDF 文字处理返回了错误结果类型')
      return { data: formatPdfResult(result), isError: false }
    }
    if (result.mode !== 'visual') throw new Error('PDF 视觉处理返回了错误结果类型')

    const attachments: ImageAttachment[] = []
    const importedAttachments: ImageAttachment[] = []
    let totalBytes = 0
    try {
      for (const page of result.renderedPages) {
        const existing = source.attachment
          ? options.resolvePageImage?.(source.attachment, page.pageNumber)
          : null
        if (existing) {
          totalBytes += existing.byteLength
          if (totalBytes > PDF_VISUAL_MAX_BYTES) {
            throw new Error('PDF 页面图超过单次读取字节预算，请缩小页数后重试')
          }
          attachments.push(existing)
          continue
        }
        const [attachment] = await importImageAttachments(
          [{ kind: 'path', path: page.path }],
          options.attachmentDirectory,
          options.sessionId,
          ctx.abortSignal,
        )
        const namedAttachment: ImageAttachment = {
          ...attachment!,
          name: pageImageName(source.name, page.pageNumber),
          ...(source.attachment ? {
            source: {
              kind: 'pdf-page' as const,
              pdfAttachmentId: source.attachment.id,
              pdfSha256: source.attachment.sha256,
              pageNumber: page.pageNumber,
            },
          } : {}),
        }
        totalBytes += namedAttachment.byteLength
        if (totalBytes > PDF_VISUAL_MAX_BYTES) {
          importedAttachments.push(namedAttachment)
          throw new Error('PDF 页面图超过单次读取字节预算，请缩小页数后重试')
        }
        attachments.push(namedAttachment)
        importedAttachments.push(namedAttachment)
      }
      return {
        data: formatPdfResult(result),
        isError: false,
        attachments,
        imageTransform: { detail: 'high' as const },
      }
    } catch (error) {
      await removeImageAttachmentFiles(
        options.attachmentDirectory,
        importedAttachments,
      ).catch(() => {})
      throw error
    }
  } finally {
    if (outputDirectory) {
      await rm(outputDirectory, { recursive: true, force: true }).catch(() => {})
    }
  }
}

async function resolvePdfSource(
  sourceValue: string,
  options: ReadPdfOptions,
  ctx: ToolContext,
): Promise<{ name: string; path: string; attachment?: PdfAttachment }> {
  if (!isAttachmentReference(sourceValue)) {
    const path = await resolveAllowed(ctx, sourceValue)
    return { name: (ctx.workspaceIO ?? localWorkspaceIO).path.basename(path), path }
  }
  const ref = attachmentReferenceId(sourceValue)
  if (!ref) throw new Error('无效的 PDF 附件引用')
  const resolved = options.resolveAttachment(ref)
  if (!resolved || resolved.attachment.sessionId !== options.sessionId) {
    throw new Error('PDF 附件不存在或不属于当前会话')
  }
  return { name: resolved.attachment.name, ...resolved }
}

function pageImageName(pdfName: string, pageNumber: number): string {
  const stem = pdfName.toLowerCase().endsWith('.pdf') ? pdfName.slice(0, -4) : pdfName
  return `${stem} · 第 ${pageNumber} 页.jpg`.slice(0, 255)
}
