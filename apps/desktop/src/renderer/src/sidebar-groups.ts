import type { SidebarProject } from '../../shared/projects.ts'
import type { SessionListItem } from '../../shared/session.ts'
import type { SshGroup } from '../../shared/ssh.ts'
import { sshDisplayGroup, type SshDisplayGroup } from './ssh-group-display.ts'

export interface SidebarSshGroup extends SshDisplayGroup {
  sessions: SessionListItem[]
}

export function groupSidebarSessions(sessions: readonly SessionListItem[], projects: readonly SidebarProject[], groups: readonly SshGroup[]) {
  const serverGroups = new Map<string, SidebarSshGroup>()
  const groupNames = new Map<string, string>()
  const pinned: SessionListItem[] = []
  const recent: SessionListItem[] = []
  const byProject = new Map(projects.map(project => [project.id, [] as SessionListItem[]]))
  const membership = new Map(projects.flatMap(project => project.sessionIds.map(id => [id, project.id] as const)))
  for (const session of sessions) {
    // 置顶不重复列出，多服务器会话也不归入某一台服务器的项目。
    if (session.pinned) pinned.push(session)
    const serverGroup = sshDisplayGroup(session.workspace, session.sessionId, groups)
    if (serverGroup) {
      groupNames.set(session.sessionId, serverGroup.name)
      if (session.pinned) continue
      const existing = serverGroups.get(serverGroup.id)
      if (existing) existing.sessions.push(session)
      else serverGroups.set(serverGroup.id, { ...serverGroup, sessions: [session] })
    } else if (!session.pinned) {
      const group = byProject.get(membership.get(session.sessionId) ?? '')
      if (group) group.push(session)
      else recent.push(session)
    }
  }
  return { pinned, recent, byProject, serverGroups: [...serverGroups.values()], groupNames }
}
