import { localWorkspaceIO, type WorkspaceIO } from './workspace/io.ts'
import { readWorkspaceBatches } from './workspace/read.ts'

/** 从当前目录到最近的 Git 根。没有仓库时只使用当前目录。 */
export async function projectDirectories(selected: string, io: WorkspaceIO, signal?: AbortSignal): Promise<string[]> {
  const { dirname, join } = io.path
  const directories: string[] = []
  let current = selected
  while (true) {
    directories.push(current)
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  // 远端按批查询标记，按距离处理结果。找到根后，更上层的标记和错误都无关。
  const batchSize = io.identity === localWorkspaceIO.identity ? 1 : 16
  const marker = (dir: string) => io.fs.stat(join(dir, '.git'))
  for await (const { item, result } of readWorkspaceBatches(directories, marker, signal, batchSize)) {
    if (result.status === 'fulfilled') return directories.slice(0, directories.indexOf(item) + 1)
    if (!isMissingPath(result.reason)) throw result.reason
  }
  return [selected]
}

function isMissingPath(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && 'code' in error
    && (error.code === 'ENOENT' || error.code === 'ENOTDIR'),
  )
}
