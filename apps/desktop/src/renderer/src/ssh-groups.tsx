import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { SshGroup } from '../../shared/ssh.ts'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import { sshDisplayGroup } from './ssh-group-display.ts'
import { pruneSidebarProjectCollapse } from './sidebar-collapse.ts'
import { useConversationFeedback } from './conversation-feedback.tsx'

const GroupContext = createContext<{
  groups: SshGroup[]
  setGroups: (groups: SshGroup[]) => void
  request: (needed: boolean) => void
} | null>(null)

/** 设置、会话菜单、侧栏和项目选择器共用一份按需读取的组列表。 */
export function SshGroupProvider({ children }: { children: ReactNode }) {
  const [groups, updateGroups] = useState<SshGroup[]>([])
  const setGroups = useCallback((items: SshGroup[]) => {
    pruneSidebarProjectCollapse('ssh-group', items)
    updateGroups(items)
  }, [])
  const [needed, request] = useState(false)
  const feedback = useConversationFeedback()
  useEffect(() => {
    if (!needed) return
    let active = true
    void window.whycode.ssh({ action: 'groups' }).then(result => {
      if (!result.ok) throw new Error(result.error)
      if (active) setGroups(result.groups!)
    }).catch(error => {
      if (!active) return
      request(false)
      feedback('error', String(error), true)
    })
    return () => { active = false }
  }, [needed, feedback, setGroups])
  const value = useMemo(() => ({ groups, setGroups, request }), [groups, setGroups])
  return <GroupContext value={value}>{children}</GroupContext>
}

export function useSshGroups(enabled: boolean) {
  const context = useContext(GroupContext)
  if (!context) throw new Error('SSH 服务器组需要应用提供的组列表')
  const { request } = context
  useEffect(() => { if (enabled) request(true) }, [enabled, request])
  return context
}

export function useSshDisplayGroup(workspace: RuntimeWorkspace, sessionId: string | null) {
  const { groups } = useSshGroups(workspace.mode === 'ssh')
  return useMemo(() => sshDisplayGroup(workspace, sessionId ?? '', groups), [workspace, sessionId, groups])
}
