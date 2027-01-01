import { asSchema, jsonSchema, type ModelMessage } from 'ai'
import { isAttachmentReference } from '../file-read.ts'
import { serverUpdate } from '../context/ssh-servers.ts'
import type { PromptContext } from '../prompts/system.ts'
import type { ToolDefinition } from '../tools/tool.ts'
import { READ_FILE_TOOL_NAME } from '../tools/read-file/index.ts'
import { BUILTIN_TOOLS } from '../tools/registry.ts'
import type { WorkspaceIO } from '../workspace/io.ts'
import { sshServerView, sshServers, type SshServer, type SshWorkspace } from '../workspace/ssh.ts'

export interface SshAgentWorkspace {
  current(): SshWorkspace
  scratch(server: SshServer): NonNullable<PromptContext['scratch']>
  io(server: SshServer): WorkspaceIO
  connected(server: SshServer): boolean
  statuses(): Promise<ReadonlyMap<string, string>>
  prepare(server: SshServer, signal: AbortSignal): Promise<void>
  run<T>(server: SshServer, operation: (signal: AbortSignal) => Promise<T>): Promise<T>
  /** 子代理与父会话共享成员范围和多机模式，各自保留独立历史。 */
  multi?: () => boolean
}

const workspaceTools = new Set(BUILTIN_TOOLS.map(tool => tool.name))

/** 仅在发给模型的对象上加参数。选中目标后，原工具继续按自己的严格 schema 校验其余字段。 */
export function serverInputSchema(def: ToolDefinition) {
  return jsonSchema(async () => {
    const schema = await asSchema(def.inputSchema).jsonSchema
    return {
      ...schema,
      properties: { server: { type: 'string', description: '用户为本会话选择的服务器名称，见环境及后续增量。' }, ...schema.properties },
      required: ['server', ...schema.required ?? []],
    }
  })
}

/** 请求和随后的一批调用使用同一份授权快照。连接状态在真正执行时读取。 */
export class SshStep {
  readonly members: SshServer[]
  readonly baseline?: readonly SshServer[]
  readonly workspace: SshAgentWorkspace

  constructor(workspace: SshAgentWorkspace, baseline?: readonly SshServer[], refresh = false) {
    this.workspace = workspace
    this.members = sshServers(workspace.current())
    this.baseline = refresh && baseline ? this.members
      : baseline ?? (this.members.length > 1 || workspace.multi?.() ? this.members : undefined)
  }

  private environments(servers: readonly SshServer[]) {
    return servers.map(item => ({
      server: item.label, projectDir: item.workingDirectory, homeDir: item.home,
      scratch: this.workspace.scratch(item).workingDir,
    }))
  }

  prompt(context: PromptContext): PromptContext {
    if (this.baseline) return { ...context, sshServers: this.environments(this.baseline) }
    const first = this.members[0]!
    const scratch = { ...context.scratch, ...this.workspace.scratch(first) }
    return { ...context, projectDir: first.workingDirectory, homeDir: first.home, scratch }
  }

  reminder(history: readonly ModelMessage[], replace?: boolean) {
    if (!this.baseline) return null
    return serverUpdate(history, replace ? [] : this.environments(this.baseline), this.environments(this.members))
  }

  routes(def: ToolDefinition) { return workspaceTools.has(def.name) }

  view(input: unknown) {
    if (!this.baseline) return sshServerView(this.members[0]!)
    if (!input || typeof input !== 'object' || !('server' in input)) return
    const member = this.members.find(item => item.label === input.server)
    return member && sshServerView(member)
  }

  member(name: unknown) {
    if (!this.baseline && name === undefined) return this.members[0]!
    if (typeof name !== 'string') throw new Error('缺少 server，请填写本次请求可用的服务器名称。')
    const member = this.members.find(item => item.label === name)
    if (!member) throw new Error('server 不在本次请求关联的服务器中。')
    return member
  }

  resolve(def: ToolDefinition, input: unknown) {
    const fields = input && typeof input === 'object' && 'server' in input ? input : undefined
    const server = this.member(fields?.server)
    if (this.baseline && fields) {
      const { server: _, ...params } = fields
      input = params
    }
    // attachment:// 引用读取的是本地归档，不依赖远端文件系统。
    const archived = def.name === READ_FILE_TOOL_NAME && input && typeof input === 'object'
      && 'path' in input && typeof input.path === 'string' && isAttachmentReference(input.path)
    return { server: archived ? undefined : server, input }
  }
}
