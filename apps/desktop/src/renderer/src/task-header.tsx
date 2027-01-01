import { useRef } from 'react'
import { FolderOpen, Layers } from 'lucide-react'
import type { BackgroundTaskSummary } from '@whycode/core'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import { BackgroundTaskMenu } from './background-task-menu.tsx'
import type { ConversationPresentationCache } from './conversation-presentation.ts'
import { SidebarToggleIcon } from './sidebar-toggle-icon.tsx'
import { SessionTitle, type RenameSession } from './session-name-editor.tsx'
import { SshWorkspaceStatus, type SshSessionProps } from './ssh-workspace-status.tsx'
import { useSshDisplayGroup } from './ssh-groups.tsx'
import { SshProjectIcon } from './ssh-status.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'
import type { RemoteHostStatus } from '../../shared/remote-hosts.ts'

interface TaskHeaderProps {
  title: string
  sessionId: string | null
  onRename: RenameSession
  disabled?: boolean
  projectDir: string | null
  workspaceMode: RuntimeWorkspace['mode']
  workspaceLabel?: string
  ssh?: SshSessionProps
  host?: { status?: RemoteHostStatus; loading: boolean; onConnect: () => void }
  backgroundTasks: readonly BackgroundTaskSummary[]
  presentationCache: ConversationPresentationCache
  onStopBackgroundTask: (task: BackgroundTaskSummary) => Promise<void>
  rightPanelOpen: boolean
  onOpenWorkspaceFolder: () => void
  onToggleRightPanel: () => void
}

export function TaskHeader(props: TaskHeaderProps) {
  const sidebarToggle = useRef<HTMLButtonElement>(null)
  const workspaceReady = props.workspaceMode === 'local'
    || props.workspaceMode === 'managed'
    || props.workspaceMode === 'worktree'
    || props.workspaceMode === 'pending-worktree'
    || props.workspaceMode === 'ssh'
    || props.workspaceMode === 'host'
  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[var(--wc-line)] bg-[var(--wc-surface)] px-4">
      <div className="flex min-w-0 items-center gap-2.5 overflow-hidden">
        <SessionTitle key={`title:${props.sessionId}`} sessionId={props.sessionId} title={props.title} disabled={Boolean(props.disabled)} onRename={props.onRename} />
        <span className="h-4 w-px shrink-0 bg-[var(--wc-line)]" />
        <button
          type="button"
          className="wc-focus-ring flex min-w-0 max-w-[min(46vw,560px)] items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-[var(--wc-muted)] hover:bg-black/[0.04] hover:text-[var(--wc-ink)] disabled:cursor-default disabled:hover:bg-transparent"
          onClick={props.onOpenWorkspaceFolder}
          disabled={props.disabled || !workspaceReady || !props.projectDir}
          title={workspaceReady
            ? `打开 ${props.projectDir ?? ''}`
            : '发送首条消息后会创建默认工作目录'}
        >
          {props.ssh ? <SshProjectLabel ssh={props.ssh} sessionId={props.sessionId} /> : <FolderOpen size={14} className="shrink-0" />}
          <span className="truncate">{props.workspaceLabel ? `${props.workspaceLabel} · ` : ''}{props.projectDir ?? '未选择项目'}</span>
        </button>
        {props.host ? <button
          type="button"
          disabled={!props.host.status || props.host.status === 'connected'}
          onClick={props.host.onConnect}
          title={props.host.status === 'disconnected' ? '连接远端主机' : props.host.status === 'connecting' ? '取消连接' : undefined}
          className={`wc-focus-ring shrink-0 rounded-lg px-2 py-1 wc-type-tiny disabled:cursor-default ${props.host.status === 'connected'
            ? 'bg-[var(--wc-sage)] text-[var(--wc-sage-ink)]' : 'bg-[var(--wc-blue)] text-[var(--wc-blue-ink)]'}`}
        >
          {props.host.loading ? '主机' : props.host.status === 'connected' ? '主机 · 已连接'
            : props.host.status === 'connecting' ? '主机 · 连接中' : props.host.status ? '主机 · 未连接' : '主机 · 未配置'}
        </button>
          : props.ssh && !props.disabled ? <SshWorkspaceStatus key={`ssh:${props.ssh.runtimeId}`} {...props.ssh} sessionId={props.sessionId} />
            : <WorkspaceBadge mode={props.workspaceMode} />}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {props.sessionId && <BackgroundTaskMenu
          key={props.sessionId}
          sessionId={props.sessionId}
          tasks={props.backgroundTasks}
          presentationCache={props.presentationCache}
          onStop={props.onStopBackgroundTask}
          onEmpty={() => sidebarToggle.current?.focus()}
        />}
        <button
          ref={sidebarToggle}
          type="button"
          className={`wc-focus-ring flex size-8 items-center justify-center rounded-lg text-[var(--wc-muted)] hover:bg-black/[0.05] hover:text-[var(--wc-ink)] ${props.rightPanelOpen ? 'bg-black/[0.055] text-[var(--wc-ink)]' : ''}`}
          disabled={props.disabled}
          onClick={props.onToggleRightPanel}
          aria-pressed={props.rightPanelOpen}
          aria-label={props.rightPanelOpen ? '收起侧边栏' : '展开侧边栏'}
          title={props.rightPanelOpen ? '收起侧边栏' : '展开侧边栏'}
        >
          <SidebarToggleIcon side="right" size={16} />
        </button>
      </div>
    </header>
  )
}

function SshProjectLabel({ ssh, sessionId }: { ssh: SshSessionProps; sessionId: string | null }) {
  const { workspace, runtimeId, connections } = ssh
  const group = useSshDisplayGroup(workspace, sessionId ?? runtimeId)
  const name = group?.name ?? workspace.label
  return <>
    {group ? <Layers size={15} className="shrink-0" /> : <SshProjectIcon status={connectionFor(connections, workspace.target)?.status} />}
    <span className="max-w-[min(23vw,280px)] truncate" title={name}>{name}</span>
    <span className="shrink-0" aria-hidden="true">·</span>
  </>
}

function WorkspaceBadge({ mode }: { mode: RuntimeWorkspace['mode'] }) {
  if (mode === 'worktree') {
    return <span className="shrink-0 rounded-lg bg-[var(--wc-sage)] px-2 py-1 wc-type-tiny font-medium text-[var(--wc-sage-ink)]">Worktree</span>
  }
  if (mode === 'pending-worktree') {
    return <span className="shrink-0 rounded-lg bg-[var(--wc-sage)] px-2 py-1 wc-type-tiny text-[var(--wc-sage-ink)]">Worktree · 待创建</span>
  }
  if (mode === 'local') {
    return <span className="shrink-0 rounded-lg bg-black/[0.045] px-2 py-1 wc-type-tiny text-[var(--wc-muted)]">本地</span>
  }
  if (mode === 'managed') {
    return <span className="shrink-0 rounded-lg bg-[var(--wc-blue)] px-2 py-1 wc-type-tiny text-[var(--wc-blue-ink)]">默认</span>
  }
  if (mode === 'pending-managed') {
    return <span className="shrink-0 rounded-lg bg-black/[0.045] px-2 py-1 wc-type-tiny text-[var(--wc-muted)]">未选择</span>
  }
  return null
}
