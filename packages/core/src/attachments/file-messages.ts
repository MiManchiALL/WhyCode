import type { ModelMessage } from 'ai'
import type { ConversationMessage } from '../context/user-turn.ts'
import { fileCopyPath, type FileReference } from './files.ts'

export function withFileReferences(message: ConversationMessage, files?: readonly FileReference[]): ConversationMessage {
  if (!files?.length) return message
  return { ...message, whycode: { ...message.whycode, files: files.map(({ id, name, byteLength }) => ({ id, name, byteLength })) } }
}

/** 真实路径属于执行环境；在请求边界生成，让 Fork 和 SSH 始终使用各自的副本。 */
export function projectFileReferences(
  messages: readonly ConversationMessage[], scratch: string | undefined, join: (...parts: string[]) => string,
): ModelMessage[] {
  return messages.map(message => {
    const files = message.whycode?.files
    if (message.role !== 'user' || !files?.length) return message
    if (!scratch) throw new Error('会话附件缺少执行环境的临时目录')
    const block = ['附件（只读）', ...files.map(file => JSON.stringify({
      name: file.name, byteLength: file.byteLength, path: fileCopyPath(join, scratch, file),
    }))].join('\n')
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
