import { randomUUID } from 'node:crypto'
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { withSessionPathAccess } from './metadata.ts'

export const TOOL_NUMBERS_FILE = '.tool-numbers'
const numbers = z.partialRecord(z.enum(['C', 'A', 'I', 'D']), z.number().int().nonnegative())

export async function nextToolId(directory: string, kind: 'C' | 'A') {
  return (await reserveToolIds(directory, kind, 1))[0]!
}

/** 每批只写一次最大编号。清理、回滚或启动失败都不回收已分配的编号。 */
export function reserveToolIds(directory: string, kind: keyof z.infer<typeof numbers>, count: number) {
  const path = join(directory, TOOL_NUMBERS_FILE)
  return withSessionPathAccess(path, async () => {
    const data = await readFile(path, 'utf8').catch(missingFile)
    const current = numbers.parse(data === undefined ? {} : JSON.parse(data))
    const last = current[kind] ?? 0
    const next = last + count
    if (!Number.isSafeInteger(next)) throw new Error('工具编号超出范围')
    current[kind] = next
    const temp = `${path}.${randomUUID()}.tmp`
    if (data === undefined) await mkdir(directory, { recursive: true, mode: 0o700 })
    try {
      await writeFile(temp, JSON.stringify(current), { mode: 0o600, flag: 'wx', flush: true })
      await rename(temp, path)
    } finally {
      await rm(temp, { force: true })
    }
    return Array.from({ length: count }, (_, index) => `${kind}${last + index + 1}`)
  })
}

/** 分支保留原工具调用历史，但不接管源会话的进程或子代理。 */
export function copyToolNumbers(source: string, target: string) {
  const path = join(source, TOOL_NUMBERS_FILE)
  return withSessionPathAccess(path, () => copyFile(path, join(target, TOOL_NUMBERS_FILE)).catch(missingFile))
}

function missingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error
}
