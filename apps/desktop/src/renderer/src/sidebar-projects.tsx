import { useRef, useState, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Folder, MoreHorizontal, Pencil, Plus, Layers, Monitor, Trash2 } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import { MAX_PROJECT_NAME_LENGTH, type SidebarProject } from '../../shared/projects.ts'
import type { SessionListItem } from '../../shared/session.ts'
import type { SshConnectionSnapshot, SshConnectionStatus } from '../../shared/ssh.ts'
import type { SidebarSshGroup } from './sidebar-groups.ts'
import { SshProjectIcon } from './ssh-status.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'
import { useStartSshGroup, type StartSshSession } from './ssh-actions.tsx'
import { NameEditorDialog } from './name-editor.tsx'
import { useSidebarGroupCollapsed } from './sidebar-collapse.ts'
import { SettingsButton } from './settings-layout.tsx'

const PROJECT_SESSION_PREVIEW_LIMIT = 3

interface SidebarProjectsProps {
  projects: readonly SidebarProject[]
  serverGroups: readonly SidebarSshGroup[]
  sshConnections: readonly SshConnectionSnapshot[]
  onStartSession: StartSshSession
  sessionsByProject: ReadonlyMap<string, readonly SessionListItem[]>
  busy: boolean
  onSelect: (projectId?: string) => void
  onRename: (id: string, name: string) => Promise<boolean>
  onRemove: (id: string) => void
  renderSessions: (sessions: readonly SessionListItem[]) => ReactNode
}

export function SidebarProjects(props: SidebarProjectsProps) {
  const [collapsed, setCollapsed] = useSidebarGroupCollapsed('projects')
  const [renameId, setRenameId] = useState<string | null>(null)
  const { start, starting } = useStartSshGroup(props.sshConnections, props.onStartSession)
  const renamed = props.projects.find(project => project.id === renameId)
  return <section className="mb-4" aria-label="项目">
    <div className="group/projects mb-1 flex h-7 items-center gap-1 px-2">
      <button type="button" className="wc-focus-ring flex min-w-0 items-center gap-1 rounded-md wc-type-caption font-medium text-[var(--wc-faint)] hover:text-[var(--wc-muted)]"
        aria-expanded={!collapsed} aria-label={collapsed ? '展开项目' : '收起项目'} onClick={() => setCollapsed(!collapsed)}>
        <span>项目</span><ChevronDown size={12} className={`transition-transform ${collapsed ? '-rotate-90' : ''}`} />
      </button>
      <button type="button" className="wc-icon-button ml-auto size-6 opacity-0 group-hover/projects:opacity-100 focus-visible:opacity-100"
        aria-label="添加项目" title="添加项目" disabled={props.busy}
        onClick={() => { setCollapsed(false); props.onSelect() }}><Plus size={15} /></button>
    </div>
    <div className="space-y-1">
      {props.projects.map(project => <ProjectGroup key={project.id} project={project}
        hidden={collapsed} sessions={props.sessionsByProject.get(project.id)!} renderSessions={props.renderSessions}
        sshStatus={project.remote ? connectionFor(props.sshConnections, project.remote.target)?.status : undefined}
        busy={props.busy} onSelect={() => props.onSelect(project.id)} onRename={() => setRenameId(project.id)} onRemove={props.onRemove} />)}
      {props.serverGroups.map(project => {
        const group = project.group
        return <ProjectGroup key={`ssh-group:${project.id}`} project={project}
          hidden={collapsed} sessions={project.sessions} renderSessions={props.renderSessions}
          busy={props.busy || !!starting} onSelect={group ? () => void start(group) : undefined} />
      })}
      {!collapsed && !props.projects.length && !props.serverGroups.length && <p className="px-2 py-2 wc-type-caption text-[var(--wc-faint)]">没有项目</p>}
    </div>
    {renamed && <NameEditorDialog key={renamed.id} id={renamed.id} title={renamed.name} label="项目"
      description="只更改显示名称，文件夹路径保持不变。" maxLength={MAX_PROJECT_NAME_LENGTH}
      onRename={props.onRename} onClose={() => setRenameId(null)} />}
  </section>
}

interface ProjectFolderProps {
  project: SidebarProject | SidebarSshGroup
  sshStatus?: SshConnectionStatus
  busy: boolean
  onSelect?: () => void
  onRename?: () => void
  onRemove?: (id: string) => void
}

function ProjectGroup({ hidden, sessions, renderSessions, ...folder }: ProjectFolderProps & {
  hidden: boolean
  sessions: readonly SessionListItem[]
  renderSessions: SidebarProjectsProps['renderSessions']
}) {
  const [showAllSessions, setShowAllSessions] = useState(false)
  if (hidden) return null
  const hasMoreSessions = sessions.length > PROJECT_SESSION_PREVIEW_LIMIT
  const visibleSessions = hasMoreSessions && !showAllSessions ? sessions.slice(0, PROJECT_SESSION_PREVIEW_LIMIT) : sessions
  return <ProjectFolder {...folder}>
    {visibleSessions.length
      ? renderSessions(visibleSessions)
      : <p className="px-3 py-2 wc-type-tiny text-[var(--wc-faint)]">暂无会话</p>}
    {hasMoreSessions && <button type="button" aria-expanded={showAllSessions}
      className="wc-focus-ring w-full rounded-lg py-1.5 pl-7 pr-2 text-left wc-type-control text-[var(--wc-muted)] hover:bg-[var(--wc-hover)] hover:text-[var(--wc-ink)]"
      onClick={() => setShowAllSessions(show => !show)}>
      {showAllSessions ? '收起' : '展开显示'}<span className="sr-only"> {folder.project.name} 的更多会话</span>
    </button>}
  </ProjectFolder>
}

function ProjectFolder({ project, sshStatus, busy, onSelect, onRename, onRemove, children }: ProjectFolderProps & { children: ReactNode }) {
  const isGroup = 'sessions' in project
  const [collapsed, setCollapsed] = useSidebarGroupCollapsed(isGroup ? `ssh-group:${project.id}` : `project:${project.id}`)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const ProjectIcon = isGroup ? Layers : project.host ? Monitor : Folder
  const title = isGroup ? project.name : project.remote ? `${project.remote.label} · ${project.directory}` : project.directory
  return <div>
    <div className="group/project-row flex min-w-0 items-center rounded-lg pr-1 hover:bg-black/[0.045] has-[[data-state=open]]:bg-black/[0.045]">
      <button type="button" className="group/project-toggle wc-focus-ring flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-2 text-left wc-type-control"
        aria-expanded={!collapsed} title={title} onClick={() => setCollapsed(!collapsed)}>
        <span className="relative flex size-4 shrink-0 items-center justify-center text-[var(--wc-muted)]">
          <span className="inline-flex group-hover/project-row:opacity-0 group-focus-visible/project-toggle:opacity-0">
            {!isGroup && project.remote ? <SshProjectIcon status={sshStatus} /> : <ProjectIcon size={15} />}
          </span>
          <ChevronRight size={14} aria-hidden="true" className={`absolute opacity-0 transition-transform group-hover/project-row:opacity-100 group-focus-visible/project-toggle:opacity-100 ${collapsed ? '' : 'rotate-90'}`} />
        </span>
        {!isGroup && (project.remote || (project.host && !project.host.managed)) ? <span className="flex min-w-0 flex-1 items-center gap-1 font-medium">
          <span className="max-w-[calc(50%-0.5rem)] truncate text-[var(--wc-muted)]">{project.remote?.label ?? project.host?.label}</span>
          <span aria-hidden="true" className="shrink-0 text-[var(--wc-faint)]">/</span>
          <span className="max-w-[calc(50%-0.5rem)] truncate">{project.name}</span>
        </span> : <span className="min-w-0 truncate font-medium">{project.name}</span>}
      </button>
      <div className="flex shrink-0 items-center opacity-0 group-hover/project-row:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100">
        {onSelect && <button type="button" className="wc-icon-button size-6" aria-label={`在 ${project.name} 中新建会话`} title="新建会话" disabled={busy}
          onClick={() => { setCollapsed(false); onSelect() }}><Plus size={15} /></button>}
        {!isGroup && onRemove && <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild><button ref={menuTrigger} type="button" className="wc-icon-button size-6" aria-label={`管理项目 ${project.name}`} title="管理项目" disabled={busy}>
            <MoreHorizontal size={15} />
          </button></DropdownMenu.Trigger>
          <DropdownMenu.Portal><DropdownMenu.Content className="wc-menu-content" sideOffset={5} align="end"
            onCloseAutoFocus={event => { if (confirmRemove) event.preventDefault() }}>
            <DropdownMenu.Item className="wc-menu-item" onSelect={onRename}><Pencil size={15} />重命名</DropdownMenu.Item>
            <DropdownMenu.Item className="wc-menu-item text-[var(--wc-danger)]" onSelect={() => {
              if (project.sessionIds.length) setConfirmRemove(true)
              else onRemove(project.id)
            }}><Trash2 size={15} />移除项目</DropdownMenu.Item>
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>}
      </div>
    </div>
    {!collapsed && <div className="ml-3 pl-1">{children}</div>}
    {!isGroup && onRemove && <AlertDialog.Root open={confirmRemove} onOpenChange={setConfirmRemove}><AlertDialog.Portal>
      <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
      <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] max-h-[90vh] w-[min(92vw,460px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto p-5 outline-none"
        onEscapeKeyDown={event => { if (event.isComposing) event.preventDefault() }}
        onCloseAutoFocus={event => { event.preventDefault(); menuTrigger.current?.focus() }}>
        <AlertDialog.Title className="text-base font-semibold">移除项目？</AlertDialog.Title>
        <p className="mt-2 truncate text-sm font-medium" title={project.name}>{project.name}</p>
        <AlertDialog.Description className="mt-2 text-sm leading-6 text-[var(--wc-muted)]">
          会话将移到“最近”，置顶会话保持不变。
        </AlertDialog.Description>
        <div className="mt-5 flex justify-end gap-2">
          <AlertDialog.Cancel asChild><SettingsButton>取消</SettingsButton></AlertDialog.Cancel>
          <AlertDialog.Action asChild><SettingsButton variant="danger" disabled={busy} onClick={() => onRemove(project.id)}>移除项目</SettingsButton></AlertDialog.Action>
        </div>
      </AlertDialog.Content>
    </AlertDialog.Portal></AlertDialog.Root>}
  </div>
}
