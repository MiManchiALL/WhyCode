import { IMAGE_ATTACHMENT_MAX_SOURCE_BYTES } from '../../attachments/types.ts'
import { localWorkspaceIO } from '../../workspace/io.ts'
import { readBoundedWorkspaceFile } from '../../workspace/read.ts'
import { imageToolResult, type ImageToolSession } from '../image-result.ts'
import type { ToolContext, ToolResult } from '../tool.ts'
import { resolveAllowed, rethrowTargetError } from '../fs-utils.ts'

export async function readImage(path: string, options: ImageToolSession, ctx: ToolContext): Promise<ToolResult> {
  const absolute = await resolveAllowed(ctx, path)
  const io = ctx.workspaceIO ?? localWorkspaceIO
  const bytes = await readBoundedWorkspaceFile(absolute, IMAGE_ATTACHMENT_MAX_SOURCE_BYTES, io, ctx.abortSignal)
    .catch(error => rethrowTargetError(error, '文件'))
  return imageToolResult({ name: io.path.basename(absolute), bytes }, options, ctx.abortSignal, 'high')
}
