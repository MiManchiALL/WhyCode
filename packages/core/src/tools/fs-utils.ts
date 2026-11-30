import { FILE_ATTACHMENT_DIRECTORY } from '../attachments/files.ts'
import { localWorkspaceIO, outsideWorkspaceBoundary, type WorkspaceIO } from '../workspace/io.ts'
import { ToolResultError, type ToolContext } from './tool.ts'

/**
 * 工具侧的路径解析：限制在项目目录 + 会话 scratch + 已授权目录内。
 * 权限引擎在执行前已做过边界审批，这里是执行时的最后防线（越界抛错）。
 */
export async function resolveAllowed(ctx: ToolContext, inputPath: string): Promise<string> {
  const io = ctx.workspaceIO ?? localWorkspaceIO
  const outside = await outsideWorkspaceBoundary(io, inputPath, ctx.projectDir, ctx.additionalDirs)
  if (outside) {
    throw new Error(`路径超出允许范围：${inputPath}`)
  }
  return io.path.resolve(ctx.projectDir, inputPath)
}

/** 会话附件以同一用户身份在本机或 SSH 上读取。即使宿主具备写权限，编辑工具也不能覆盖只读副本。 */
export async function resolveWritable(ctx: ToolContext, inputPath: string): Promise<string> {
  const path = await resolveAllowed(ctx, inputPath)
  if (!ctx.scratchDirectory) return path
  const io = ctx.workspaceIO ?? localWorkspaceIO
  const root = io.path.join(ctx.scratchDirectory, FILE_ATTACHMENT_DIRECTORY)
  const relative = io.path.relative(root, path)
  if (relative !== '..' && !relative.startsWith('..' + io.path.sep) && !io.path.isAbsolute(relative)) {
    throw new Error('会话附件是只读副本，请将修改写入其他文件')
  }
  return path
}

export function displayToolPath(projectDir: string, root: string, path: string, io: WorkspaceIO = localWorkspaceIO): string {
  const { resolve, relative, isAbsolute } = io.path
  const absolute = resolve(root, path.replace(/^\.\//, ''))
  const projectRelative = relative(projectDir, absolute)
  if (projectRelative !== '..' && !projectRelative.startsWith('..' + io.path.sep) && !isAbsolute(projectRelative)) {
    return projectRelative.replaceAll('\\', '/') || '.'
  }
  return absolute.replaceAll('\\', '/')
}

/** 只转换读取目标本身的缺失错误，宿主资源与子进程错误沿用各自的诊断。 */
export function rethrowTargetError(error: unknown, label: '文件' | '搜索路径', missingCode = 'ENOENT'): never {
  if (error instanceof Error && 'code' in error && error.code === missingCode) {
    throw new ToolResultError(`${label}不存在`, { cause: error })
  }
  throw error
}
