import type { ModelMessage } from 'ai'
import { z } from 'zod'
import { readServerUpdate } from '../context/ssh-servers.ts'
import type { WorkspaceIO } from '../workspace/io.ts'
import { readWorkspaceBatches } from '../workspace/read.ts'
import {
  findProjectInstructionsMessage, loadProjectInstructions, projectInstructionsBody, projectSnapshot,
} from './project.ts'

const prefix = '以下项目指令仅适用于服务器名称和临时工作区均匹配的成员。移除成员后，其指令随即失效。\n'
const entry = z.object({ server: z.string(), scratch: z.string(), instructions: z.string() })
type Entry = z.infer<typeof entry>

function readEntries(message: ModelMessage | null): Entry[] {
  const body = projectInstructionsBody(message)
  return body?.startsWith(prefix) ? body.slice(prefix.length).split('\n').map(line => entry.parse(JSON.parse(line))) : []
}

function snapshot(entries: Entry[]) {
  return entries.length ? projectSnapshot(prefix + entries.map(item => JSON.stringify(item)).join('\n')) : null
}

interface Member {
  label: string
  workingDirectory: string
  home: string
  scratch: string
  connected: () => boolean
  io: WorkspaceIO
}

/** 每次加入拥有不同的 scratch。离线时只能沿用这次加入后实际读取过的规则。 */
export async function loadSshProjectInstructions(
  servers: Member[], messages: readonly ModelMessage[], signal: AbortSignal, retainHistory: boolean,
) {
  const rules = new Map(readEntries(findProjectInstructionsMessage(messages)).map(item => [item.scratch, item]))
  const read = async ({ workingDirectory, home, connected, io }: Member) => connected()
    ? loadProjectInstructions({ projectDir: workingDirectory, homeDir: home, workspaceIO: io, signal }) : undefined
  for await (const { item, result } of readWorkspaceBatches(servers, read, signal)) {
    if (result.status === 'rejected') {
      signal.throwIfAborted()
      // 读取期间断线，与步骤开始时离线一样沿用已有指令。其它读取失败仍应提示。
      if (!item.connected()) continue
      throw result.reason
    }
    if (result.value === undefined) continue
    const instructions = projectInstructionsBody(result.value?.message ?? null)
    if (instructions) rules.set(item.scratch, { server: item.label, scratch: item.scratch, instructions })
    else rules.delete(item.scratch)
  }
  if (!rules.size) return null
  // 正常步骤保留历史中出现过的作用域。完整压缩只重建此时仍在的成员。
  if (retainHistory) return snapshot([...rules.values()])
  const retained = new Set(servers.map(server => server.scratch))
  return snapshot([...rules.values()].filter(item => retained.has(item.scratch)))
}

/** Journal 仍维护唯一的项目指令快照。请求中按成员首次出现的位置投影，添加成员不改写旧前缀。 */
export function projectSshInstructions(
  messages: readonly ModelMessage[], baseline: readonly string[],
): readonly ModelMessage[] {
  const message = findProjectInstructionsMessage(messages)
  if (!message) return messages
  const rules = new Map(readEntries(message).map(item => [item.scratch, item]))
  if (!rules.size) return messages
  const take = (paths: string[]) => snapshot(paths.flatMap(path => {
    const item = rules.get(path)
    rules.delete(path)
    return item ? [item] : []
  }))?.message
  const initial = take([...baseline])
  if (!rules.size) return messages
  const projected: ModelMessage[] = []
  for (const current of messages) {
    if (current === message) {
      if (initial) projected.push(initial)
      continue
    }
    projected.push(current)
    const change = readServerUpdate(current)
    if (!change) continue
    const added = take([...change.added, ...change.updated].map(server => server.scratch))
    if (added) projected.push(added)
  }
  return projected
}

export function rebaseSshInstructions(message: ModelMessage | null, rebase: (path: string) => string) {
  return snapshot(readEntries(message).map(item => ({ ...item, scratch: rebase(item.scratch) })))
}
