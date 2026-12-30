import type { ModelMessage } from 'ai'
import { z } from 'zod'
import { userTurn } from './user-turn.ts'

const environment = z.strictObject({
  server: z.string().min(1),
  projectDir: z.string().startsWith('/'),
  homeDir: z.string().startsWith('/'),
  scratch: z.string().startsWith('/'),
})
const delta = z.strictObject({
  added: z.array(environment),
  updated: z.array(environment),
  removed: z.array(z.string().min(1)),
})
export type ServerEnvironment = z.infer<typeof environment>

const notice = /^<system-reminder>\n<whycode-ssh-servers-delta version="1">\n([^\n]+)\n<\/whycode-ssh-servers-delta>\n<\/system-reminder>$/u

export function readServerUpdate(message: ModelMessage) {
  if (message.role !== 'user' || typeof message.content !== 'string' || userTurn(message)) return
  const data = notice.exec(message.content)?.[1]
  if (!data) return
  try { return delta.safeParse(JSON.parse(data)).data } catch { return }
}

export function isServerUpdate(message: ModelMessage) {
  return Boolean(readServerUpdate(message))
}

/** 以实际保留的通知为准，回滚后可重新产生增量。未送达的中间增删互相抵消。 */
export function serverUpdate(
  messages: readonly ModelMessage[],
  baseline: readonly ServerEnvironment[],
  current: readonly ServerEnvironment[],
): ModelMessage | null {
  const known = new Map(baseline.map(entry => [entry.server, entry]))
  for (const message of messages) {
    const changes = readServerUpdate(message)
    if (!changes) continue
    for (const entry of [...changes.added, ...changes.updated]) known.set(entry.server, entry)
    for (const name of changes.removed) known.delete(name)
  }
  const added: ServerEnvironment[] = []
  const updated: ServerEnvironment[] = []
  for (const entry of current) {
    const previous = known.get(entry.server)
    if (!previous) added.push(entry)
    else if (JSON.stringify(previous) !== JSON.stringify(entry)) updated.push(entry)
    known.delete(entry.server)
  }
  if (!added.length && !updated.length && !known.size) return null
  const data = JSON.stringify({ added, updated, removed: [...known.keys()] })
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')
  return {
    role: 'user',
    content: [
      '<system-reminder>', '<whycode-ssh-servers-delta version="1">', data,
      '</whycode-ssh-servers-delta>', '</system-reminder>',
    ].join('\n'),
  }
}
