import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { sshGroupSchema, type SshGroup, type SshGroupInput } from '../../shared/ssh.ts'
import { writeConfigJson } from '../config-storage.ts'
import type { SshConnections } from './connections.ts'

const document = z.strictObject({ version: z.literal(1), groups: z.array(sshGroupSchema) })

/** 模板只记录已确认的目标、显示名和工作目录，使用时重新检查连接与目录。 */
export class SshGroups {
  private readonly path: string
  private readonly connections: SshConnections
  private tail: Promise<void> = Promise.resolve()

  constructor(path: string, connections: SshConnections) {
    this.path = path
    this.connections = connections
  }

  async list(): Promise<SshGroup[]> {
    const text = await readFile(this.path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    return text === null ? [] : document.parse(JSON.parse(text)).groups
  }

  save(input: SshGroupInput) {
    return this.update(async groups => {
      if (input.id && !groups.some(item => item.id === input.id)) throw new Error('服务器组已删除')
      if (groups.some(item => item.id !== input.id && item.name === input.name)) throw new Error('服务器组名称已存在')
      const configured = await this.connections.configuredTargets()
      const members = input.members.map(member => {
        const connection = configured.get(member.target)
        if (!connection) throw new Error('请先连接并确认每台服务器的指纹')
        return { ...member, label: member.label ?? connection.name }
      })
      if (new Set(members.map(member => member.target)).size !== members.length) throw new Error('同一台服务器只能加入一次')
      if (new Set(members.map(member => member.label)).size !== members.length) throw new Error('组内服务器名称不能重复')
      const saved = sshGroupSchema.parse({ ...input, id: input.id ?? randomUUID(), members })
      return input.id ? groups.map(item => item.id === saved.id ? saved : item) : [...groups, saved]
    })
  }

  remove(id: string) {
    return this.update(groups => groups.filter(item => item.id !== id))
  }

  private update(change: (groups: SshGroup[]) => SshGroup[] | Promise<SshGroup[]>) {
    const pending = this.tail.then(async () => {
      const groups = await change(await this.list())
      await writeConfigJson(this.path, { version: 1, groups })
      return groups
    })
    this.tail = pending.then(() => {}, () => {})
    return pending
  }
}
