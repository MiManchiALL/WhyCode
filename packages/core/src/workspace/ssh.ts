import { z } from 'zod'

export const sshServerNameSchema = z.string().trim().min(1, '请填写服务器名称').max(100, '服务器名称不能超过 100 个字符')

export const sshDirectoryPathSchema = z.string().startsWith('/').max(4096).refine(path => {
  if (path === '/') return true
  return !path.includes('\0') && path.slice(1).split('/').every(part => part && part !== '.' && part !== '..')
}, '远端目录无效')

const server = z.object({
  target: z.string().min(1),
  label: sshServerNameSchema,
  workingDirectory: sshDirectoryPathSchema,
  home: sshDirectoryPathSchema,
  /** 首台沿用会话 ID，后来加入的成员独占一个 ID，即使主目录挂载在同一文件系统上。 */
  scratchId: z.string().uuid().optional(),
})

export type SshServer = z.infer<typeof server>
export const sshServerViewSchema = server.pick({ label: true, workingDirectory: true, scratchId: true })
export type SshServerView = z.infer<typeof sshServerViewSchema>
export const sshCheckpointServerSchema = server.omit({ home: true })

export const sshServerKeySchema = z.union([z.literal('initial'), z.string().uuid()])

export function serverViewKey(server: Pick<SshServer, 'scratchId'>) {
  return server.scratchId ?? 'initial'
}

// 草稿和用户输入保留行内对象的成员身份。用对象替换字符界定引用，普通 @名称 和手写的 server 参数不参与解析。
export function serverReferenceSource(server: Pick<SshServer, 'label' | 'scratchId'>): string {
  return `\uFFFCssh:${serverViewKey(server)}:${encodeURIComponent(server.label)}\uFFFC`
}

export function* serverReferences(text: string) {
  if (!text.includes('\uFFFCssh:')) return
  for (const match of text.matchAll(/\uFFFCssh:([^:\uFFFC]+):([^\uFFFC]+)\uFFFC/gu)) {
    const key = sshServerKeySchema.safeParse(match[1])
    if (!key.success) continue
    let name: string
    try { name = decodeURIComponent(match[2]!) } catch { continue }
    if (!sshServerNameSchema.safeParse(name).success) continue
    yield { start: match.index, source: match[0], key: key.data, name }
  }
}

/** 供模型、纯文本剪贴板和会话摘要使用，不暴露成员标识。 */
export function serverReferenceText(text: string): string {
  let result = ''
  let offset = 0
  for (const { start, source, name } of serverReferences(text)) {
    result += text.slice(offset, start) + `server: ${JSON.stringify(name)}`
    offset = start + source.length
  }
  return result + text.slice(offset)
}

export function serverReferenceError(text: string, workspace?: SshWorkspace): string | undefined {
  for (const { key, name } of serverReferences(text)) {
    const member = workspace && serverViewKey(workspace) === key ? workspace : workspace?.additional?.find(item => item.scratchId === key)
    if (member?.label !== name) {
      return `服务器「${name}」已不在当前会话中，请删除该引用或重新选择`
    }
  }
}

export function sshServerView({ label, workingDirectory, scratchId }: SshServerView): SshServerView {
  return { label, workingDirectory, ...(scratchId && { scratchId }) }
}
export const sshEnvironmentSchema = z.array(server).nonempty()

const retiredServer = server.pick({ target: true, label: true, home: true }).extend({ scratchId: z.string().uuid() })
export const sshWorkspaceSchema = server.extend({
  mode: z.literal('ssh'),
  additional: z.array(server.required({ scratchId: true })).nonempty().optional(),
  /** 已开始创建临时目录的在组成员，按本次加入的身份登记。 */
  scratchKeys: z.array(sshServerKeySchema).nonempty().optional(),
  pendingCleanup: z.array(retiredServer).nonempty().optional(),
}).superRefine((workspace, ctx) => {
  const members = [workspace, ...workspace.additional ?? []]
  if (new Set(members.map(item => item.target)).size !== members.length) {
    ctx.addIssue({ code: 'custom', message: '同一台服务器只能加入一次' })
  }
  if (new Set(members.map(item => item.label)).size !== members.length) {
    ctx.addIssue({ code: 'custom', message: '服务器名称重复，请在会话中使用不同名称' })
  }
  if (workspace.scratchKeys) {
    const keys = new Set(members.map(serverViewKey))
    if (workspace.scratchKeys.some(key => !keys.delete(key))) ctx.addIssue({ code: 'custom', message: '服务器临时目录登记无效' })
  }
  const ids = [...members, ...workspace.pendingCleanup ?? []].map(item => item.scratchId)
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: '服务器临时工作区重复' })
})

export type SshWorkspace = z.infer<typeof sshWorkspaceSchema>

export function sshServers({ mode: _, additional, scratchKeys: _scratch, pendingCleanup: _pending, ...first }: SshWorkspace): SshServer[] {
  return [first, ...additional ?? []]
}

/** 成员修改与首次工具调用可以并行。仅继承提交时仍在组内的目录，移除项另由 pendingCleanup 管理。 */
export function retainSshScratch(workspace: SshWorkspace, previous: SshWorkspace): SshWorkspace {
  const { scratchKeys: _, ...binding } = workspace
  if (!previous.scratchKeys) return binding
  const keys = new Set(sshServers(binding).map(serverViewKey))
  const scratchKeys = previous.scratchKeys.filter(key => keys.has(key))
  return scratchKeys.length ? { ...binding, scratchKeys } : binding
}

export function claimSshScratch(workspace: SshWorkspace, key: string): SshWorkspace {
  if (workspace.scratchKeys?.includes(key)) return workspace
  if (!sshServers(workspace).some(member => serverViewKey(member) === key)) throw new Error('服务器已从会话中移除')
  return { ...workspace, scratchKeys: [...workspace.scratchKeys ?? [], key] }
}

/** 部分清理后撤销已删除目录的登记。同一个成员再次使用工作区时会重新登记。 */
export function releaseSshScratch(workspace: SshWorkspace, sessionId: string, cleaned: readonly string[]): SshWorkspace {
  const { scratchKeys, pendingCleanup, ...binding } = workspace
  const ids = new Set(cleaned)
  const active = scratchKeys?.filter(key => !ids.has(key === 'initial' ? sessionId : key))
  const pending = pendingCleanup?.filter(item => !ids.has(item.scratchId))
  return {
    ...binding,
    ...(active?.length && { scratchKeys: active }),
    ...(pending?.length && { pendingCleanup: pending }),
  }
}
