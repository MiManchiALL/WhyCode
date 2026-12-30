import { sshServers, type SshServer } from '@whycode/core/ssh'
import type { SshGroup, SshSelection } from '../../shared/ssh.ts'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import { sessionSshGroup } from './sidebar-preferences.ts'

export function matchesSshGroup(servers: readonly SshServer[], members: readonly SshSelection[]) {
  return members.length === servers.length && members.every((item, i) => {
    const server = servers[i]!
    return item.target === server.target && (item.selectedDirectory || server.home) === server.workingDirectory
  })
}

export interface SshDisplayGroup {
  id: string
  name: string
  group?: SshGroup
}

/** 选定的组随会话保留。临时组合只在成员及目录唯一匹配时显示已保存的组名。 */
export function sshDisplayGroup(workspace: RuntimeWorkspace | undefined, sessionId: string, groups: readonly SshGroup[]): SshDisplayGroup | undefined {
  if (workspace?.mode !== 'ssh') return
  const preferred = groups.length ? sessionSshGroup.get(sessionId) : null
  let group = preferred ? groups.find(item => item.id === preferred) : undefined
  if (!preferred && workspace.additional && groups.length) {
    const servers = sshServers(workspace)
    const matches = groups.filter(item => matchesSshGroup(servers, item.members))
    if (matches.length === 1) group = matches[0]
  }
  if (group) return { id: group.id, name: group.name, group }
  if (workspace.additional) return { id: 'temporary', name: '临时服务器组' }
}
