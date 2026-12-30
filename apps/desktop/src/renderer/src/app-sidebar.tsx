import { useCallback, useMemo, useState } from 'react'
import {
  ChevronDown,
  MessageSquare,
  Plus,
  Settings,
} from 'lucide-react'
import { SessionNameDialog, type RenameSession } from './session-name-editor.tsx'
import { SessionDeleteDialog } from './session-delete-dialog.tsx'
import type { DeleteSessionOptions, DeleteSessionResult, RemoteCleanupFailure, SessionListItem } from '../../shared/session.ts'
import { SessionItems } from './sidebar-sessions.tsx'
import { SidebarProjects } from './sidebar-projects.tsx'
import { groupSidebarSessions } from './sidebar-groups.ts'
import { useSidebarGroupCollapsed } from './sidebar-collapse.ts'
import type { SshConnectionSnapshot } from '../../shared/ssh.ts'
import { useSshGroups } from './ssh-groups.tsx'
import type { StartSshSession } from './ssh-actions.tsx'
import type { SidebarProject } from '../../shared/projects.ts'
import { SidebarToggleIcon } from './sidebar-toggle-icon.tsx'
import { PanelResizeHandle } from './panel-resize-handle.tsx'
import {
  panelWidthExpression,
  SESSION_SIDEBAR_COLLAPSED_WIDTH,
} from './panel-layout.ts'
import type { PanelLayout } from './use-panel-layout.ts'

interface AppSidebarProps {
  layout: PanelLayout
  collapsed: boolean
  sessions: readonly SessionListItem[]
  projects: readonly SidebarProject[]
  sshConnections: readonly SshConnectionSnapshot[]
  onStartSession: StartSshSession
  selectedSessionId: string | null
  error: string | null
  busy: boolean
  navigationLocked: boolean
  deletingSessionIds: ReadonlySet<string>
  onCollapsedChange: (collapsed: boolean) => void
  onNewSession: () => void
  onSelectProject: (id?: string) => void
  onRenameProject: (id: string, name: string) => Promise<boolean>
  onRemoveProject: (id: string) => void
  onResume: (sessionId: string) => void
  onPinnedChange: (sessionId: string, pinned: boolean) => void
  onRename: RenameSession
  onDelete: (sessionId: string, options: DeleteSessionOptions) => Promise<DeleteSessionResult | null>
  onError: (message: string) => void
  onOpenSettings: () => void
}

export function AppSidebar(props: AppSidebarProps) {
  const { layout } = props
  const [resizing, setResizing] = useState(false)
  const [renameTargetId, setRenameTargetId] = useState<string | null>(null)
  const renameTarget = renameTargetId ? props.sessions.find(session => session.sessionId === renameTargetId) : null
  const [deleteTargets, setDeleteTargets] = useState<{ sessionId: string; remoteFailure?: RemoteCleanupFailure; cleanedScratchIds?: string[]; deleteDirectory?: boolean; error?: string }[]>([])
  const deleteTarget = deleteTargets[0]
  const requestDelete = useCallback((sessionId: string) => setDeleteTargets(targets => [...targets, { sessionId }]), [])
  const closeDeleteDialog = useCallback(() => setDeleteTargets(targets => targets.slice(1)), [])
  const [pinnedCollapsed, setPinnedCollapsed] = useSidebarGroupCollapsed('pinned')
  const deleteSession = async (sessionId: string, options: DeleteSessionOptions) => {
    const result = await props.onDelete(sessionId, options)
    if (result && !result.ok && result.remoteCleanupFailure) {
      const target = { sessionId, remoteFailure: result.remoteCleanupFailure, cleanedScratchIds: result.cleanedScratchIds, deleteDirectory: options.deleteDirectory, error: result.error }
      // 并发失败排在当前确认之后，不能替换用户正在确认的其它会话。
      setDeleteTargets(targets => [...targets.filter(item => item.sessionId !== sessionId), target])
    }
    return result
  }
  const hasSsh = useMemo(() => props.sessions.some(item => item.workspace?.mode === 'ssh'), [props.sessions])
  const { groups } = useSshGroups(hasSsh)
  const { pinned: pinnedSessions, recent: recentSessions, byProject, serverGroups, groupNames } = useMemo(
    () => groupSidebarSessions(props.sessions, props.projects, groups), [props.sessions, props.projects, groups],
  )
  const needsAttention = props.sessions.some((session) =>
    session.hasUnreadCompletion
    || (session.hasPendingQuestions && session.sessionId !== props.selectedSessionId))
  const renderSessions = (sessions: readonly SessionListItem[]) => <SessionItems
    groupNames={groupNames}
    sessions={sessions} selectedSessionId={props.selectedSessionId} busy={props.busy}
    navigationLocked={props.navigationLocked} deletingSessionIds={props.deletingSessionIds}
    onResume={props.onResume} onError={props.onError} onPinnedChange={props.onPinnedChange}
    onRequestDelete={requestDelete} onRequestRename={setRenameTargetId} />

  return (
    <aside
      ref={layout.refs.left}
      className="wc-resizable-panel relative z-20 h-full shrink-0 transition-[width] duration-[var(--wc-motion-layout)] ease-out"
      data-panel-open={!props.collapsed}
      style={{ width: props.collapsed ? SESSION_SIDEBAR_COLLAPSED_WIDTH : panelWidthExpression('left', layout.widths.left) }}
      aria-label="会话侧栏"
    >
      {(!props.collapsed || resizing) && (
        <PanelResizeHandle
          side="left"
          layout={layout}
          onResizeActiveChange={setResizing}
        />
      )}
      <div className="wc-shell-panel flex h-full min-w-0 flex-col bg-[var(--wc-sidebar)]">
        <div className="relative h-14 shrink-0">
          <button
            type="button"
            className="wc-icon-button absolute left-3 top-3"
            aria-label={props.collapsed ? '展开会话侧栏' : '收起会话侧栏'}
            title={props.collapsed ? '展开侧栏' : '收起侧栏'}
            onClick={() => props.onCollapsedChange(!props.collapsed)}
          >
            <SidebarToggleIcon side="left" size={17} />
          </button>
          <div
            className={`pointer-events-none absolute left-1/2 top-1/2 whitespace-nowrap text-sm font-semibold tracking-tight transition-[opacity,transform] duration-200 ease-out ${
              props.collapsed
                ? '-translate-x-1/2 -translate-y-1/2 scale-95 opacity-0'
                : '-translate-x-1/2 -translate-y-1/2 scale-100 opacity-100'
            }`}
            aria-hidden={props.collapsed}
          >
            WhyCode
          </div>
        </div>

        <div className="px-2">
          <button
            type="button"
            className="wc-focus-ring relative z-10 flex h-10 w-full items-center gap-2 overflow-hidden rounded-xl border border-[var(--wc-line)] bg-[var(--wc-surface-strong)] px-3 text-sm shadow-[1px_2px_0_rgb(43_46_41_/_5%)] transition-colors enabled:hover:border-[var(--wc-line-strong)] enabled:hover:bg-[var(--wc-hover)]"
            disabled={props.busy}
            onClick={props.onNewSession}
            title="新建会话"
          >
            <Plus className="shrink-0" size={17} />
            <span className="wc-sidebar-label" data-collapsed={props.collapsed}>新会话</span>
          </button>
        </div>

        <div className="relative min-h-0 flex-1">
          <div
            className={`absolute inset-0 flex flex-col items-center gap-1 px-2 pt-3 transition-[opacity,transform] duration-200 ease-out ${
              props.collapsed
                ? 'translate-x-0 opacity-100'
                : 'pointer-events-none -translate-x-2 opacity-0'
            }`}
            aria-hidden={!props.collapsed}
            inert={!props.collapsed}
          >
            <button
              type="button"
              className="wc-icon-button relative"
              aria-label={needsAttention ? '展开并查看待处理的会话' : '展开并查看会话'}
              title="会话"
              onClick={() => props.onCollapsedChange(false)}
            >
              <MessageSquare size={17} />
              {needsAttention && (
                <span className="absolute right-1 top-1 size-2 rounded-full bg-[var(--wc-status-running)]" />
              )}
            </button>
          </div>
          <div
            className={`wc-scrollbar absolute inset-0 overflow-x-hidden overflow-y-auto bg-[var(--wc-sidebar)] px-2 pb-3 pt-4 transition-[opacity,transform] duration-200 ease-out ${
              props.collapsed
                ? 'pointer-events-none -translate-x-3 opacity-0'
                : 'translate-x-0 opacity-100'
            }`}
            aria-hidden={props.collapsed}
            inert={props.collapsed}
          >
            {props.error && <SidebarError text={props.error} />}
            {pinnedSessions.length > 0 && (
              <section className="mb-4">
                <div className="mb-1 flex h-7 items-center gap-1 px-2">
                  <button
                    type="button"
                    className="wc-focus-ring flex min-w-0 items-center gap-1 rounded-md wc-type-caption font-medium text-[var(--wc-faint)] hover:text-[var(--wc-muted)]"
                    aria-expanded={!pinnedCollapsed}
                    aria-label={pinnedCollapsed ? '展开置顶会话' : '收起置顶会话'}
                    title={pinnedCollapsed ? '展开置顶会话' : '收起置顶会话'}
                    onClick={() => setPinnedCollapsed(!pinnedCollapsed)}
                  >
                    <span>置顶</span><ChevronDown size={12} className={`transition-transform ${pinnedCollapsed ? '-rotate-90' : ''}`} />
                  </button>
                </div>
                {!pinnedCollapsed && (
                  renderSessions(pinnedSessions)
                )}
              </section>
            )}
            <SidebarProjects projects={props.projects} serverGroups={serverGroups}
              sshConnections={props.sshConnections} onStartSession={props.onStartSession}
              busy={props.busy || props.navigationLocked} onSelect={props.onSelectProject}
              onRename={props.onRenameProject} onRemove={props.onRemoveProject}
              sessionsByProject={byProject} renderSessions={renderSessions} />
            {recentSessions.length > 0 && (
              <section className="mb-4">
                <h2 className="mb-1 whitespace-nowrap px-2 wc-type-caption font-medium tracking-wide text-[var(--wc-faint)]">
                  最近
                </h2>
                {renderSessions(recentSessions)}
              </section>
            )}
          </div>
        </div>

        <div className="p-2">
          <button
            type="button"
            className="wc-focus-ring relative flex h-10 w-full items-center gap-2 overflow-hidden rounded-xl px-3 text-sm text-[var(--wc-muted)] transition-colors hover:bg-black/[0.045] hover:text-[var(--wc-ink)]"
            onClick={props.onOpenSettings}
            title="设置"
          >
            <Settings className="shrink-0" size={17} />
            <span className="wc-sidebar-label" data-collapsed={props.collapsed}>设置</span>
          </button>
        </div>

        {renameTarget && <SessionNameDialog key={renameTarget.sessionId} sessionId={renameTarget.sessionId} title={renameTarget.title}
          onRename={props.onRename} onClose={() => setRenameTargetId(null)} />}
        {deleteTarget && <SessionDeleteDialog key={deleteTarget.sessionId} sessionId={deleteTarget.sessionId}
          workspaceMode={props.sessions.find(session => session.sessionId === deleteTarget.sessionId)?.workspace?.mode}
          initialDeleteDirectory={deleteTarget.deleteDirectory} error={deleteTarget.error}
          remoteFailure={deleteTarget.remoteFailure} cleanedScratchIds={deleteTarget.cleanedScratchIds} onClose={closeDeleteDialog} onDelete={deleteSession} onError={props.onError} />}
      </div>
    </aside>
  )
}

function SidebarError({ text }: { text: string }) {
  return (
    <p className="mx-1 mb-3 rounded-xl bg-[#eee2dc] px-3 py-2 text-xs text-[#8a514e]" role="alert">
      {text}
    </p>
  )
}
