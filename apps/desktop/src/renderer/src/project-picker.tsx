import type { ReactElement } from 'react'
import { Check, Folder, Layers, Plus, Server, Monitor } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import type { SidebarProject } from '../../shared/projects.ts'
import type { SshConnectionSnapshot } from '../../shared/ssh.ts'
import { useStartSshGroup, type StartSshSession } from './ssh-actions.tsx'
import { useSshGroups } from './ssh-groups.tsx'
import { SshProjectIcon } from './ssh-status.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'

export function ProjectPicker({ projects, sshConnections, selectedId, selectedGroupId, onSelect, onStart, children }: {
  projects: readonly SidebarProject[]
  sshConnections: readonly SshConnectionSnapshot[]
  selectedId?: string
  selectedGroupId?: string
  onSelect: (id?: string) => void
  onStart: StartSshSession
  children: ReactElement
}) {
  const { groups, request } = useSshGroups(false)
  const { start, starting } = useStartSshGroup(sshConnections, onStart)
  return <DropdownMenu.Root onOpenChange={open => { if (open) request(true) }}>
    <DropdownMenu.Trigger asChild>{children}</DropdownMenu.Trigger>
    <DropdownMenu.Portal>
      <DropdownMenu.Content className="wc-menu-content w-72 max-w-[calc(100vw-2rem)]" side="top" align="start" sideOffset={7}>
        <DropdownMenu.Label className="px-2 py-1.5 wc-type-caption text-[var(--wc-faint)]">选择项目</DropdownMenu.Label>
        <div className="wc-scrollbar max-h-64 overflow-y-auto">
          {projects.map(project => <DropdownMenu.Item key={project.id} className="wc-menu-item" title={project.directory}
            aria-current={project.id === selectedId} onSelect={() => onSelect(project.id)}>
            {project.host ? <Monitor size={15} className="shrink-0" /> : project.remote ? <SshProjectIcon status={connectionFor(sshConnections, project.remote.target)?.status} /> : <Folder size={15} className="shrink-0" />}
            <span className="min-w-0 flex-1">
              <span className="block truncate">{project.name}</span>
              <span className="block truncate wc-type-tiny text-[var(--wc-faint)]">{project.remote ? `${project.remote.label} · ` : ''}{project.directory}</span>
            </span>
            {project.id === selectedId && <Check size={14} className="shrink-0" />}
          </DropdownMenu.Item>)}
          {groups.map(group => <DropdownMenu.Item key={`ssh-group:${group.id}`} className="wc-menu-item" title={group.name}
            aria-current={group.id === selectedGroupId} disabled={!!starting} onSelect={() => void start(group)}>
            <Layers size={15} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate">{group.name}</span>
            {group.id === selectedGroupId && <Check size={14} className="shrink-0" />}
          </DropdownMenu.Item>)}
        </div>
        {(projects.length > 0 || groups.length > 0) && <DropdownMenu.Separator className="my-1 h-px bg-[var(--wc-line)]" />}
        <DropdownMenu.Item className="wc-menu-item" onSelect={() => onSelect()}><Plus size={15} />添加本地项目…</DropdownMenu.Item>
        <DropdownMenu.Item className="wc-menu-item" onSelect={() => onSelect('hosts')}><Monitor size={15} />添加远端主机…</DropdownMenu.Item>
        <DropdownMenu.Item className="wc-menu-item" onSelect={() => onSelect('ssh')}><Server size={15} />添加 SSH 项目…</DropdownMenu.Item>
      </DropdownMenu.Content>
    </DropdownMenu.Portal>
  </DropdownMenu.Root>
}
