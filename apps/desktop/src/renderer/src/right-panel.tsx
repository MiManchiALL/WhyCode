import { serverViewId } from '../../shared/workspace.ts'
import type { SshServerView } from '@whycode/core/ssh'
import type { SkillSummary, SubagentSummary } from '@whycode/core'
import { useEffect, useMemo } from 'react'
import { FolderOpen, Globe, Maximize2, Minimize2, PanelRightClose, Plus, SquareTerminal } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { RightPanelFilePreview } from './right-panel-file.tsx'
import { RightPanelChanges } from './right-panel-changes.tsx'
import { CompactionSummaryPanel } from './compaction-summary-panel.tsx'
import { GitPanel } from './git-panel.tsx'
import type { GitActionAccess, GitData } from './git-data.ts'
import { WorkspaceBrowser } from './workspace-browser.tsx'
import {
  activeRightPanelPage,
  canAddRightPanelTab,
  browserReferencePage,
  type RightPanelPage,
  type RightPanelSessionState,
} from './right-panel-state.ts'
import { SubagentPanelContent } from './subagent-panel.tsx'
import { MarkdownNavigation } from './markdown-content.tsx'
import { resolveWorkspaceFilePath } from './local-files.ts'
import { RightPanelTabs } from './right-panel-tabs.tsx'
import { TerminalPanel } from './terminal-panel.tsx'
import type { WorkspaceBrowserPosition } from './workspace-browser-position.ts'
import { WorkspaceDirectories } from './workspace-directories.ts'
import { BrowserSurfaces } from './browser-surfaces.tsx'
import { useBrowserHostState } from './browser-host-state.ts'
import type { PathReference } from './path-reference.ts'
import { browserAddress } from '../../shared/browser.ts'
import type { BrowserReferenceImage } from '../../shared/browser-reference.ts'
import type { ImageDraft } from './image-draft.ts'
import { CodeReviewSurface, type CodeReview } from './code-review.tsx'
import { codePreviewVersion } from './code-reference.ts'
import { CodeCommentMarker } from './code-reference-chips.tsx'

interface RightPanelProps {
  codeReview: Omit<CodeReview, 'version'> | null
  gitData: GitData
  gitRevision: string
  gitAccess: GitActionAccess
  remote?: boolean
  active: boolean
  loading: boolean
  runtimeId: string
  viewId: string
  server?: string
  refreshRevision: string
  parentSessionId: string | null
  subagents: readonly SubagentSummary[]
  conversationFontSize: number
  skills: readonly SkillSummary[]
  projectDir: string | null
  workspacePath: string | null
  fullscreen: boolean
  onToggleFullscreen: () => void
  onCollapse: () => void
  state: RightPanelSessionState
  reservedServerTabs: number
  onOpenPage: (page: RightPanelPage, owner?: SshServerView) => void
  onUpdatePage: (page: RightPanelPage) => void
  onRegisterBrowserPage: (runtimeId: string, sessionId: string | null, page: Extract<RightPanelPage, { kind: 'browser' }>) => void
  onSelectTab: (tabId: string) => void
  onCloseTab: (tabId: string) => void
  onMoveTab: (tabId: string, targetId: string) => void
  terminalOpening: boolean
  terminalUnavailableReason?: string
  onOpenTerminal: () => void
  canReferencePath: boolean
  onReferencePath: (runtimeId: string, reference: PathReference) => void
  canReferenceBrowser: boolean
  onReferenceBrowser: (runtimeId: string, image: BrowserReferenceImage, replaceId?: string) => boolean
  referenceDrafts: readonly ImageDraft[]
  workspacePosition?: WorkspaceBrowserPosition
  onWorkspacePositionChange: (position: WorkspaceBrowserPosition) => void
}

export function RightPanel(props: RightPanelProps) {
  const host = useBrowserHostState()
  const state = props.state
  const current = activeRightPanelPage(state)
  const version = codePreviewVersion(current)
  const ssh = current?.kind === 'file' ? current.ssh : undefined
  const review = useMemo(() => version && props.codeReview ? {
    ...props.codeReview, version, ...(ssh && { workspace: ssh.workingDirectory, ssh }),
  } : null, [version, props.codeReview, ssh])
  const comments = useMemo(() => props.codeReview?.items.filter(item => item.comment) ?? [], [props.codeReview?.items])
  const workspacePage = props.state.tabs.find(tab => tab.page.kind === 'workspace')?.page
  const expanded = workspacePage?.kind === 'workspace' ? workspacePage.expanded : undefined
  const directory = workspacePage?.kind === 'workspace' ? workspacePage.directory : undefined
  const hasWorkspace = expanded !== undefined
  const directories = useMemo(() => new WorkspaceDirectories(window.whycode, props.viewId, props.refreshRevision),
    [props.viewId, props.workspacePath, hasWorkspace])
  const browsing = !props.loading && props.active && activeRightPanelPage(props.state)?.kind === 'workspace'
  useEffect(() => () => directories.close(), [directories])
  useEffect(() => directories.retain(expanded ?? [], directory), [directories, expanded, directory])
  useEffect(() => directories.setActive(browsing, Boolean(props.remote)), [directories, browsing, props.remote])
  useEffect(() => directories.setRevision(props.refreshRevision), [directories, props.refreshRevision])
  useEffect(() => {
    if (!browsing) return
    const refresh = () => directories.invalidate()
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [directories, browsing])
  return (
    <aside className="relative flex h-full w-full flex-col border-l border-[var(--wc-line)] bg-[var(--wc-surface)]">
      <div className="flex h-11 shrink-0 items-center gap-1.5 border-b border-[var(--wc-line)] px-2">
        <RightPanelTabs key={props.parentSessionId ?? props.runtimeId} tabs={state.tabs} activeTabId={state.activeTabId}
          runtimeId={props.runtimeId} browserHost={host}
          subagents={props.subagents} onSelect={props.onSelectTab} onClose={props.onCloseTab}
          onMove={props.onMoveTab}>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <button
                type="button"
                className="wc-focus-ring flex size-7 shrink-0 items-center justify-center rounded-lg text-[var(--wc-muted)] hover:bg-black/[0.05] disabled:opacity-50"
                aria-label="新建右侧标签页"
                title="新建标签页"
                disabled={!props.runtimeId}
              >
                <Plus size={15} />
              </button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content className="wc-menu-content min-w-36" align="start" sideOffset={5}>
                <DropdownMenu.Item className="wc-menu-item" disabled={!props.workspacePath} onSelect={() => openWorkspace(props)}>
                  <FolderOpen size={15} />
                  <span>当前工作路径</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" title={props.terminalUnavailableReason} disabled={Boolean(props.terminalUnavailableReason) || props.terminalOpening || !canAddRightPanelTab(props.state)} onSelect={props.onOpenTerminal}>
                  <SquareTerminal size={15} />
                  <span>终端</span>
                </DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!canAddRightPanelTab(props.state)} onSelect={() => openBrowser(props)}>
                  <Globe size={15} /><span>内置浏览器</span>
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </RightPanelTabs>
        {!props.loading && <CodeCommentMarker items={comments} onRemove={props.codeReview?.disabled ? undefined : props.codeReview?.remove} />}
        <button type="button" className="wc-preview-action" title={props.fullscreen ? '退出全屏' : '全屏'} aria-label={props.fullscreen ? '退出全屏' : '全屏'} onClick={props.onToggleFullscreen}>
          {props.fullscreen ? <Minimize2 size={15} /> : <Maximize2 size={15} />}
        </button>
        {props.fullscreen && <button type="button" className="wc-preview-action" title="收起右侧栏" aria-label="收起右侧栏" onClick={props.onCollapse}><PanelRightClose size={15} /></button>}
      </div>
      {!props.loading && <CodeReviewSurface review={props.active ? review : null}>
        <RightPanelContent {...props} state={state} directories={directories} />
      </CodeReviewSurface>}
      <BrowserSurfaces runtimeId={props.runtimeId} sessionId={props.parentSessionId} active={!props.loading && props.active} fullscreen={props.fullscreen} state={state}
        reservedServerTabs={props.reservedServerTabs}
        canReference={props.canReferenceBrowser} referenceDrafts={props.referenceDrafts} onReference={props.onReferenceBrowser}
        onUpdate={props.onUpdatePage} onRegister={props.onRegisterBrowserPage} onOpen={props.onOpenPage} onClose={props.onCloseTab} />
    </aside>
  )
}

function RightPanelContent(props: RightPanelProps & { directories: WorkspaceDirectories }) {
  const page = activeRightPanelPage(props.state)
  if (!page) return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
      <button type="button" className="wc-focus-ring flex items-center gap-2 rounded-lg px-4 py-2 text-sm text-[var(--wc-muted)] hover:bg-black/[0.035] hover:text-[var(--wc-ink)] disabled:opacity-50" disabled={!props.runtimeId || !props.workspacePath} onClick={() => openWorkspace(props)}>
        <FolderOpen size={17} /><span>当前工作路径</span>
      </button>
      <button
        type="button"
        className="wc-focus-ring flex items-center gap-2 whitespace-nowrap rounded-lg px-4 py-2 text-sm text-[var(--wc-muted)] hover:bg-black/[0.035] hover:text-[var(--wc-ink)] disabled:opacity-50"
        onClick={props.onOpenTerminal}
        title={props.terminalUnavailableReason}
        disabled={Boolean(props.terminalUnavailableReason) || props.terminalOpening || !props.runtimeId}
      >
        <SquareTerminal size={17} className="shrink-0" />
        <span>{props.terminalOpening ? '正在打开终端…' : '终端'}</span>
      </button>
      <button type="button" className="wc-focus-ring flex items-center gap-2 rounded-lg px-4 py-2 text-sm text-[var(--wc-muted)] hover:bg-black/[0.035] hover:text-[var(--wc-ink)] disabled:opacity-50"
        disabled={!props.runtimeId} onClick={() => openBrowser(props)}><Globe size={17} /><span>内置浏览器</span></button>
    </div>
  )
  switch (page.kind) {
    case 'git':
      return props.active ? <GitPanel key={props.viewId} runtimeId={props.viewId} page={page}
        branchData={props.gitData} revision={props.gitRevision} access={props.gitAccess} remote={props.remote} onOpenPage={props.onOpenPage} /> : null
    case 'browser': return null
    case 'compaction':
      return props.active ? <CompactionSummaryPanel key={`${props.runtimeId}:${page.index}`}
        runtimeId={props.runtimeId} index={page.index} /> : null
    case 'changes':
      return props.active ? <RightPanelChanges key={`${props.runtimeId}:${page.checkpointIds.join(',')}`}
        runtimeId={props.runtimeId} projectDir={props.projectDir} remote={props.remote} page={page} onOpenPage={props.onOpenPage} />
        : <div className="min-h-0 flex-1" />
    case 'workspace':
      return props.active && props.workspacePath ? <WorkspaceBrowser
        key={`${props.viewId}:${props.workspacePath}:${page.directory ?? ''}`} server={props.server}
        runtimeId={props.runtimeId} canReferencePath={props.canReferencePath} onReferencePath={props.onReferencePath}
        directories={props.directories} rootPath={props.workspacePath} directory={page.directory ?? ''} expanded={page.expanded}
        position={props.workspacePosition} onPositionChange={props.onWorkspacePositionChange}
        onExpandedChange={expanded => props.onUpdatePage({ ...page, expanded })}
        onOpenFile={(path, name) => props.onOpenPage({ kind: 'file', path, name, source: { kind: 'current' } })}
      /> : <div className="min-h-0 flex-1" />
    case 'terminal':
      return <TerminalPanel key={page.terminal.id} terminal={page.terminal} active={props.active} />
    case 'file': {
      const viewId = page.ssh ? serverViewId(props.runtimeId, page.ssh) : props.viewId
      return props.active ? (
        <MarkdownNavigation baseDir={resolveWorkspaceFilePath('..', page.path)} workspaceDir={page.ssh?.workingDirectory ?? props.workspacePath}
          onNavigate={next => props.onOpenPage(next, page.ssh)}>
          <RightPanelFilePreview
            key={filePageKey(viewId, page)}
            runtimeId={page.source.kind === 'current' ? viewId : props.runtimeId}
            server={props.server && (page.ssh?.label ?? props.server)}
            refreshRevision={props.refreshRevision}
            page={page}
            onChange={props.onUpdatePage}
            onReferenceInBrowser={props.canReferenceBrowser
              ? path => props.onOpenPage(browserReferencePage(props.state, browserAddress(path), true, { kind: 'new' }, undefined, props.remote, page.ssh)) : undefined}
          />
        </MarkdownNavigation>
      ) : <div className="min-h-0 flex-1" />
    }
    case 'subagent-overview':
    case 'subagent-transcript':
      return (
        <MarkdownNavigation baseDir={props.projectDir} onNavigate={props.onOpenPage}>
          <SubagentPanelContent
            active={props.active}
            runtimeId={props.runtimeId}
            parentSessionId={props.parentSessionId}
            subagents={props.subagents}
            conversationFontSize={props.conversationFontSize}
            skills={props.skills}
            projectDir={props.projectDir}
            page={page}
            onSelect={(subagentId) => props.onOpenPage({ kind: 'subagent-transcript', subagentId })}
            onBack={() => props.onOpenPage({ kind: 'subagent-overview' })}
          />
        </MarkdownNavigation>
      )
  }
}

function filePageKey(
  runtimeId: string,
  page: Extract<RightPanelPage, { kind: 'file' }>,
): string {
  const source = page.source.kind === 'current'
    ? 'current'
    : `${page.source.toolUseId}:${page.source.toolName}`
  return `${runtimeId}:${page.path}:${source}`
}

function openWorkspace(props: RightPanelProps): void {
  props.onOpenPage({ kind: 'workspace', expanded: [] })
}

function openBrowser(props: RightPanelProps): void {
  props.onOpenPage({ kind: 'browser', id: crypto.randomUUID(), url: 'about:blank', title: '' })
}
