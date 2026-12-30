import type { ModelMessage } from 'ai'
import type { ConversationMessage } from '../context/user-turn.ts'
import { uploadedFilePath, type FileReference } from './files.ts'

export function withFileReferences(message: ConversationMessage, files?: readonly FileReference[]): ConversationMessage {
  if (!files?.length) return message
  const references = files.map(file => file.kind === 'local' ? file : {
    kind: file.kind, id: file.id, name: file.name, byteLength: file.byteLength, ...(file.serverKey && { serverKey: file.serverKey }),
  })
  return { ...message, whycode: { ...message.whycode, files: references } }
}

/** SSH 路径随 Fork 的临时目录变化，本地文件始终使用用户选择的路径。 */
export function projectFileReferences(
  messages: readonly ConversationMessage[], scratch?: string,
  serverFor?: (key: string) => { server?: string; scratch: string } | undefined,
): ModelMessage[] {
  return messages.map(message => {
    const files = message.whycode?.files
    if (message.role !== 'user' || !files?.length) return message
    const block = ['附件', ...files.map(file => {
      const owner = file.kind === 'ssh' && serverFor ? file.serverKey && serverFor(file.serverKey) : { scratch }
      if (!owner) return JSON.stringify({ name: file.name, status: '所属服务器已移除' })
      return JSON.stringify({
        name: file.name,
        ...(file.byteLength === null ? { type: 'directory' } : { byteLength: file.byteLength }),
        ...('server' in owner && owner.server ? { server: owner.server } : {}),
        path: file.kind === 'local' ? file.path : uploadedFilePath(owner.scratch, file),
      })
    })].join('\n')
    return { ...message, content: typeof message.content === 'string'
      ? [message.content, block].filter(Boolean).join('\n\n')
      : [...message.content, { type: 'text', text: block }] }
  })
}

/** 仅将离开原始历史的引用带入摘要。已排队、已回滚及保留尾部的附件不会重复注入。 */
export function carryFileReferences(target: ConversationMessage[], source: readonly ConversationMessage[], carrier: number): void {
  const message = target[carrier]!
  if (message.role !== 'user') return
  const seen = new Set(target.flatMap(message => message.whycode?.files?.map(file => file.id) ?? []))
  const missing: FileReference[] = []
  let budget = 20_000 - (message.whycode?.files ?? []).reduce((total, file) => total + JSON.stringify(file).length, 0)
  for (let i = source.length - 1; i >= 0 && budget > 0; i--) {
    const files = source[i]!.whycode?.files ?? []
    for (let j = files.length - 1; j >= 0; j--) {
      const file = files[j]!
      if (seen.has(file.id)) continue
      budget -= JSON.stringify(file).length
      if (budget < 0) break
      seen.add(file.id)
      missing.push(file)
    }
  }
  if (missing.length) {
    target[carrier] = withFileReferences(message, [...missing.reverse(), ...(message.whycode?.files ?? [])])
  }
}
