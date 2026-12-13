import type { WorkspaceIO } from '../../workspace/io.ts'

/** spawn 的 ENOENT 可能来自工作目录，也可能是宿主缺少 Shell。只在启动失败后复查。 */
export async function commandLaunchMessage(error: unknown, io: WorkspaceIO, cwd?: string): Promise<string> {
  const message = error instanceof Error ? error.message : String(error)
  if (!cwd || !(error instanceof Error) || !('code' in error)) return message
  if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return message
  return io.fs.stat(cwd).then(
    stat => stat.isDirectory() ? message : `cwd 必须指向目录：${cwd}`,
    (failure: NodeJS.ErrnoException) => {
      if (failure.code === 'ENOENT') return `工作目录不存在：${cwd}`
      if (failure.code === 'ENOTDIR') return `工作目录路径包含非目录项：${cwd}`
      return message
    },
  )
}
