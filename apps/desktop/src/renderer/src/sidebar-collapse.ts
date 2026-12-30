import { useCallback, useState } from 'react'
import { sidebarCollapsed } from './sidebar-preferences.ts'

type ProjectKind = 'project' | 'ssh-group'

export function useSidebarGroupCollapsed(group: 'pinned' | 'projects' | `${ProjectKind}:${string}`) {
  const [collapsed, setCollapsed] = useState(() => sidebarCollapsed.get(group) === 'true')
  const update = useCallback((value: boolean) => {
    setCollapsed(value)
    sidebarCollapsed.set(group, value ? 'true' : null)
  }, [group])
  return [collapsed, update] as const
}

export function pruneSidebarProjectCollapse(kind: ProjectKind, projects: readonly { id: string }[]): void {
  sidebarCollapsed.prune(new Set(projects.map(project => project.id)), `${kind}:`)
}
