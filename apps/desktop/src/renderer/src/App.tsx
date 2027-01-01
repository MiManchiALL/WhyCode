import { serverReferenceError, sshServerView, type SshServerView } from '@whycode/core/ssh'
import { useRemoteHost } from './use-remote-host.ts'
import { isRemoteWorkspace } from '../../shared/workspace.ts'
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from 'react'
import { MessageCircleQuestionMark } from 'lucide-react'
import { ForkProgressDialog } from './session-loading.tsx'
// 注意：Renderer 只能从浏览器安全的子路径导入运行时值；从 '@whycode/core' 根导入值会把
// Node 内置模块拖进渲染端导致白屏（types 导入不受此限）
import type { PermissionMode } from '@whycode/core/permissions'
import type { SkillSummary } from '@whycode/core/skills'
import type {
  BackgroundTaskState,
  BackgroundTaskSummary,
  BtwMode,
  CoreCommand,
  ModelRequestSettings,
  SessionForkOrigin,
  SubagentState,
  SubagentSummary,
} from '@whycode/core'
import {
  type QuestionSubmission,
  type AgentStatus,
  type ContextUsageInfo,
  type CoreEvent,
  type QueuedUserMessage,
  type ToolFileChange,
} from '@whycode/core/events'
import {
  isSessionActivityEvent,
  type RuntimeEventEnvelope,
  type RuntimeSnapshot,
  type SessionListItem,
  type DeleteSessionOptions,
  type DeleteSessionResult,
} from '../../shared/session.ts'
import { mcpSettingsProject, type ModelListItem } from '../../shared/settings.ts'
import { attachmentFallbackText } from '../../shared/user-message.ts'
import {
  workspaceDisplayDirectory, workspaceViewId, sshWorkspaceView, serverViewKey,
  type RuntimeWorkspace,
  type StartWorkspaceRequest,
} from '../../shared/workspace.ts'
import {
  applyCoreEvent,
  checkpointRestoreAnchorIds,
  createConversationState,
  editableUserBlockId,
  runtimeEventsAfterSnapshot,
  resumeTargetCommitted,
  voteLabel,
  type Block,
} from '../../shared/conversation-state.ts'
import {
  isCurrentSessionDeletion,
  updateDeletingSessions,
} from './session-deletion-state.ts'
import { reconcileQuestionDraft } from './question-progress.ts'
import { ComposerActionButton } from './composer-action-button.tsx'
import { QuestionCard } from './question-card.tsx'
import { ProcessingTime } from './processing-time.ts'
import { ConversationView } from './conversation-view.tsx'
import { prepareBottomFileChanges, type ResponseFileChangesResult } from './response-file-changes-data.ts'
import { restoreConversationSnapshot } from '../../shared/conversation-history.ts'
import { liveTailNeedsTrimming } from '../../shared/conversation-window.ts'
import { useConversationHistory } from './use-conversation-history.ts'
import { ConversationNavigator } from './conversation-navigator.tsx'
import { presentBtwConversations } from './conversation-btw-groups.ts'
import {
  conversationSections,
  mainResponseActions,
} from '../../shared/conversation-sections.ts'
import { thinkingGapRevealDelay } from './thinking-gap.ts'
import { ThinkingGapIndicator } from './thinking-gap-indicator.tsx'
import { connectionFor, useSshConnections } from './use-ssh-workspace-connection.ts'
import { SshActionsProvider } from './ssh-actions.tsx'
import { ConnectionSettingsPanel } from './connection-settings-panel.tsx'
import { useConversationFontSize } from './conversation-font-size.ts'
import { useCompletionSound } from './use-completion-sound.ts'
import { RetainedWorkspaceCleanup } from './retained-workspace-cleanup.ts'
import { gitConnectionUnavailableReason, useGitSnapshot } from './git-data.ts'
import { defaultGitPage } from './right-panel-state.ts'
import { gitOverviewPage, useGitComparisonRecovery } from './git-comparison.ts'
import {
  ImageDraftStrip,
  useImageDrafts,
} from './image-attachments.tsx'
import {
  prepareImageDrafts,
  releaseImageDrafts,
  restoredImageDrafts,
} from './image-draft.ts'
import { collectPastedFiles } from './attachment-paste.ts'
import { classifyAttachmentFiles, useAttachmentDropTarget } from './attachment-drop.ts'
import { AttachmentDropOverlay } from './attachment-drop-overlay.tsx'
import {
  DocumentDraftStrip,
  useDocumentDrafts,
} from './document-attachments.tsx'
import {
  prepareDocumentDrafts,
  restoredDocumentDrafts,
} from './document-draft.ts'
import { composerKeyAction, composerPrimaryAction } from './composer-key.ts'
import { ComposerInput } from './composer-input.tsx'
import { composerServers, ComposerServersContext } from './server-picker.tsx'
import { ComposerText, ComposerValue } from './composer-text.ts'
import { SessionViews } from './session-views.ts'
import { composerDraftKey, type QuestionDraft } from './composer-drafts.ts'
import { ComposerCodeReferences, codeReferenceMessage, draftCodeReference, splitCodeReferenceMessage } from './code-reference.ts'
import { CodeReferenceChips } from './code-reference-chips.tsx'
import type { CodeReview } from './code-review.tsx'
import {
  ComposerSubmissions,
  composerInputIds,
  composerSubmissionPreview,
  presentPendingInputs,
  releasePendingInputs,
  prependComposerDraft,
  type ComposerSubmission,
} from './composer-submissions.ts'
import { PendingUserMessage } from './pending-user-message.tsx'
import { WorkspaceContextBar } from './workspace-context-bar.tsx'
import { MarkdownNavigation } from './markdown-content.tsx'
import { canChangeSessionWorkspace } from './workspace-selection.ts'
import { SkillChips, ComposerSlashMenu } from './skill-picker.tsx'
import { useScrollIntent } from './use-scroll-intent.ts'
import { useSkillComposer } from './use-skill-composer.ts'
import type { ComposerCommandId } from './skill-trigger.ts'
import { AppSidebar } from './app-sidebar.tsx'
import { sessionSshGroup } from './sidebar-preferences.ts'
import { pruneSidebarProjectCollapse } from './sidebar-collapse.ts'
import type { SidebarProject } from '../../shared/projects.ts'
import { TaskHeader } from './task-header.tsx'
import { normalizeSessionName } from '../../shared/session-name.ts'
import { ComposerToolbar } from './composer-toolbar.tsx'
import { isSubagentRunning } from './subagent-presentation.ts'
import { TaskInspector } from './task-inspector.tsx'
import { ComposerMcpStatus } from './composer-mcp-status.tsx'
import { RightPanel } from './right-panel.tsx'
import { guardBrowserAction, routeBrowserPage } from './browser-host-state.ts'
import { disposeTerminalView, loadTerminalViews } from './terminal-panel.tsx'
import { PanelResizeHandle } from './panel-resize-handle.tsx'
import { panelWidthExpression, type PanelSide } from './panel-layout.ts'
import { usePanelLayout } from './use-panel-layout.ts'
import { WorktreePreparation } from './worktree-preparation.tsx'
import {
  closeRightPanelTab,
  closeBrowserTabs,
  canAddRightPanelTab,
  moveRightPanelTab,
  updateRightPanelPage,
  browserReferencePage,
  openRightPanelPage as openRightPanelPageState,
  rightPanelSessionKey,
  registerBrowserPage,
  selectRightPanelTab as selectRightPanelTabState,
  type RightPanelPage,
  type RightPanelSessionState,
  type ServerSelection,
} from './right-panel-state.ts'
import { watchBrowserData } from './browser-data-state.ts'
import { ComposerFileChanges } from './composer-file-changes.tsx'
import { ApprovalCard, type Approval } from './approval-card.tsx'
import {
  applyExpandedOverrides,
  type ConversationScrollPosition,
} from './conversation-presentation.ts'
import {
  captureConversationScrollPosition, nearHistoryEdge,
  restoreConversationScrollPosition,
  scrollConversationToTarget,
  type ConversationScrollAlignment,
} from './conversation-scroll.ts'
import { ConversationEventBuffer } from './conversation-event-buffer.ts'
import { subscribeRuntimeEventBatches } from './runtime-event-stream.ts'
import {
  HistoryInputPreviews,
  QueuedMessageList,
  type QueuedMessageAction,
} from './queued-message-card.tsx'
import {
  ConversationFeedbackContext,
  ConversationFeedbackToast,
  useConversationFeedbackState,
} from './conversation-feedback.tsx'
import { conversationEventFeedback } from './conversation-feedback-state.ts'
import type { CheckpointRestoreRequest } from './checkpoint-restore-controls.ts'

export function App() {
  const [runtimeId, setRuntimeId] = useState('')
  const [view, setView] = useState(() => createConversationState())
  const [initialFileChanges, setInitialFileChanges] = useState<ResponseFileChangesResult>()
  const [input] = useState(() => new ComposerText())
  const [codeReferences] = useState(() => new ComposerCodeReferences())
  const codeItems = useSyncExternalStore(codeReferences.subscribe, codeReferences.getSnapshot)
  const setInput = input.set
  const inputEmpty = useSyncExternalStore(input.subscribe, input.isEmpty)
  const [btwMode, setBtwModeState] = useState<BtwMode | null>(null)
  const [status, setStatus] = useState<AgentStatus>('idle')
  const [workStartedAt, setWorkStartedAt] = useState<number | null>(null)
  const [stopping, setStopping] = useState(false)
  const [sessionTransition, setSessionTransition] = useState<'workspace' | 'fork' | null>(null)
  const sessionTransitionPending = sessionTransition !== null
  const [questionInput] = useState(() => new ComposerValue<QuestionDraft | undefined>(undefined))
  const questionCollapsed = useSyncExternalStore(questionInput.subscribe, () => Boolean(questionInput.getSnapshot()?.collapsed))
  const [composerSubmissions] = useState(() => new ComposerSubmissions())
  const pendingSubmissions = useSyncExternalStore(composerSubmissions.subscribe, composerSubmissions.getSnapshot)
  const activeSubmission = pendingSubmissions.get(runtimeId)
  const submissionPending = Boolean(activeSubmission)
  const restoredSubmissionPending = Boolean(activeSubmission?.draft.restoredInputIds.length)
  const worktreePreparation = activeSubmission?.worktreeBaseRef !== undefined
    ? { baseRef: activeSubmission.worktreeBaseRef }
    : null
  const [models, setModels] = useState<ModelListItem[]>([])
  const [modelSelection, setModelSelection] = useState<{ modelId: string; settings: ModelRequestSettings }>({
    modelId: '', settings: { reasoningEffort: 'default' },
  })
  const { modelId, settings: modelSettings } = modelSelection
  const [contextUsage, setContextUsage] = useState<ContextUsageInfo | null>(null)
  const [backgroundTasks, setBackgroundTasks] = useState<BackgroundTaskSummary[]>([])
  const [gitStatusRevision, setGitStatusRevision] = useState(0)
  const [filePreviewInteractionRevision, setFilePreviewInteractionRevision] = useState(0)
  const [subagents, setSubagents] = useState<SubagentSummary[]>([])
  const [activeSkills, setActiveSkills] = useState<SkillSummary[]>([])
  const [currentFileChanges, setCurrentFileChanges] = useState<ToolFileChange[]>([])
  const [showMcpStatus, setShowMcpStatus] = useState(false)
  const [committedRightPanelState, setRightPanelState] = useState<RightPanelSessionState>({
    open: false,
    tabs: [],
    activeTabId: null,
    inspectorView: 'plan',
  })
  const [rightPanelFullscreen, setRightPanelFullscreen] = useState(false)
  const [terminalOpening, setTerminalOpening] = useState(false)
  const [rightPanelResizeActive, setRightPanelResizeActive] = useState(false)
  const [settingsSection, setSettingsSection] = useState<'general' | 'ssh' | 'hosts' | null>(null)
  const showConnectionSettings = settingsSection !== null
  const [conversationFontSize, setConversationFontSize] = useConversationFontSize()
  const { enabled: completionSoundEnabled, setEnabled: setCompletionSoundEnabled, play: playCompletionSound } = useCompletionSound()
  const [approval, setApproval] = useState<Approval | null>(null)
  const [workspace, setWorkspace] = useState<RuntimeWorkspace>({ mode: 'none' })
  const [queued, setQueued] = useState<QueuedUserMessage[]>([])
  const [queuedMessagesCollapsed, setQueuedMessagesCollapsed] = useState(false)
  const [queuedActionPending, setQueuedActionPending] = useState<
    Partial<Record<string, QueuedMessageAction>>
  >({})
  const queueEditPending = Object.values(queuedActionPending).includes('edit')
  const [restoredInputIds, setRestoredInputIds] = useState<string[]>([])
  const [restoredQueue, setRestoredQueue] = useState<QueuedUserMessage[]>([])
  const [permMode, setPermMode] = useState<PermissionMode>('default')
  const [consensus, setConsensus] = useState<{ ready: boolean; reason: string | null; enabled: boolean }>({ ready: false, reason: null, enabled: false })
  const [sessions, setSessions] = useState<SessionListItem[]>([])
  const [projects, setProjects] = useState<SidebarProject[]>([])
  const [sessionListError, setSessionListError] = useState<string | null>(null)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [deletingSessionIds, setDeletingSessionIds] = useState<ReadonlySet<string>>(() => new Set())
  const [resumingSessionId, setResumingSessionIdState] = useState<string | null>(null)
  const [checkpointRestoreToolUseId, setCheckpointRestoreToolUseId] = useState<string | null>(null)
  const { conversationFeedback, showConversationFeedback, dismissConversationFeedback, clearSessionFeedback } = useConversationFeedbackState()
  const [forkOrigin, setForkOrigin] = useState<SessionForkOrigin | null>(null)
  /** 协商进行中的状态条文案（null = 无协商） */
  const [negoStatus, setNegoStatus] = useState<string | null>(null)
  const scrollRef = useRef<HTMLElement>(null)
  const conversationContentRef = useRef<HTMLDivElement>(null)
  const rightPanelStateRef = useRef(committedRightPanelState)
  const [sessionViews] = useState(() => new SessionViews())
  const sessionTransitionPendingRef = useRef<{ promise: Promise<void>; finish: () => void } | null>(null)
  const resumingSessionIdRef = useRef<string | null>(null)
  const resumeRequestRef = useRef<Promise<void> | null>(null)
  const deletingSessionIdsRef = useRef(deletingSessionIds)
  const runtimeIdRef = useRef('')
  const sessionIdRef = useRef<string | null>(null)
  const activeEventSequenceRef = useRef(0)
  const sessionListRefreshInFlightRef = useRef<Promise<void> | null>(null)
  const sessionListRefreshRequestedRef = useRef(false)
  const backgroundTaskRevisionRef = useRef(-1)
  const backgroundTaskStatesRef = useRef(new Map<string, BackgroundTaskState>())
  const subagentRevisionRef = useRef(-1)
  const subagentStatesRef = useRef(new Map<string, SubagentState>())
  const hydratingRuntimeIdRef = useRef<string | null>(null)
  const backgroundEventsRef = useRef(new Map<string, {
    event: CoreEvent
    sequence: number
    sessionId: string | null
    occurredAt: string
  }[]>())
  const restoredInputIdsRef = useRef(restoredInputIds)
  restoredInputIdsRef.current = restoredInputIds
  const pendingScrollRestoreRef = useRef<ConversationScrollPosition | null>(null)
  const conversationScrollReleaseRef = useRef<(() => void) | null>(null)
  const [expansionRevision, setExpansionRevision] = useState(0)
  const expandedIdsRef = useRef(view.expanded)
  rightPanelStateRef.current = committedRightPanelState
  const loadingConversation = resumingSessionId !== null && resumingSessionId !== sessionIdRef.current
  // 描述符跟随导航展示；只有成功快照才能移交可写状态，失败时仍属于原会话。
  const rightPanelState = loadingConversation
    ? sessionViews.panels.get(resumingSessionId)
    : committedRightPanelState
  const panelFullscreen = rightPanelFullscreen && rightPanelState.open
  // 记录上次跟随的底部坐标，区分正文重新排版和同一布局内的滚动。null 表示正在阅读正文。
  const followedBottom = useRef<number | null>(0)
  const scrollToEnd = useCallback(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    followedBottom.current = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
    scroller.scrollTop = followedBottom.current
  }, [])
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const releaseConversationScroll = useCallback(() => {
    const release = conversationScrollReleaseRef.current
    conversationScrollReleaseRef.current = null
    release?.()
  }, [])
  const historyTarget = useRef<string | null>(null)
  const previewSession = useRef<string | null>(null)
  const scrollDirection = useRef<'older' | 'newer' | null>(null)
  const lastScrollTop = useRef(0)
  const history = useConversationHistory(view, {
    beforePage(location) {
      historyTarget.current = location.kind === 'around' ? location.id : null
      const el = scrollRef.current
      if (!el || location.kind === 'around') return
      if (!nearHistoryEdge(el, location.kind)) return false
      pendingScrollRestoreRef.current = captureConversationScrollPosition(el, followedBottom.current !== null)
    },
    onError: message => showError(message),
  })
  const loadingBody = loadingConversation && !history.preview
  useLayoutEffect(() => {
    if (resumingSessionId || !liveTailNeedsTrimming(view)) return
    const el = scrollRef.current
    const scroll = el ? captureConversationScrollPosition(el, followedBottom.current !== null) : null
    pendingScrollRestoreRef.current = scroll
    setView(history.trimLive(view, history.view, scroll?.anchor?.blockId ?? scroll?.anchor?.sectionId))
  }, [view, history.trimLive, history.view, resumingSessionId])
  const prefetch = useCallback((direction: 'older' | 'newer') => {
    const el = scrollRef.current
    if (!el || loadingBody || pendingScrollRestoreRef.current) return
    if (nearHistoryEdge(el, direction)) void history.read(direction)
  }, [history.read, loadingBody])
  const recentlyScrolledAway = useScrollIntent(scrollRef, () => {
    if (followedBottom.current !== null) releaseConversationScroll()
    followedBottom.current = null
    pendingScrollRestoreRef.current = null
  }, !loadingBody, direction => {
    scrollDirection.current = direction
    prefetch(direction)
  })
  const btwModeRef = useRef<BtwMode | null>(null)
  const slashCommandRef = useRef<(command: ComposerCommandId) => void>(() => {})
  const conversationEventBufferRef = useRef<ConversationEventBuffer | null>(null)
  if (!conversationEventBufferRef.current) {
    conversationEventBufferRef.current = new ConversationEventBuffer({
      flush: (events) => {
        setView((previous) => events.reduce(
          (current, { event, occurredAt }) => applyCoreEvent(current, event, occurredAt),
          previous,
        ))
      },
      requestFrame: (callback) => window.requestAnimationFrame(callback),
      cancelFrame: (id) => window.cancelAnimationFrame(id),
    })
  }
  const applyConversationEvent = useCallback((event: CoreEvent, occurredAt?: string) => {
    conversationEventBufferRef.current!.push(event, occurredAt)
  }, [])
  const blocks = view.blocks
  const submissionPreview = composerSubmissionPreview(activeSubmission, blocks, queued)
  const pendingMessage = submissionPreview?.location === 'conversation' ? submissionPreview.draft : null
  const pendingQueuedMessage = submissionPreview?.location === 'queue' ? submissionPreview.draft : null
  const projectDir = workspaceDisplayDirectory(workspace)
  const viewWorkspace = useMemo(() => workspace.mode === 'ssh' && committedRightPanelState.serverKey
    ? sshWorkspaceView(workspace, committedRightPanelState.serverKey) : workspace, [workspace, committedRightPanelState.serverKey])
  const viewId = workspaceViewId(runtimeId, viewWorkspace)
  const viewDirectory = workspaceDisplayDirectory(viewWorkspace)
  const explicitProjectSelected = workspace.mode !== 'pending-managed' && Boolean(projectDir)
  const conversationStarted = blocks.some((block) => block.kind === 'user')
  const presentedInputs = useMemo(() => presentPendingInputs(blocks, queued, workStartedAt !== null), [blocks, queued, workStartedAt])
  const sections = useMemo(
    () => conversationSections(blocks, workStartedAt),
    [blocks, workStartedAt],
  )
  const tailSections = useMemo(() => history.preview ? conversationSections(history.preview.blocks) : sections, [history.preview, sections])
  const readingSections = useMemo(() => history.view === history.tail ? tailSections
    : conversationSections(history.view.blocks, history.after === null ? workStartedAt : null),
  [history.view, history.tail, history.after, tailSections, workStartedAt])
  const presentationKey = previewSession.current ?? rightPanelSessionKey(runtimeId, sessionIdRef.current)
  const readingExpanded = useMemo(() => applyExpandedOverrides(
    history.view.expanded, sessionViews.presentations.get(presentationKey)?.expandedOverrides,
  ), [sessionViews, history.view.expanded, presentationKey, expansionRevision])
  expandedIdsRef.current = readingExpanded
  const btwPresentation = useMemo(
    () => presentBtwConversations(readingSections, readingExpanded, history.after === null),
    [readingSections, readingExpanded, history.after],
  )
  useEffect(() => releaseConversationScroll, [releaseConversationScroll])
  const scrollToConversation = useCallback((targetId: string | HTMLElement, alignment: ConversationScrollAlignment = 'start') => {
    const scroller = scrollRef.current
    if (!scroller) return false
    releaseConversationScroll()
    const navigation = scrollConversationToTarget(scroller, targetId, alignment)
    if (!navigation) return false
    conversationScrollReleaseRef.current = navigation.release
    lastScrollTop.current = scroller.scrollTop
    followedBottom.current = null
    setShowJumpBottom(true)
    return true
  }, [releaseConversationScroll])
  const navigateConversation = useCallback((targetId: string | HTMLElement, alignment: ConversationScrollAlignment = 'start') => {
    pendingScrollRestoreRef.current = null
    scrollDirection.current = null
    if (!scrollToConversation(targetId, alignment) && typeof targetId === 'string') {
      void history.read({ around: targetId })
    } else {
      history.cancel()
    }
  }, [history.cancel, history.read, scrollToConversation])
  const { latestForkTurnId, hasCompletedMainResponse } = useMemo(() => mainResponseActions(sections), [sections])
  const setBtwMode = useCallback((mode: BtwMode | null) => {
    btwModeRef.current = mode
    setBtwModeState(mode)
  }, [])
  const showError = useCallback((text: string) => {
    showConversationFeedback('error', text)
  }, [showConversationFeedback])
  const showBackgroundError = useCallback((text: string) => {
    showConversationFeedback('error', text, true)
  }, [showConversationFeedback])
  const hostConnection = useRemoteHost(workspace.mode === 'host' ? workspace.hostId : null, showBackgroundError)
  const sidebarHasSsh = useMemo(() => projects.some(project => project.remote)
    || sessions.some(session => session.workspace?.mode === 'ssh'), [projects, sessions])
  const { connections } = useSshConnections(workspace.mode === 'ssh' || sidebarHasSsh, showError)
  const sshConnections = Array.isArray(connections) ? connections : []
  const mentionServers = useMemo(() => composerServers(workspace, sshConnections), [workspace, sshConnections])
  const sshConnection = {
    connection: workspace.mode === 'ssh' ? connectionFor(sshConnections, workspace.target) : null,
    loading: connections === 'loading',
  }
  const historyNeedsSkillCatalog = useMemo(() => workspace.mode === 'ssh'
    && !history.preview && history.view.blocks.some(block => block.kind === 'tool' && block.call.name === 'Skill'),
  [workspace.mode, history.preview, history.view.blocks])
  const {
    menuId: composerMenuId,
    activeOptionId: composerActiveOptionId,
    catalog: skillCatalog,
    loading: skillCatalogLoading,
    selected: selectedSkills,
    trigger: skillTrigger,
    matches: composerMenuItems,
    activeIndex: skillActiveIndex,
    limitReached: skillLimitReached,
    editorRef: composerInputRef,
    capture: captureSkills,
    clear: clearSkills,
    replace: replaceSkills,
    mergeRestored: mergeRestoredSkills,
    remove: removeSelectedSkill,
    select: selectComposerMenuItem,
    resetCatalog: resetSkillCatalog,
    updateMenu: updateSkillMenu,
    closeMenu: closeSkillMenu,
    setActiveIndex: setSkillActiveIndex,
    handlePickerKeyDown,
  } = useSkillComposer({
    input,
    runtimeId,
    runtimeIdRef,
    modelId,
    projectDir,
    workspaceMode: workspace.mode,
    sshAvailability: sshConnection.loading ? 'loading' : sshConnection.connection?.status === 'connected' ? 'connected' : 'offline',
    catalogVisible: historyNeedsSkillCatalog || (rightPanelState.open && rightPanelState.tabs.some(tab =>
      tab.id === rightPanelState.activeTabId && tab.page.kind === 'subagent-transcript')),
    compactAvailable: conversationStarted,
    compactDisabled: status !== 'idle'
      && status !== 'error',
    forkAvailable: latestForkTurnId !== null
      && (status === 'idle' || status === 'error'),
    forkDisabled: sessionTransitionPending,
    btwAvailable: hasCompletedMainResponse && (status === 'idle' || status === 'error'),
    bbtwAvailable: hasCompletedMainResponse
      && view.btwContinuation !== null
      && (status === 'idle' || status === 'error'),
    skillsEnabled: btwMode === null,
    onCommand: (command) => slashCommandRef.current(command),
  })
  const checkpointRestoreAnchors = useMemo(
    () => checkpointRestoreAnchorIds(history.view),
    [history.view.blocks, history.view.turnStartBlocks],
  )
  const thinkingGapDelay = thinkingGapRevealDelay({
    blocks,
    status,
    stopping,
    workStartedAt,
    pendingMessage: pendingMessage !== null && worktreePreparation === null,
  })
  const [thinkingGapIdleTarget, setThinkingGapIdleTarget] = useState<{
    runtimeId: string
    blocks: readonly Block[]
  } | null>(null)
  useEffect(() => {
    if (thinkingGapDelay === null || thinkingGapDelay === 0) {
      setThinkingGapIdleTarget(null)
      return
    }
    const observedBlocks = blocks
    const timer = window.setTimeout(
      () => setThinkingGapIdleTarget({ runtimeId, blocks: observedBlocks }),
      thinkingGapDelay,
    )
    return () => window.clearTimeout(timer)
  }, [blocks, runtimeId, thinkingGapDelay])
  const thinkingGapVisible = thinkingGapDelay === 0
    || (
      thinkingGapDelay !== null
      && thinkingGapIdleTarget?.runtimeId === runtimeId
      && thinkingGapIdleTarget.blocks === blocks
    )
  const workspaceSendUnavailableReason = hostConnection.unavailableReason
  const gitPage = committedRightPanelState.tabs.find(tab => tab.page.kind === 'git')?.page
  const viewConnection = viewWorkspace.mode === 'ssh' ? connectionFor(sshConnections, viewWorkspace.target) : null
  const gitRevision = `${gitStatusRevision}:${viewConnection?.status ?? ''}:${hostConnection.host?.status ?? ''}`
  const gitData = useGitSnapshot(viewId, { mode: 'branch', baseRef: gitPage?.kind === 'git' ? gitPage.baseRef : null },
    gitRevision, conversationStarted && !loadingConversation && !!runtimeId && !workspace.mode.startsWith('pending-') && workspace.mode !== 'none',
    workspace.mode === 'ssh' ? gitConnectionUnavailableReason(viewConnection?.status, sshConnection.loading) : hostConnection.unavailableReason)
  const [workspaceCleanup] = useState(() => new RetainedWorkspaceCleanup(async workspace => {
    const result = await window.whycode.deleteRetainedWorkspace(workspace)
    if (!result.ok) throw new Error(result.error)
  }, showBackgroundError))
  const {
    drafts: imageDrafts,
    addFiles: addImageFiles,
    remove: removeImageDraft,
    detach: detachImageDrafts,
    restore: restoreImageDrafts,
    replaceAll: replaceImageDrafts,
    addReference: addBrowserReference,
  } = useImageDrafts(showError)
  const {
    drafts: pdfDrafts,
    addFiles: addPdfFiles,
    remove: removePdfDraft,
    detach: detachPdfDrafts,
    restore: restorePdfDrafts,
    replace: replacePdfDrafts,
  } = useDocumentDrafts('pdf', showError)
  const {
    drafts: fileDrafts, addFiles, remove: removeFileDraft, detach: detachFileDrafts,
    restore: restoreFileDrafts, replace: replaceFileDrafts,
  } = useDocumentDrafts('file', showError)

  const messageEmpty = inputEmpty && imageDrafts.length === 0 && pdfDrafts.length === 0 && fileDrafts.length === 0 && selectedSkills.length === 0 && codeItems.length === 0
  const hasComposerDraft = !messageEmpty || btwMode !== null
  const editRestoredInput = useCallback((item: QueuedUserMessage) => {
    const { text, references } = splitCodeReferenceMessage(item.text)
    setInput(text)
    codeReferences.replace(references.map(draftCodeReference))
    replaceImageDrafts(restoredImageDrafts([item]))
    replacePdfDrafts(restoredDocumentDrafts(item, 'pdf'))
    replaceFileDrafts(restoredDocumentDrafts(item, 'file'))
    replaceSkills(item.skills ?? [])
    closeSkillMenu()
    setBtwMode(null)
    setRestoredInputIds([item.id])
  }, [setInput, codeReferences, replaceImageDrafts, replacePdfDrafts, replaceFileDrafts, replaceSkills, closeSkillMenu, setBtwMode])

  useEffect(() => () => {
    conversationEventBufferRef.current?.clear()
    sessionViews.drafts.dispose()
  }, [sessionViews])

  const draftStorageError = useCallback((error: unknown) => {
    showBackgroundError(`输入草稿保存或恢复失败：${error instanceof Error ? error.message : String(error)}`)
  }, [showBackgroundError])
  const draftCleanupError = useCallback((error: unknown) => {
    showBackgroundError(`本地草稿清理失败：${error instanceof Error ? error.message : String(error)}`)
  }, [showBackgroundError])

  const leaveComposer = useCallback((discard: boolean) => {
    const currentRuntimeId = runtimeIdRef.current
    if (!currentRuntimeId) return
    const currentSessionId = sessionIdRef.current
    const images = detachImageDrafts()
    const pdfs = detachPdfDrafts()
    const files = detachFileDrafts()
    if (discard) {
      releaseImageDrafts(images)
      return
    }
    const text = input.getSnapshot()
    const skills = captureSkills()
    const currentBtwMode = btwModeRef.current
    const draft = {
      question: questionInput.getSnapshot(), text, images, pdfs, files, skills, codeReferences: codeReferences.getSnapshot(),
      btwMode: currentBtwMode, restoredInputIds: restoredInputIdsRef.current,
    }
    const pending = composerSubmissions.getSnapshot().get(currentRuntimeId)
    // 切换前保存当前所有者的最新输入，不能等新会话接管后再执行自动保存。
    void sessionViews.drafts.save(composerDraftKey(currentRuntimeId, currentSessionId),
      pending ? prependComposerDraft(pending.draft, draft) : draft).catch(draftStorageError)
    if (pending) pending.remainder = draft
    else sessionViews.drafts.cache(composerDraftKey(currentRuntimeId, currentSessionId), draft)
  }, [sessionViews, input, captureSkills, codeReferences, questionInput, composerSubmissions, detachImageDrafts, detachPdfDrafts, detachFileDrafts, draftStorageError])

  const persistComposer = useCallback(async () => {
    if (!runtimeId || runtimeId !== runtimeIdRef.current) return
    const draft = {
      question: questionInput.getSnapshot(), text: input.getSnapshot(), images: imageDrafts, pdfs: pdfDrafts, files: fileDrafts, skills: selectedSkills,
      codeReferences: codeReferences.getSnapshot(), btwMode, restoredInputIds,
    }
    const pending = composerSubmissions.getSnapshot().get(runtimeId)
    await sessionViews.drafts.save(composerDraftKey(runtimeId, sessionIdRef.current),
      pending ? prependComposerDraft(pending.draft, draft) : draft)
  }, [sessionViews, runtimeId, input, imageDrafts, pdfDrafts, fileDrafts, selectedSkills, btwMode, restoredInputIds,
    submissionPending, composerSubmissions, questionInput, codeReferences])
  const persistComposerRef = useRef(persistComposer)
  persistComposerRef.current = persistComposer

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = () => {
      if (timer !== undefined) return
      timer = setTimeout(() => {
        timer = undefined
        void persistComposer().catch(draftStorageError)
      }, 250)
    }
    schedule()
    const unsubscribe = input.subscribe(schedule)
    const unsubscribeQuestions = questionInput.subscribe(schedule)
    const unsubscribeCode = codeReferences.subscribe(schedule)
    return () => { unsubscribe(); unsubscribeQuestions(); unsubscribeCode(); clearTimeout(timer) }
  }, [input, persistComposer, questionInput, codeReferences, draftStorageError])
  useEffect(() => window.whycode.onBeforeClose(async () => {
    try {
      await persistComposerRef.current()
      await sessionViews.drafts.flush()
    } catch (error) {
      draftStorageError(error)
      throw error
    }
  }), [sessionViews, draftStorageError])

  const bindComposerSession = useCallback((ownerRuntimeId: string, sessionId: string | null) => {
    if (!sessionId) return
    const pending = composerSubmissions.getSnapshot().get(ownerRuntimeId)
    const promoted = pending
      ? composerSubmissions.bindSession(ownerRuntimeId, sessionId)
      : ownerRuntimeId === runtimeIdRef.current && sessionIdRef.current === null
    if (promoted) return sessionViews.register(ownerRuntimeId, sessionId)
  }, [sessionViews, composerSubmissions])

  const prepareConversation = useCallback(async (snapshot: RuntimeSnapshot) => {
    await bindComposerSession(snapshot.runtimeId, snapshot.sessionId)
    const key = composerDraftKey(snapshot.runtimeId, snapshot.sessionId)
    if (runtimeIdRef.current && key === composerDraftKey(runtimeIdRef.current, sessionIdRef.current)) return
    // 待确认输入只在磁盘中用于崩溃恢复；切回时输入框仍展示提交之后新写的草稿。
    const presentation = sessionViews.presentations.get(rightPanelSessionKey(snapshot.runtimeId, snapshot.sessionId))
    const [changes] = await Promise.all([
      prepareBottomFileChanges(snapshot.runtimeId, snapshot.history.view.blocks, presentation),
      composerSubmissions.getSnapshot().has(snapshot.runtimeId) ? undefined : sessionViews.loadDraft(snapshot.runtimeId, snapshot.sessionId),
    ])
    return changes
  }, [sessionViews, bindComposerSession, composerSubmissions])

  const setComposerSessionId = useCallback((sessionId: string | null) => {
    void bindComposerSession(runtimeIdRef.current, sessionId)?.catch(draftStorageError)
    sessionIdRef.current = sessionId
  }, [bindComposerSession, draftStorageError])

  const stashActivePresentation = useCallback(() => {
    const currentRuntimeId = runtimeIdRef.current
    const scrollElement = scrollRef.current
    if (!currentRuntimeId || !scrollElement || pendingScrollRestoreRef.current) return
    const key = rightPanelSessionKey(currentRuntimeId, sessionIdRef.current)
    sessionViews.presentations.saveScroll(
      key,
      followedBottom.current !== null
        ? { atBottom: true, scrollTop: 0 }
        : captureConversationScrollPosition(scrollElement, false),
    )
  }, [sessionViews])

  const setResumingSessionId = useCallback((sessionId: string | null) => {
    if (sessionId) history.cancel()
    if (previewSession.current && previewSession.current !== sessionId) {
      previewSession.current = null
      history.dismissPreview()
      pendingScrollRestoreRef.current = sessionViews.presentations.get(rightPanelSessionKey(runtimeIdRef.current, sessionIdRef.current))?.scroll ?? { atBottom: true, scrollTop: 0 }
    }
    resumingSessionIdRef.current = sessionId
    setResumingSessionIdState(sessionId)
  }, [sessionViews, history.cancel, history.dismissPreview])

  useEffect(() => window.whycode.onConversationPreview(preview => {
    if (resumingSessionIdRef.current !== preview.sessionId) return
    previewSession.current = preview.sessionId
    const scroll = sessionViews.presentations.get(preview.sessionId)?.scroll ?? { atBottom: true, scrollTop: 0 }
    pendingScrollRestoreRef.current = scroll
    followedBottom.current = scroll.atBottom ? scroll.scrollTop : null
    scrollDirection.current = null
    history.reset(preview.runtimeId, preview.history, 'preview')
  }), [sessionViews, history.reset])

  const setDeletingSession = useCallback((sessionId: string, deleting: boolean) => {
    const next = updateDeletingSessions(deletingSessionIdsRef.current, sessionId, deleting)
    deletingSessionIdsRef.current = next
    setDeletingSessionIds(next)
  }, [])

  const beginSessionTransition = useCallback((kind: 'workspace' | 'fork' = 'workspace') => {
    if (sessionTransitionPendingRef.current) return false
    history.cancel()
    let finish!: () => void
    const promise = new Promise<void>(resolve => { finish = resolve })
    sessionTransitionPendingRef.current = { promise, finish }
    setSessionTransition(kind)
    return true
  }, [history.cancel])

  const endSessionTransition = useCallback(() => {
    sessionTransitionPendingRef.current?.finish()
    sessionTransitionPendingRef.current = null
    setSessionTransition(null)
  }, [])

  const sendRuntimeCommand = useCallback((command: CoreCommand) => {
    const targetRuntimeId = runtimeIdRef.current
    if (!targetRuntimeId) return Promise.resolve({ ok: false, error: '当前没有可操作的会话' })
    return window.whycode.sendCommand(targetRuntimeId, command)
  }, [])

  const stopBackgroundTask = useCallback(async (task: BackgroundTaskSummary) => {
    if (sessionIdRef.current !== task.sessionId) throw new Error('会话已切换，请重新打开后台任务')
    const result = await sendRuntimeCommand({ type: 'stop-background-task', taskId: task.id })
    if (!result?.ok) throw new Error(result?.error || '停止后台任务失败，请重试')
  }, [sendRuntimeCommand])

  const actOnQueuedMessage = useCallback(async (
    id: string,
    action: QueuedMessageAction,
  ) => {
    const owner = runtimeIdRef.current
    if (action === 'edit' && (queueEditPending || composerSubmissions.getSnapshot().has(owner))) return
    setQueuedActionPending((current) => ({ ...current, [id]: action }))
    try {
      const oldIds = restoredInputIdsRef.current
      const result = await sendRuntimeCommand(action === 'edit'
        ? { type: 'queued-message-action', id, action, ...(oldIds.length ? { replacesRestoredInputIds: oldIds } : {}) }
        : { type: 'queued-message-action', id, action })
      if (owner !== runtimeIdRef.current || (result?.ok && action !== 'discard')) return
      setQueuedActionPending((current) => withoutQueuedAction(current, id))
      if (result?.error) showError(result.error)
    } catch {
      if (owner !== runtimeIdRef.current) return
      setQueuedActionPending((current) => withoutQueuedAction(current, id))
      showError('排队消息操作失败，请重试')
    }
  }, [composerSubmissions, queueEditPending, sendRuntimeCommand, showError])

  // 恢复此前已取回编辑的输入；实时取回仍由宿主确认后替换草稿。
  useEffect(() => {
    if (
      restoredQueue.length === 0
      || restoredInputIds.length > 0
      || restoredSubmissionPending
      || queueEditPending
      || hasComposerDraft
    ) return
    const next = restoredQueue[0]!
    setRestoredQueue((previous) => previous.filter((item) => item.id !== next.id))
    editRestoredInput(next)
  }, [
    editRestoredInput,
    hasComposerDraft,
    queueEditPending,
    restoredInputIds.length,
    restoredQueue,
    restoredSubmissionPending,
  ])

  const refreshSessions = useCallback(async () => {
    sessionListRefreshRequestedRef.current = true
    if (sessionListRefreshInFlightRef.current) {
      return sessionListRefreshInFlightRef.current
    }
    const refresh = async () => {
      do {
        sessionListRefreshRequestedRef.current = false
        try {
          const next = await window.whycode.listSessionSidebar()
          // 只在完整列表落定后清理一次，跳过正在被导航或首次发送替换的快照。
          if (!sessionListRefreshRequestedRef.current && !sessionTransitionPendingRef.current && !composerSubmissions.getSnapshot().size) {
            void sessionViews.pruneOnStartup(next)?.catch(draftCleanupError)
          }
          pruneSidebarProjectCollapse('project', next.projects)
          const orderedProjects = next.projects.toReversed().sort((a, b) => Number(Boolean(a.remote)) - Number(Boolean(b.remote)))
          setSessions((current) => sameSidebarItems(current, next.sessions) ? current : next.sessions)
          setProjects((current) => sameSidebarItems(current, orderedProjects) ? current : orderedProjects)
          setSessionListError(null)
        } catch (error) {
          setSessionListError(
            `会话历史读取失败：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      } while (sessionListRefreshRequestedRef.current)
    }
    const inFlight = refresh().finally(() => {
      if (sessionListRefreshInFlightRef.current === inFlight) {
        sessionListRefreshInFlightRef.current = null
      }
    })
    sessionListRefreshInFlightRef.current = inFlight
    return inFlight
  }, [sessionViews, composerSubmissions, draftCleanupError])

  const refreshModelCatalog = useCallback(async () => {
    const targetRuntimeId = runtimeIdRef.current
    try {
      const nextModels = await window.whycode.listModels(targetRuntimeId || undefined)
      if (runtimeIdRef.current !== targetRuntimeId) return
      setModels(nextModels)
    } catch (error) {
      if (runtimeIdRef.current === targetRuntimeId) {
        showError(error instanceof Error ? error.message : String(error))
      }
    }
  }, [showError])

  const applyBackgroundTaskState = useCallback((state: BackgroundTaskState) => {
    if (
      state.sessionId !== sessionIdRef.current
      || state.revision <= backgroundTaskRevisionRef.current
    ) return
    backgroundTaskRevisionRef.current = state.revision
    setBackgroundTasks(state.tasks)
    setGitStatusRevision((revision) => revision + 1)
  }, [])

  const applySubagentState = useCallback((state: SubagentState) => {
    if (
      state.parentSessionId !== sessionIdRef.current
      || state.revision <= subagentRevisionRef.current
    ) return
    subagentRevisionRef.current = state.revision
    setSubagents(state.subagents)
    setGitStatusRevision((revision) => revision + 1)
  }, [])

  const updateRightPanelState = useCallback((
    update: RightPanelSessionState
      | ((current: RightPanelSessionState) => RightPanelSessionState),
  ) => {
    const current = rightPanelStateRef.current
    const next = typeof update === 'function' ? update(current) : update
    if (next === current) return
    rightPanelStateRef.current = next
    setRightPanelState(next)
    const currentRuntimeId = runtimeIdRef.current
    if (currentRuntimeId) {
      sessionViews.panels.set(
        rightPanelSessionKey(currentRuntimeId, sessionIdRef.current),
        next,
      )
    }
  }, [sessionViews])

  const selectServerView = useCallback((next: Extract<RuntimeWorkspace, { mode: 'ssh' }>, selected?: ServerSelection) => {
    const key = rightPanelSessionKey(runtimeIdRef.current, sessionIdRef.current)
    try {
      const state = sessionViews.panels.selectServer(key, rightPanelStateRef.current, next, selected)
      rightPanelStateRef.current = state
      setRightPanelState(state)
      return true
    } catch (error) {
      showConversationFeedback('info', error instanceof Error ? error.message : String(error), true)
      return false
    }
  }, [sessionViews, showConversationFeedback])

  const changeRightPanelPage = useCallback((page: RightPanelPage) => {
    updateRightPanelState(current => updateRightPanelPage(current, page))
  }, [updateRightPanelState])
  useGitComparisonRecovery(!loadingConversation && gitPage?.kind === 'git' ? gitPage : undefined, gitData, changeRightPanelPage)

  const changePanelOpen = useCallback((side: PanelSide, open: boolean) => {
    if (side === 'left') setSidebarCollapsed(!open)
    else {
      if (!open) setRightPanelFullscreen(false)
      updateRightPanelState(current => ({ ...current, open }))
    }
  }, [updateRightPanelState])
  const panelLayout = usePanelLayout(rightPanelState.open, changePanelOpen)

  const applyRuntimeSnapshot = useCallback((
    snapshot: RuntimeSnapshot, initialChanges?: ResponseFileChangesResult,
    source: 'selected' | 'replacement' | 'submission' = 'selected',
  ) => {
    const previousRuntimeId = runtimeIdRef.current
    const previousSessionId = sessionIdRef.current
    const changingRuntime = previousRuntimeId !== snapshot.runtimeId
    const changingSession = previousSessionId !== snapshot.sessionId
    if (changingRuntime) {
      setInitialFileChanges(initialChanges)
      if (initialChanges?.state.status === 'ready') {
        sessionViews.presentations.saveFileChanges(rightPanelSessionKey(snapshot.runtimeId, snapshot.sessionId),
          initialChanges.checkpoints, initialChanges.state.changes)
      }
      // 已移交的输入和已删除的会话不能在切走时重新写入旧键。
      leaveComposer(source === 'replacement')
      if (source !== 'replacement' && !resumingSessionIdRef.current) stashActivePresentation()
      hydratingRuntimeIdRef.current = snapshot.runtimeId
      const key = rightPanelSessionKey(snapshot.runtimeId, snapshot.sessionId)
      const stored = sessionViews.panels.activate(key)
      const next = snapshot.workspace.mode === 'ssh' ? sessionViews.panels.selectServer(key, stored, snapshot.workspace) : stored
      rightPanelStateRef.current = next
      setRightPanelState(next)
    }
    runtimeIdRef.current = snapshot.runtimeId
    if (!changingRuntime) setComposerSessionId(snapshot.sessionId)
    else sessionIdRef.current = snapshot.sessionId
    if (changingSession) {
      backgroundTaskRevisionRef.current = -1
      setBackgroundTasks([])
      subagentRevisionRef.current = -1
      setSubagents([])
    }
    if (snapshot.backgroundTasks) {
      applyBackgroundTaskState(snapshot.backgroundTasks)
      const buffered = backgroundTaskStatesRef.current.get(snapshot.backgroundTasks.sessionId)
      if (buffered) {
        applyBackgroundTaskState(buffered)
        backgroundTaskStatesRef.current.delete(buffered.sessionId)
      }
    }
    if (snapshot.subagents) {
      applySubagentState(snapshot.subagents)
      const buffered = subagentStatesRef.current.get(snapshot.subagents.parentSessionId)
      if (buffered) {
        applySubagentState(buffered)
        subagentStatesRef.current.delete(buffered.parentSessionId)
      }
    }
    activeEventSequenceRef.current = snapshot.eventSequence
    setRuntimeId(snapshot.runtimeId)
    const validRestoredIds = new Set(snapshot.restoredInputs.map((item) => item.id))
    let restoredIds = restoredInputIdsRef.current.filter((id) => validRestoredIds.has(id))
    if (changingRuntime) {
      resetSkillCatalog()
      const pending = composerSubmissions.getSnapshot().get(snapshot.runtimeId)
      const draft = pending
        ? pending.remainder
        : sessionViews.drafts.take(composerDraftKey(snapshot.runtimeId, snapshot.sessionId))
      if (pending) pending.remainder = undefined
      questionInput.replace(reconcileQuestionDraft(draft?.question, snapshot.history.view.pendingQuestions))
      setInput(draft?.text ?? '')
      codeReferences.replace(draft?.codeReferences ?? [])
      restoredIds = (draft?.restoredInputIds ?? []).filter((id) => validRestoredIds.has(id))
      setBtwMode(draft?.btwMode ?? null)
      replaceSkills(draft?.skills ?? [])
      if (draft) {
        restoreImageDrafts(draft.images)
        restorePdfDrafts(draft.pdfs)
        restoreFileDrafts(draft.files ?? [])
      }
    }
    const presentation = sessionViews.presentations.get(
      rightPanelSessionKey(snapshot.runtimeId, snapshot.sessionId),
    )
    setQueuedMessagesCollapsed(presentation?.queuedMessagesCollapsed ?? false)
    const replayedView = restoreConversationSnapshot(snapshot.history.view)
    composerSubmissions.receiveSnapshot(snapshot.runtimeId, replayedView.blocks, snapshot.queuedInputs)
    const promotingPreview = !!previewSession.current && previewSession.current === snapshot.sessionId
    const previewScroll = promotingPreview && scrollRef.current
      ? captureConversationScrollPosition(scrollRef.current, followedBottom.current !== null) : null
    const backgroundSnapshot = !!previewSession.current && !promotingPreview && !!resumeRequestRef.current
    if (!backgroundSnapshot) previewSession.current = null
    history.reset(snapshot.runtimeId, snapshot.history,
      backgroundSnapshot ? 'background' : source === 'submission' ? 'submission' : 'selected')
    conversationEventBufferRef.current?.clear()
    setView(replayedView)
    if (changingRuntime && !backgroundSnapshot) {
      const scroll = previewScroll ?? presentation?.scroll ?? { atBottom: true, scrollTop: 0 }
      pendingScrollRestoreRef.current = scroll
      followedBottom.current = scroll.atBottom ? scroll.scrollTop : null
      setShowJumpBottom(!scroll.atBottom)
      clearSessionFeedback()
    }
    setWorkspace(snapshot.workspace)
    setPermMode(snapshot.permissionMode)
    setContextUsage(snapshot.contextUsage)
    setActiveSkills(snapshot.activeSkills)
    setCurrentFileChanges(snapshot.turnFileChanges)
    if (changingRuntime) setShowMcpStatus(false)
    setWorkStartedAt(snapshot.workStartedAt)
    setStatus(snapshot.status)
    if (snapshot.deletingSessionId) setDeletingSession(snapshot.deletingSessionId, true)
    // 首次订阅的快照可能在用户点击之后到达。只有当前导航请求能结束这次切换。
    if (!resumeRequestRef.current || snapshot.sessionId === resumingSessionIdRef.current) {
      setResumingSessionId(snapshot.resumingSessionId)
    }
    setCheckpointRestoreToolUseId(snapshot.checkpointRestoreToolUseId)
    setStopping(false)
    setQueued(snapshot.queuedInputs)
    setQueuedActionPending({})
    setRestoredInputIds(restoredIds)
    setRestoredQueue(snapshot.restoredInputs.filter((item) => !restoredIds.includes(item.id)))
    setApproval(snapshot.approval)
    setModelSelection({ modelId: snapshot.modelId ?? '', settings: snapshot.modelSettings })
    setForkOrigin(snapshot.forkOrigin)
  }, [
    sessionViews,
    setComposerSessionId,
    clearSessionFeedback,
    setInput,
    composerSubmissions,
    applyBackgroundTaskState,
    applySubagentState,
    restoreImageDrafts,
    restorePdfDrafts,
    restoreFileDrafts,
    replaceSkills,
    resetSkillCatalog,
    setBtwMode,
    setDeletingSession,
    setResumingSessionId,
    leaveComposer, questionInput, codeReferences,
    stashActivePresentation,
    history.reset,
  ])

  const synchronizeUnownedResume = useCallback(async () => {
    const targetSessionId = resumingSessionIdRef.current
    if (!targetSessionId || resumeRequestRef.current) return
    try {
      const snapshot = await window.whycode.runtimeSnapshot()
      if (resumeRequestRef.current || resumingSessionIdRef.current !== targetSessionId) return
      if (resumeTargetCommitted(snapshot, targetSessionId)) {
        const changes = await prepareConversation(snapshot)
        if (resumeRequestRef.current || resumingSessionIdRef.current !== targetSessionId) return
        applyRuntimeSnapshot(snapshot, changes)
        void window.whycode.consensusStatus().then(setConsensus)
        void refreshSessions()
        void refreshModelCatalog()
        return
      }
      if (snapshot.resumingSessionId) return
      setResumingSessionId(null)
      setStatus(snapshot.status)
      showError('会话恢复失败，当前会话未更改')
    } catch (error) {
      if (resumeRequestRef.current || resumingSessionIdRef.current !== targetSessionId) return
      setResumingSessionId(null)
      const message = `恢复完成后的运行态同步失败：${error instanceof Error ? error.message : String(error)}`
      showError(message)
    }
  }, [
    showError,
    applyRuntimeSnapshot,
    prepareConversation,
    refreshModelCatalog,
    refreshSessions,
    setResumingSessionId,
  ])

  const rewriteRequest = useRef<symbol | null>(null)
  const refreshRewrittenHistory = useCallback(async (keepPosition: boolean) => {
    const id = runtimeIdRef.current
    const token = Symbol()
    rewriteRequest.current = token
    const current = () => rewriteRequest.current === token && id === runtimeIdRef.current && !resumingSessionIdRef.current
    try {
      // 回滚可能穿过已释放的页；从权威投影同时刷新定位轨和实时尾部。
      while (current()) {
        const el = scrollRef.current
        const scroll = el && keepPosition ? captureConversationScrollPosition(el, followedBottom.current !== null) : null
        const anchor = scroll?.anchor?.blockId ?? scroll?.anchor?.sectionId
        const snapshot = await window.whycode.runtimeSnapshot(id, anchor)
        if (!current()) return
        if (snapshot.eventSequence < activeEventSequenceRef.current) continue
        pendingScrollRestoreRef.current = scroll ?? { atBottom: true, scrollTop: 0 }
        historyTarget.current = null
        scrollDirection.current = null
        applyRuntimeSnapshot(snapshot)
        return
      }
    } catch (error) {
      if (current()) showError(error instanceof Error ? error.message : String(error))
    }
  }, [applyRuntimeSnapshot, showError])

  const consumeEvent = useCallback((event: CoreEvent, occurredAt?: string) => {
    composerSubmissions.receiveEvent(runtimeIdRef.current, event)
    if (event.type === 'file-transfer-progress') return
    const feedback = conversationEventFeedback(event)
    if (feedback) showConversationFeedback(feedback.tone, feedback.message)
    if (event.type === 'user-message-edited' || event.type === 'btw-message-edited') history.cancel()
    if (event.type === 'checkpoint-restored' && event.ok) {
      history.cancel()
      void refreshRewrittenHistory(event.scope === 'files')
    }
    applyConversationEvent(event, occurredAt)
    switch (event.type) {
      case 'work-started':
        setWorkStartedAt(event.startedAt)
        break
      case 'user-question':
      case 'user-question-resolved':
        void refreshSessions()
        break
      case 'turn-start':
        setCurrentFileChanges([])
        break
      case 'work-finished':
        setWorkStartedAt(null)
        setGitStatusRevision((revision) => revision + 1)
        break
      case 'work-discarded':
        setWorkStartedAt(null)
        break
      case 'tool-end':
        setGitStatusRevision((revision) => revision + 1)
        break
      case 'agent-status':
        setStatus(event.status)
        if (event.status !== 'waiting-approval') setApproval(null)
        if (event.status === 'idle' || event.status === 'error') setStopping(false)
        if (event.status === 'idle') setNegoStatus(null)
        break
      case 'turn-file-changes':
        setCurrentFileChanges(event.changes)
        break
      case 'turn-end':
        setQueued(items => releasePendingInputs(items, event.turnId))
        setCurrentFileChanges([])
        break
      case 'active-skills-changed':
        setActiveSkills(event.skills)
        break
      case 'context-usage':
        setContextUsage(event.usage)
        break
      case 'checkpoint-restored':
        setCheckpointRestoreToolUseId((current) =>
          current === event.toolUseId ? null : current,
        )
        break
      case 'message-queued':
        // 运行中插话不会重复发 work-started，但已是新的用户活动。
        void refreshSessions()
        if (event.deliveryTurnId) setQueuedActionPending(current => withoutQueuedAction(current, event.id))
        setQueued((prev) => {
          const { type: _type, ...item } = event
          const index = prev.findIndex((queuedMessage) => queuedMessage.id === event.id)
          if (index < 0) return [...prev, item]
          const next = [...prev]
          next[index] = item
          return next
        })
        break
      case 'queued-message-edit-ready': {
        const { item } = event
        if (item.questionIds) void refreshSessions()
        setQueued(previous => previous.filter(message => message.id !== item.id))
        setQueuedActionPending(current => withoutQueuedAction(current, item.id))
        setRestoredQueue(previous => previous.filter(message => message.id !== item.id))
        editRestoredInput(item)
        const owner = runtimeIdRef.current
        requestAnimationFrame(() => { if (runtimeIdRef.current === owner) composerInputRef.current?.focus() })
        break
      }
      case 'message-injected':
      case 'message-dequeued':
        if (event.type === 'message-dequeued') void refreshSessions()
        setQueued((prev) => prev.filter((q) => q.id !== event.id))
        setQueuedActionPending((current) => withoutQueuedAction(current, event.id))
        break
      case 'approval-request':
        setApproval({
          requestId: event.requestId,
          toolName: event.toolName,
          input: event.input,
          reason: event.reason,
          diff: event.diff,
          suggestion: event.suggestion,
        })
        break
      case 'vote-cast':
        setNegoStatus((prev) =>
          prev ? `${event.from} 已投票（${voteLabel(event.vote)}）· 等待其余评审…` : prev,
        )
        break
      case 'negotiation-started':
        setNegoStatus('B、C 正在独立评审 M1…')
        break
      case 'round-started':
        setNegoStatus(event.round === 2 ? '第二轮：Main 修订候选，B/C 再评…' : '第三轮：最终兜底决策…')
        break
      case 'execution-started':
        setNegoStatus(null)
        break
      default:
        break
    }
  }, [
    applyConversationEvent,
    composerSubmissions,
    composerInputRef,
    editRestoredInput,
    refreshSessions,
    showConversationFeedback,
    history.cancel, refreshRewrittenHistory,
  ])

  useEffect(() => {
    if (!runtimeId) return
    const buffered = (backgroundEventsRef.current.get(runtimeId) ?? [])
      .sort((left, right) => left.sequence - right.sequence)
    backgroundEventsRef.current.delete(runtimeId)
    for (const entry of buffered) {
      if (entry.sequence <= activeEventSequenceRef.current) continue
      activeEventSequenceRef.current = entry.sequence
      setComposerSessionId(entry.sessionId)
      consumeEvent(entry.event, entry.occurredAt)
    }
    if (hydratingRuntimeIdRef.current === runtimeId) {
      hydratingRuntimeIdRef.current = null
    }
  }, [consumeEvent, runtimeId, setComposerSessionId])

  useEffect(() => {
    return window.whycode.onBackgroundTasks((state) => {
      if (
        state.sessionId === sessionIdRef.current
        && hydratingRuntimeIdRef.current === null
      ) {
        applyBackgroundTaskState(state)
        return
      }
      const states = backgroundTaskStatesRef.current
      const previous = states.get(state.sessionId)
      if (previous && previous.revision >= state.revision) return
      states.delete(state.sessionId)
      states.set(state.sessionId, state)
      if (states.size > 8) {
        const oldestSessionId = states.keys().next().value
        if (oldestSessionId) states.delete(oldestSessionId)
      }
    })
  }, [applyBackgroundTaskState])

  useEffect(() => window.whycode.onSessionDeletion((state) => {
    if (state.status === 'failed') {
      showConversationFeedback('error', `会话删除未完成：${state.error}`, true)
    } else if (state.warning) {
      showConversationFeedback('info', `会话已删除。${state.warning}`, true)
    } else {
      showConversationFeedback('success', '会话已删除', true)
    }
    // 刷新前的列表可能还含有已删除的会话，等新列表就绪后再开放操作。
    void refreshSessions().finally(() => setDeletingSession(state.sessionId, false))
  }), [refreshSessions, setDeletingSession, showConversationFeedback])

  useEffect(() => {
    if (!rightPanelState.open) setRightPanelFullscreen(false)
    if (!panelFullscreen) return
    const exit = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented) setRightPanelFullscreen(false)
    }
    window.addEventListener('keydown', exit)
    return () => window.removeEventListener('keydown', exit)
  }, [panelFullscreen, rightPanelState.open])

  const showRightPanelPage = useCallback(async (page: RightPanelPage, owner?: SshServerView) => {
    if (page.kind === 'browser') {
      if (page.ssh && page.url.startsWith('file:') && workspace.mode === 'ssh' && !selectServerView(workspace, serverViewKey(page.ssh))) return
      const runtimeId = runtimeIdRef.current
      try { page = await routeBrowserPage(runtimeId, page) }
      catch (error) { showConversationFeedback('error', String(error)); return }
      if (runtimeId !== runtimeIdRef.current) return
    }
    const key = rightPanelSessionKey(runtimeIdRef.current, sessionIdRef.current)
    const ssh = owner ?? (page.kind === 'file' ? page.ssh : undefined)
    const serverKey = ssh ? serverViewKey(ssh) : rightPanelStateRef.current.serverKey
    const freshTree = page.kind === 'workspace' && !sessionViews.panels.hasWorkspaceTab(key, serverKey)
    if (workspace.mode === 'ssh' && viewWorkspace.mode === 'ssh' && (page.kind === 'file' || page.kind === 'workspace')) {
      if (!selectServerView(workspace, { ssh: ssh ?? sshServerView(viewWorkspace), page })) return
    } else {
      const next = openRightPanelPageState(rightPanelStateRef.current, page)
      if (next === rightPanelStateRef.current) { showConversationFeedback('info', '标签页已满，请先关闭部分标签'); return }
      updateRightPanelState(next)
    }
    if (freshTree) sessionViews.presentations.saveWorkspacePosition(key, undefined, serverKey)
    // 同一路径复用标签时页面身份不会变化；点击文件名仍应成为一次显式重检。
    if (page.kind === 'file') setFilePreviewInteractionRevision(current => current + 1)
  }, [sessionViews, updateRightPanelState, showConversationFeedback, workspace, viewWorkspace, selectServerView])

  const openCompactionSummary = useCallback((index: number) => {
    void showRightPanelPage({ kind: 'compaction', index })
  }, [showRightPanelPage])

  const selectRightPanelTab = useCallback((tabId: string) => {
    updateRightPanelState((current) => selectRightPanelTabState(current, tabId))
  }, [updateRightPanelState])

  const closeRightPanelPage = useCallback((tabId: string) => {
    const tab = rightPanelStateRef.current.tabs.find((candidate) => candidate.id === tabId)
    if (!tab) { sessionViews.panels.removeBrowserTab(tabId); return }
    if (tab.page.kind === 'terminal') {
      void window.whycode.closeTerminal(tab.page.terminal.id)
        .catch((error: unknown) => showBackgroundError(String(error)))
      return
    }
    const close = () => updateRightPanelState((current) => closeRightPanelTab(current, tabId))
    if (tab.page.kind === 'browser') guardBrowserAction(runtimeIdRef.current, tab.page.id, 'close', close, error => showBackgroundError(String(error)))
    else close()
  }, [updateRightPanelState, showBackgroundError, sessionViews])

  useEffect(() => window.whycode.onTerminalClosed((terminalId) => {
    disposeTerminalView(terminalId)
    const store = sessionViews.panels
    store.removeTerminal(terminalId)
    const current = rightPanelStateRef.current
    const tab = current.tabs.find((item) => item.page.kind === 'terminal'
      && item.page.terminal.id === terminalId)
    if (!tab) return
    const next = closeRightPanelTab(current, tab.id)
    rightPanelStateRef.current = next
    setRightPanelState(next)
  }), [sessionViews])

  useEffect(() => watchBrowserData(state => {
    if (state.clearing !== 'all') return
    sessionViews.panels.removeBrowserTabs()
    const next = closeBrowserTabs(rightPanelStateRef.current)
    rightPanelStateRef.current = next
    setRightPanelState(next)
  }, error => showConversationFeedback('error', String(error), true)), [sessionViews, showConversationFeedback])

  const openRightPanelTerminal = useCallback(async () => {
    const targetRuntimeId = runtimeIdRef.current
    if (!targetRuntimeId || terminalOpening || !canAddRightPanelTab(rightPanelStateRef.current)) return
    setTerminalOpening(true)
    try {
      await loadTerminalViews()
      if (runtimeIdRef.current !== targetRuntimeId) return
      const terminal = await window.whycode.createTerminal(viewId)
      if (runtimeIdRef.current !== targetRuntimeId || !rightPanelStateRef.current.open
        || rightPanelStateRef.current.serverKey !== committedRightPanelState.serverKey
        || !canAddRightPanelTab(rightPanelStateRef.current)) {
        await window.whycode.closeTerminal(terminal.id)
        return
      }
      showRightPanelPage({ kind: 'terminal', terminal })
    } catch (error) {
      showBackgroundError(`无法打开终端：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setTerminalOpening(false)
    }
  }, [terminalOpening, showRightPanelPage, showBackgroundError, viewId, committedRightPanelState.serverKey])

  useEffect(() => {
    return window.whycode.onSubagents((state) => {
      // 子代理收尾可能晚于父会话终态，会话列表需重新读取宿主的运行状态。
      void refreshSessions()
      if (
        state.parentSessionId === sessionIdRef.current
        && hydratingRuntimeIdRef.current === null
      ) {
        applySubagentState(state)
        return
      }
      const states = subagentStatesRef.current
      const previous = states.get(state.parentSessionId)
      if (previous && previous.revision >= state.revision) return
      states.delete(state.parentSessionId)
      states.set(state.parentSessionId, state)
      if (states.size > 8) {
        const oldestSessionId = states.keys().next().value
        if (oldestSessionId) states.delete(oldestSessionId)
      }
    })
  }, [applySubagentState, refreshSessions])

  useEffect(() => {
    void window.whycode.consensusStatus().then(setConsensus)
    void refreshSessions()
    const refresh = () => { void refreshSessions() }
    const ssh = window.whycode.onSshChanged(refresh)
    const hosts = window.whycode.onRemoteHostsChanged(refresh)
    return () => { ssh(); hosts() }
  }, [refreshSessions])

  useEffect(() => {
    let disposed = false
    let hydrated = false
    let liveEventSequence = -1
    const buffered: {
      event: CoreEvent
      sequence: number
      runtimeId: string
      sessionId: string | null
      occurredAt: string
    }[] = []
    const acceptEvent = ({
      event,
      sequence,
      runtimeId: eventRuntimeId,
      sessionId: eventSessionId,
      occurredAt,
    }: RuntimeEventEnvelope) => {
      if (!hydrated) {
        buffered.push({
          event,
          sequence,
          runtimeId: eventRuntimeId,
          sessionId: eventSessionId,
          occurredAt,
        })
        return
      }
      if (
        eventRuntimeId === runtimeIdRef.current
        && hydratingRuntimeIdRef.current !== eventRuntimeId
      ) {
        if (sequence <= activeEventSequenceRef.current) return
        activeEventSequenceRef.current = sequence
        setComposerSessionId(eventSessionId)
        consumeEvent(event, occurredAt)
      } else if (
        event.type === 'user-question' || event.type === 'user-question-resolved'
        || (event.type === 'message-queued' && !!event.questionIds) || event.type === 'queued-message-edit-ready' || event.type === 'message-dequeued'
      ) {
        void refreshSessions()
      }
      if (isSessionActivityEvent(event)) void refreshSessions()
      if (
        eventRuntimeId !== runtimeIdRef.current
        || hydratingRuntimeIdRef.current === eventRuntimeId
      ) {
        void bindComposerSession(eventRuntimeId, eventSessionId)?.catch(draftStorageError)
        if (
          !backgroundEventsRef.current.has(eventRuntimeId)
          && backgroundEventsRef.current.size >= 8
        ) {
          const oldestRuntimeId = backgroundEventsRef.current.keys().next().value
          if (oldestRuntimeId) backgroundEventsRef.current.delete(oldestRuntimeId)
        }
        const pending = backgroundEventsRef.current.get(eventRuntimeId) ?? []
        pending.push({ event, sequence, sessionId: eventSessionId, occurredAt })
        if (pending.length > 512) pending.splice(0, pending.length - 512)
        backgroundEventsRef.current.set(eventRuntimeId, pending)
      }
      if (
        event.type === 'agent-status'
        && resumingSessionIdRef.current
        && !resumeRequestRef.current
      ) {
        void synchronizeUnownedResume()
      }
    }
    const eventSubscription = subscribeRuntimeEventBatches((events) => {
      for (const envelope of events) {
        // 通知按实时端口去重；IPC 快照可能先到，不能拿聊天投影的进度过滤通知。
        if (envelope.sequence > liveEventSequence) {
          liveEventSequence = envelope.sequence
          if (hydrated && envelope.event.type === 'work-finished' && envelope.event.outcome === 'completed') {
            void playCompletionSound().catch(error => showConversationFeedback('error', `无法播放提示音：${String(error)}`, true))
          }
        }
        acceptEvent(envelope)
      }
    })
    void eventSubscription.ready.then(() => window.whycode.runtimeSnapshot()).then(async (snapshot) => {
      const changes = await prepareConversation(snapshot)
      if (disposed) return
      applyRuntimeSnapshot(snapshot, changes)
      hydrated = true
      const pendingEvents = runtimeEventsAfterSnapshot(
        buffered.splice(0),
        snapshot,
      )
      for (const entry of pendingEvents) acceptEvent(entry)
      void refreshSessions()
      void refreshModelCatalog()
    }).catch(() => {
      if (disposed) return
      hydrated = true
      for (const bufferedEvent of buffered.splice(0)) acceptEvent(bufferedEvent)
    })
    return () => {
      disposed = true
      eventSubscription.unsubscribe()
    }
  }, [
    applyRuntimeSnapshot,
    bindComposerSession,
    draftStorageError,
    prepareConversation,
    setComposerSessionId,
    consumeEvent,
    refreshModelCatalog,
    refreshSessions,
    synchronizeUnownedResume,
    playCompletionSound,
    showConversationFeedback,
  ])

  const restoreConversationAfterRender = useCallback(() => {
    const pending = pendingScrollRestoreRef.current
    const scrollElement = scrollRef.current
    if (loadingBody || !scrollElement) return
    if (pending) {
      pendingScrollRestoreRef.current = null
      releaseConversationScroll()
      const restoration = restoreConversationScrollPosition(pending, scrollElement)
      conversationScrollReleaseRef.current = restoration.release
      followedBottom.current = pending.atBottom && history.after === null ? restoration.position.scrollTop : null
      setShowJumpBottom(followedBottom.current === null)
    }
    const target = historyTarget.current
    historyTarget.current = null
    if (target) scrollToConversation(btwPresentation.navigationTargetIds.get(target) ?? target)
    lastScrollTop.current = scrollElement.scrollTop
  }, [loadingBody, history.after, releaseConversationScroll, scrollToConversation, btwPresentation.navigationTargetIds])

  useLayoutEffect(() => {
    if (loadingBody) return
    const frame = requestAnimationFrame(() => {
      const el = scrollRef.current
      if (!el) return
      if (el.scrollHeight <= el.clientHeight + 1 && history.before !== null) prefetch('older')
      else if (scrollDirection.current) prefetch(scrollDirection.current)
    })
    return () => cancelAnimationFrame(frame)
  }, [history.reading, history.runtimeId, history.before, loadingBody, prefetch])

  useLayoutEffect(() => {
    const scrollElement = scrollRef.current
    const contentElement = conversationContentRef.current
    if (loadingBody || !scrollElement || !contentElement) return
    // Markdown/公式与离屏段变为真实高度后，贴底语义仍应指向新的真实底部。
    const observer = new ResizeObserver(() => {
      if (pendingScrollRestoreRef.current || followedBottom.current === null) return
      scrollToEnd()
      setShowJumpBottom(false)
    })
    observer.observe(scrollElement)
    observer.observe(contentElement)
    return () => observer.disconnect()
  }, [loadingBody, scrollToEnd])

  useEffect(() => {
    if (!loadingBody && !pendingScrollRestoreRef.current && followedBottom.current !== null) {
      scrollToEnd()
    }
  }, [history.view.blocks, approval, thinkingGapVisible, loadingBody, scrollToEnd])

  const onScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el || loadingBody || pendingScrollRestoreRef.current) return
    const bottom = Math.max(0, el.scrollHeight - el.clientHeight)
    if (followedBottom.current !== null && Math.abs(bottom - followedBottom.current) > 1) {
      scrollToEnd()
      return
    }
    const distance = bottom - el.scrollTop
    const nearBottom = distance < 60
    const following = history.after === null && nearBottom && (!recentlyScrolledAway() || distance <= 1)
    if (!following && followedBottom.current !== null) releaseConversationScroll()
    followedBottom.current = following ? bottom : null
    setShowJumpBottom(!following)
    const delta = el.scrollTop - lastScrollTop.current
    lastScrollTop.current = el.scrollTop
    if (delta && !following) {
      scrollDirection.current = delta < 0 ? 'older' : 'newer'
      prefetch(scrollDirection.current)
    }
  }, [loadingBody, history.after, prefetch, recentlyScrolledAway, releaseConversationScroll, scrollToEnd])

  const jumpToBottom = useCallback(() => {
    scrollDirection.current = null
    historyTarget.current = null
    pendingScrollRestoreRef.current = null
    history.toTail()
    releaseConversationScroll()
    scrollToEnd()
    setShowJumpBottom(false)
  }, [history.toTail, releaseConversationScroll, scrollToEnd])

  const busy = status !== 'idle' && status !== 'error'
  const workActive = busy || workStartedAt !== null
  const deletionBlocksRuntime = sessionIdRef.current !== null
    && deletingSessionIds.has(sessionIdRef.current)
  const sessionInteractionLocked = sessionTransitionPending
    || submissionPending
    || deletionBlocksRuntime
    || resumingSessionId !== null
    || checkpointRestoreToolUseId !== null
  const interactionBusy = busy || sessionInteractionLocked
  const gitAccess = sessionInteractionLocked ? 'disabled' : busy ? 'push-only' : 'all'
  const editableBlockId = !interactionBusy && !stopping
    ? editableUserBlockId(blocks)
    : null
  const composerDisabled = !runtimeId || stopping
    || queueEditPending
    || sessionTransitionPending
    || deletionBlocksRuntime
    || checkpointRestoreToolUseId !== null
  const composerControlsLocked = composerDisabled || submissionPending
  const attachmentLocked = composerControlsLocked || resumingSessionId !== null
  const sessionNavigationLocked = sessionTransitionPending
    || queueEditPending
    || checkpointRestoreToolUseId !== null
  const sessionChangeLocked = sessionNavigationLocked
    || (submissionPending && sessionIdRef.current === null) || resumingSessionId !== null

  const requestCheckpointRestore = useCallback<CheckpointRestoreRequest>(async (
    toolUseId,
    scope,
    kind,
  ) => {
    const targetRuntimeId = runtimeIdRef.current
    if (!targetRuntimeId) return false
    if (kind === 'check') {
      try {
        const result = await window.whycode.sendCommand(targetRuntimeId, {
          type: 'check-checkpoint-restore',
          toolUseId,
          scope,
        })
        if (runtimeIdRef.current !== targetRuntimeId) return false
        if (result?.ok) return true
        showConversationFeedback(
          'error',
          `无法回滚：${result?.error ?? '当前检查点无法恢复'}`,
        )
      } catch (error) {
        if (runtimeIdRef.current !== targetRuntimeId) return false
        showConversationFeedback(
          'error',
          `回滚校验失败：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return false
    }

    setCheckpointRestoreToolUseId((current) => current ?? toolUseId)
    try {
      const result = await window.whycode.sendCommand(targetRuntimeId, {
        type: 'restore-checkpoint',
        toolUseId,
        scope,
      })
      if (runtimeIdRef.current !== targetRuntimeId) return false
      if (!result || result.ok) return true
      showConversationFeedback(
        'error',
        `回滚失败：${result.error ?? '回滚请求未能提交'}`,
      )
      return false
    } catch (error) {
      if (runtimeIdRef.current !== targetRuntimeId) return false
      showConversationFeedback(
        'error',
        `回滚失败：${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    } finally {
      if (runtimeIdRef.current === targetRuntimeId) {
        setCheckpointRestoreToolUseId((current) =>
          current === toolUseId ? null : current,
        )
      }
    }
  }, [showConversationFeedback])

  const activateNewSession = useCallback(async (
    workspaceRequest?: StartWorkspaceRequest | null,
    groupId?: string,
  ): Promise<boolean> => {
    const result = await window.whycode.newSession(
      workspaceRequest !== undefined ? { workspace: workspaceRequest } : undefined,
    )
    if (!result.ok) {
      showError(result.error ?? '新建会话失败')
      return false
    }
    if (groupId) sessionSshGroup.set(result.snapshot.sessionId ?? result.snapshot.runtimeId, groupId)
    const replacedDraft = result.replacedDraftRuntimeId
    if (replacedDraft) {
      if (replacedDraft === runtimeIdRef.current) await persistComposerRef.current()
      await sessionViews.drafts.move(composerDraftKey(replacedDraft, null), composerDraftKey(result.snapshot.runtimeId, null))
    }
    const changes = await prepareConversation(result.snapshot)
    applyRuntimeSnapshot(result.snapshot, changes, replacedDraft === runtimeIdRef.current ? 'replacement' : 'selected')
    if (replacedDraft) void sessionViews.delete({ runtimeId: replacedDraft }).catch(draftCleanupError)
    void window.whycode.consensusStatus().then(setConsensus)
    void refreshSessions()
    void refreshModelCatalog()
    return true
  }, [sessionViews, showError, applyRuntimeSnapshot, prepareConversation, refreshModelCatalog, refreshSessions, draftCleanupError])

  const pickProject = useCallback((projectId?: string) => {
    if (projectId === 'hosts') { setSettingsSection('hosts'); return }
    if (projectId === 'ssh') {
      setSettingsSection('ssh')
      return
    }
    if (!beginSessionTransition()) return
    const project = projects.find(item => item.id === projectId)
    if (project?.host) {
      void activateNewSession({ mode: 'host', hostId: project.host.id, selectedDirectory: project.host.managed ? '' : project.directory }).catch(error => showError(String(error))).finally(endSessionTransition)
      return
    }
    if (project?.remote) {
      void activateNewSession({ mode: 'ssh', target: project.remote.target, selectedDirectory: project.directory })
        .catch(error => showError(String(error))).finally(endSessionTransition)
      return
    }
    void window.whycode.pickProjectDir(projectId).then(async (result) => {
      if (!result.ok) { showError(result.error); return }
      const selectedDirectory = result.value
      if (!selectedDirectory) return
      void refreshSessions()
      await activateNewSession({
        mode: 'local',
        selectedDirectory,
      })
    }).catch((error) => {
      showError(`工作文件夹检查失败：${error instanceof Error ? error.message : String(error)}`)
    }).finally(endSessionTransition)
  }, [
    activateNewSession,
    projects,
    showError,
    beginSessionTransition,
    endSessionTransition,
    refreshSessions,
  ])

  const renameProject = useCallback(async (id: string, name: string): Promise<boolean> => {
    try {
      const result = await window.whycode.renameProject(id, name)
      if (!result.ok) { showBackgroundError(result.error); return false }
      await refreshSessions()
      return true
    } catch (error) {
      showBackgroundError(`项目重命名失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }, [refreshSessions, showBackgroundError])

  const removeProject = useCallback((id: string) => {
    void window.whycode.removeProject(id).then(async result => {
      if (!result.ok) { showBackgroundError(result.error); return }
      await refreshSessions()
      showConversationFeedback('info', '项目已移除，会话和文件已保留', true)
    }).catch(error => showBackgroundError(`移除项目失败：${error instanceof Error ? error.message : String(error)}`))
  }, [refreshSessions, showBackgroundError, showConversationFeedback])

  const toggleConsensus = useCallback(() => {
    const enabled = !consensus.enabled
    void sendRuntimeCommand({ type: 'set-consensus', enabled })
      .then((r) => {
        if (r && r.ok) setConsensus((prev) => ({ ...prev, enabled }))
      })
  }, [consensus.enabled, sendRuntimeCommand])

  const stop = useCallback(() => {
    if (stopping) return
    const targetRuntimeId = runtimeIdRef.current
    composerSubmissions.getSnapshot().get(targetRuntimeId)?.abortController.abort()
    setStopping(true)
    setApproval(null)
    void sendRuntimeCommand({ type: 'abort' }).then((result) => {
      if (result?.ok === false) throw new Error('停止请求未被接受')
    }).catch(() => {
      const current = runtimeIdRef.current === targetRuntimeId
      if (current) setStopping(false)
      showBackgroundError(current ? '停止请求发送失败，请重试' : '停止请求发送失败，请返回原会话重试')
    })
  }, [composerSubmissions, showBackgroundError, sendRuntimeCommand, stopping])

  const startNewSession = useCallback((resetWorkspace = false) => {
    if (!resetWorkspace && runtimeIdRef.current && sessionIdRef.current === null && !resumingSessionIdRef.current) return
    if (!beginSessionTransition()) return
    void activateNewSession(resetWorkspace ? null : undefined)
      .catch((error) => {
        showError(`新建会话失败：${error instanceof Error ? error.message : String(error)}`)
      })
      .finally(endSessionTransition)
  }, [activateNewSession, showError, beginSessionTransition, endSessionTransition])

  const startWorkspaceSession = useCallback(async (workspaceRequest: StartWorkspaceRequest, groupId?: string): Promise<boolean> => {
    if (!beginSessionTransition()) return false
    try { return await activateNewSession(workspaceRequest, groupId) } catch (error) {
      showError(`新建会话失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    } finally { endSessionTransition() }
  }, [
    showError,
    activateNewSession,
    beginSessionTransition,
    endSessionTransition,
  ])

  const resumeSession = useCallback((sessionId: string) => {
    if (sessionTransitionPendingRef.current) return
    if (!resumingSessionIdRef.current) {
      stashActivePresentation()
      pendingScrollRestoreRef.current = sessionViews.presentations.get(
        rightPanelSessionKey(runtimeIdRef.current, sessionIdRef.current),
      )?.scroll ?? null
    }
    setResumingSessionId(sessionId)
    const presentation = sessionViews.presentations.get(sessionId)
    const anchor = presentation?.scroll?.anchor
    const historyAnchor = anchor?.blockId ?? anchor?.sectionId
    const request = window.whycode.resumeSession(sessionId, historyAnchor).then(async (result) => {
      if (resumeRequestRef.current !== request) return
      if (!result.ok) {
        showError(result.error)
        return
      }
      const changes = await prepareConversation(result.snapshot)
      if (resumeRequestRef.current !== request) return
      applyRuntimeSnapshot(result.snapshot, changes)
      void window.whycode.consensusStatus().then(setConsensus)
      void refreshSessions()
      void refreshModelCatalog()
    }).catch((error) => {
      if (resumeRequestRef.current !== request) return
      const message = `会话恢复请求失败：${error instanceof Error ? error.message : String(error)}`
      showError(message)
    }).finally(() => {
      if (resumeRequestRef.current !== request) return
      resumeRequestRef.current = null
      setResumingSessionId(null)
    })
    resumeRequestRef.current = request
  }, [
    sessionViews,
    showError,
    applyRuntimeSnapshot,
    prepareConversation,
    refreshModelCatalog,
    refreshSessions,
    setResumingSessionId,
    stashActivePresentation,
  ])

  const deleteSession = useCallback(async (sessionId: string, options: DeleteSessionOptions): Promise<DeleteSessionResult | null> => {
    const pendingNavigation = () => [resumeRequestRef.current, sessionTransitionPendingRef.current?.promise].filter(Boolean)
    if (
      deletingSessionIdsRef.current.has(sessionId)
      || resumingSessionIdRef.current
      || sessionTransitionPendingRef.current
    ) return null
    setDeletingSession(sessionId, true)
    if (isCurrentSessionDeletion(sessionIdRef.current, sessionId)) history.cancel()
    let cleanupPending = false
    try {
      const result = await window.whycode.deleteSession(sessionId, options)
      cleanupPending = result.ok && result.cleanupPending
      // 先让用户已发起的导航落定；失败时仍可切离已经删除的会话。
      for (let pending = pendingNavigation(); pending.length; pending = pendingNavigation()) {
        await Promise.allSettled(pending)
      }
      const stillViewingTarget = () => sessionIdRef.current === sessionId
        && !resumingSessionIdRef.current && !sessionTransitionPendingRef.current
      if (result.deletedCurrent && result.snapshot && stillViewingTarget()) {
        const changes = await prepareConversation(result.snapshot)
        // 清理可能持续数秒，完成时只替换仍停留在删除目标上的视图。
        if (stillViewingTarget()) {
          applyRuntimeSnapshot(result.snapshot, changes, 'replacement')
          void window.whycode.consensusStatus().then(setConsensus)
        }
      }
      if (result.ok || result.deletedCurrent) {
        void sessionViews.delete({ sessionId }).catch(draftCleanupError)
        for (const [eventRuntimeId, events] of backgroundEventsRef.current) {
          if (events.some((entry) => entry.sessionId === sessionId)) {
            backgroundEventsRef.current.delete(eventRuntimeId)
          }
        }
      }
      if (!result.ok && !result.remoteCleanupFailure) showConversationFeedback('error', result.error, true)
      return result
    } catch {
      showConversationFeedback('error', '删除会话失败，请重试', true)
      return null
    } finally {
      if (!cleanupPending) setDeletingSession(sessionId, false)
      void refreshSessions()
    }
  }, [
    sessionViews,
    applyRuntimeSnapshot,
    prepareConversation,
    draftCleanupError,
    refreshSessions,
    history.cancel,
    setDeletingSession,
    showConversationFeedback,
  ])

  const setSessionPinned = useCallback((sessionId: string, pinned: boolean) => {
    void window.whycode.setSessionPinned({ sessionId, pinned }).then((result) => {
      if (!result.ok) {
        showBackgroundError(result.error)
        return
      }
      void refreshSessions()
    }).catch((error) => {
      showBackgroundError(
        `更新会话置顶状态失败：${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }, [refreshSessions, showBackgroundError])

  const renameSession = useCallback(async (sessionId: string, value: string): Promise<boolean> => {
    try {
      const name = normalizeSessionName(value)
      const result = await window.whycode.renameSession({ sessionId, name })
      if (!result.ok) throw new Error(result.error)
      await refreshSessions()
      return true
    } catch (error) {
      showBackgroundError(`重命名失败：${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }, [refreshSessions, showBackgroundError])

  const compact = useCallback(() => {
    if (status !== 'idle' && status !== 'error') return
    if (workspaceSendUnavailableReason) { showError(workspaceSendUnavailableReason); return }
    const owner = runtimeIdRef.current
    void sendRuntimeCommand({ type: 'compact' }).then(result => {
      if (owner === runtimeIdRef.current && result?.error) showError(result.error)
    }).catch(error => {
      if (owner === runtimeIdRef.current) showError(error instanceof Error ? error.message : String(error))
    })
  }, [sendRuntimeCommand, showError, workspaceSendUnavailableReason, status])
  const forkConversation = useCallback((sourceTurnId: string) => {
    if (status !== 'idle' && status !== 'error') return
    const sourceSessionId = sessionIdRef.current
    if (!sourceSessionId || !beginSessionTransition('fork')) return
    void window.whycode.forkSession({ sourceSessionId, sourceTurnId }).then(async (result) => {
      if (!result.ok) {
        showError(result.error)
        return
      }
      const groupId = sessionSshGroup.get(sourceSessionId)
      if (groupId) sessionSshGroup.set(result.snapshot.sessionId ?? result.snapshot.runtimeId, groupId)
      const changes = await prepareConversation(result.snapshot)
      applyRuntimeSnapshot(result.snapshot, changes)
      void window.whycode.consensusStatus().then(setConsensus)
      void refreshSessions()
      void refreshModelCatalog()
    }).catch((error) => {
      const message = `创建会话分支失败：${error instanceof Error ? error.message : String(error)}`
      showError(message)
    }).finally(endSessionTransition)
  }, [
    showError,
    applyRuntimeSnapshot,
    prepareConversation,
    beginSessionTransition,
    endSessionTransition,
    refreshModelCatalog,
    refreshSessions,
    status,
  ])
  slashCommandRef.current = (command) => {
    setShowMcpStatus(command === 'mcp')
    if (command === 'compact') compact()
    if (command === 'fork' && latestForkTurnId) forkConversation(latestForkTurnId)
    if (command === 'btw' || command === 'bbtw') {
      if (status !== 'idle' && status !== 'error') return
      if (command === 'bbtw' && !view.btwContinuation) {
        showError('当前没有可续接的 BTW 对话')
        return
      }
      if (pdfDrafts.length > 0 || fileDrafts.length > 0 || selectedSkills.length > 0 || restoredInputIds.length > 0) {
        showError('BTW 不支持文档附件、Skill 或恢复队列输入；请先移除这些内容')
        return
      }
      const currentModel = models.find((model) => model.id === modelId)
      if (imageDrafts.length > 0 && currentModel?.imageInputMode !== 'native') {
        showError('BTW 图片必须由当前模型原生读取')
        return
      }
      setBtwMode(command)
    }
  }

  const changePermission = useCallback((mode: PermissionMode) => {
    const previous = permMode
    setPermMode(mode)
    const rollback = () => setPermMode((current) => current === mode ? previous : current)
    void sendRuntimeCommand({ type: 'set-permission-mode', mode }).then((result) => {
      if (!result || !result.ok) rollback()
    }).catch(rollback)
  }, [permMode, sendRuntimeCommand])

  const changeModel = useCallback((next: string, settings?: ModelRequestSettings) => {
    if (!settings && next === modelSelection.modelId) return
    const nextModel = models.find((model) => model.id === next)
    if (!nextModel?.available) {
      showError(nextModel?.unavailableReason ?? '该模型连接当前不可用')
      return
    }
    if (
      !settings && imageDrafts.length > 0
      && (btwMode ? nextModel.imageInputMode !== 'native' : nextModel.imageInputMode === 'none')
    ) {
      showError(btwMode
        ? 'BTW 图片必须由当前模型原生读取'
        : '已添加图片；目标模型既不支持原生识图，也没有可用的辅助识图模型')
      return
    }
    const targetRuntimeId = runtimeIdRef.current
    const selection = { modelId: next, settings: settings ?? { reasoningEffort: 'default' as const } }
    setModelSelection(selection)
    const rollback = () => {
      if (runtimeIdRef.current !== targetRuntimeId) return
      setModelSelection(current => current === selection ? modelSelection : current)
    }
    void sendRuntimeCommand(settings
      ? { type: 'set-model-settings', modelId: next, settings }
      : { type: 'set-model', modelId: next }
    ).then((result) => {
      if (!result || !result.ok) {
        rollback()
        if (result?.error && runtimeIdRef.current === targetRuntimeId) showError(result.error)
      }
    }).catch((error: unknown) => {
      rollback()
      if (runtimeIdRef.current === targetRuntimeId) {
        showError(error instanceof Error ? error.message : String(error))
      }
    })
  }, [showError, btwMode, imageDrafts.length, modelSelection, models, sendRuntimeCommand])

  const openConnectionSettings = useCallback(() => {
    setSettingsSection('general')
  }, [])

  const openCurrentWorkspaceFolder = useCallback(() => {
    const targetRuntimeId = runtimeIdRef.current
    if (!targetRuntimeId) return
    if (isRemoteWorkspace(workspace)) {
      showRightPanelPage({ kind: 'workspace', expanded: [] })
      return
    }
    void window.whycode.openWorkspaceFolder(targetRuntimeId).then((result) => {
      if (!result.ok) showBackgroundError(result.error)
    }).catch((error) => {
      showBackgroundError(`打开工作文件夹失败：${error instanceof Error ? error.message : String(error)}`)
    })
  }, [showBackgroundError, workspace.mode, showRightPanelPage])

  const connectionSettingsChanged = useCallback(() => {
    void window.whycode.consensusStatus().then(setConsensus)
    void refreshModelCatalog()
  }, [refreshModelCatalog])

  const selectedModel = models.find((model) => model.id === modelId)
  const modelUnavailableReason = selectedModel?.available
    ? null
    : selectedModel?.unavailableReason ?? '当前没有可用模型'

  const send = useCallback((urgent = false) => {
    if (
      stopping
      || sessionTransitionPending
      || deletionBlocksRuntime
      || resumingSessionId
      || checkpointRestoreToolUseId
      || submissionPending
      || queueEditPending
    ) return
    if (workspaceSendUnavailableReason) { showError(workspaceSendUnavailableReason); return }
    if (modelUnavailableReason) { showError(modelUnavailableReason); return }
    const targetRuntimeId = runtimeIdRef.current
    if (!targetRuntimeId || composerSubmissions.getSnapshot().has(targetRuntimeId)) return
    const sentBtwMode = btwModeRef.current
    const sentSkills = captureSkills()
    if (
      sentBtwMode
      && (pdfDrafts.length > 0 || fileDrafts.length > 0 || sentSkills.length > 0 || restoredInputIds.length > 0)
    ) {
      showError('BTW 不支持文档附件、Skill 或恢复队列输入')
      return
    }
    const body = input.getSnapshot().trim()
      || attachmentFallbackText(imageDrafts.length, pdfDrafts.length, fileDrafts.length)
      || (imageDrafts.length === 0 && sentSkills.length ? '请按所选 Skill 执行。' : '')
    const referenceError = serverReferenceError(body, workspace.mode === 'ssh' ? workspace : undefined)
    if (referenceError) { showError(referenceError); return }
    const sentReferences = codeReferences.getSnapshot()
    const text = codeReferenceMessage(body, sentReferences)
    if (!text && imageDrafts.length === 0 && fileDrafts.length === 0) return
    const sentImageDrafts = detachImageDrafts()
    const sentPdfDrafts = detachPdfDrafts()
    const sentFiles = detachFileDrafts()
    const sentRestoredInputIds = restoredInputIds
    const submission: ComposerSubmission = {
      runtimeId: targetRuntimeId,
      sessionId: sessionIdRef.current,
      queueAtSubmit: workActive && !urgent,
      previousInputIds: composerInputIds(blocks, [...queued, ...restoredQueue]),
      abortController: new AbortController(),
      draft: {
        question: questionInput.getSnapshot(), text: body, images: sentImageDrafts, pdfs: sentPdfDrafts, files: sentFiles, skills: sentSkills, codeReferences: sentReferences,
        btwMode: sentBtwMode, restoredInputIds: sentRestoredInputIds,
      },
      ...(!conversationStarted && workspace.mode === 'pending-worktree'
        ? { worktreeBaseRef: workspace.baseRef } : {}),
    }
    composerSubmissions.start(submission)
    codeReferences.replace([])
    setRestoredInputIds([])
    setInput('')
    clearSkills()
    setBtwMode(null)
    // 沿用发送前的浏览位置；只有原本贴底时，既有内容跟随才会继续滚动。
    const restoreRejectedInput = () => {
      setInput((current) => body && current ? `${body}\n${current}` : body || current)
      codeReferences.replace([...sentReferences, ...codeReferences.getSnapshot()])
      restoreImageDrafts(sentImageDrafts)
      restorePdfDrafts(sentPdfDrafts)
      restoreFileDrafts(sentFiles)
      mergeRestoredSkills(sentSkills)
      setBtwMode(sentBtwMode)
      setRestoredInputIds((current) => [
        ...new Set([...sentRestoredInputIds, ...current]),
      ])
    }
    void (async () => {
      let accepted = false
      const { signal } = submission.abortController
      try {
        await sessionViews.drafts.save(
          composerDraftKey(targetRuntimeId, submission.sessionId), submission.draft,
        )
        signal.throwIfAborted()
        const attachments = await prepareImageDrafts(sentImageDrafts, signal)
        signal.throwIfAborted()
        const pdfAttachments = prepareDocumentDrafts(sentPdfDrafts)
        const fileAttachments = prepareDocumentDrafts(sentFiles)
        const result = await window.whycode.sendCommand(
          targetRuntimeId,
          sentBtwMode
            ? {
                type: 'btw-message',
                mode: sentBtwMode,
                text,
                ...(attachments.length ? { attachments } : {}),
              }
            : {
                type: 'user-message',
                text,
                urgent,
                ...(attachments.length ? { attachments } : {}),
                ...(pdfAttachments.length ? { pdfAttachments } : {}),
                ...(fileAttachments.length ? { fileAttachments } : {}),
                ...(sentSkills.length
                  ? { skills: sentSkills.map(({ id, path }) => ({ id, path })) }
                  : {}),
                ...(sentRestoredInputIds.length
                  ? { restoredInputIds: sentRestoredInputIds }
                  : {}),
              },
        )
        if (result?.workspace && result.workspace.mode !== 'ssh' && runtimeIdRef.current === targetRuntimeId) {
          setWorkspace(result.workspace)
        }
        if (result?.ok || submission.receivedInputId) {
          accepted = true
        }
      } catch {
        accepted = Boolean(submission.receivedInputId)
        if (!accepted && !signal.aborted && runtimeIdRef.current === targetRuntimeId) {
          showError(sentImageDrafts.length || sentPdfDrafts.length || sentFiles.length
            ? '附件读取或消息发送失败，内容已恢复到输入框'
            : '消息发送失败，内容已恢复到输入框')
        }
      } finally {
        // IPC 确认与事件端口独立到达；首次提交须先取得正式身份，再移交后台草稿。
        if (submission.sessionId === null || (accepted && !submission.receivedInputId)) {
          try {
            const snapshot = await window.whycode.runtimeSnapshot(targetRuntimeId)
            await bindComposerSession(targetRuntimeId, snapshot.sessionId)
            const needsTimeline = accepted && !submission.receivedInputId
            composerSubmissions.receiveSnapshot(targetRuntimeId, snapshot.history.view.blocks, snapshot.queuedInputs)
            if (runtimeIdRef.current === targetRuntimeId) {
              sessionIdRef.current = snapshot.sessionId
              // 确认先于事件到达时，以宿主快照接替预览，不能先清掉气泡再等待事件。
              if (needsTimeline && !resumingSessionIdRef.current && !sessionTransitionPendingRef.current
                && snapshot.eventSequence >= activeEventSequenceRef.current) applyRuntimeSnapshot(snapshot, undefined, 'submission')
            }
          } catch (error) {
            draftStorageError(error)
          }
        }
        // 先完成所属运行时的内存移交，再等待磁盘；切回时不会再次合并已经恢复的输入。
        let saved: Promise<void> | undefined
        try {
          if (accepted) releaseImageDrafts(sentImageDrafts)
          if (runtimeIdRef.current === targetRuntimeId) {
            if (!accepted) {
              restoreRejectedInput()
              if (signal.aborted) setStopping(false)
            }
          } else {
            const key = composerDraftKey(targetRuntimeId, submission.sessionId)
            const draft = accepted
              ? submission.remainder ?? { text: '', images: [], pdfs: [], skills: [], btwMode: null, restoredInputIds: [] }
              : prependComposerDraft(submission.draft, submission.remainder)
            sessionViews.drafts.cache(key, draft)
            saved = sessionViews.drafts.save(key, draft)
            if (!accepted && !signal.aborted) showError('消息未能发送，内容已恢复到原会话的输入框')
          }
        } finally {
          composerSubmissions.finish(submission)
        }
        await saved?.catch(draftStorageError)
      }
    })()
  }, [
    sessionViews,
    showError,
    submissionPending,
    queueEditPending,
    workspaceSendUnavailableReason,
    modelUnavailableReason,
    applyRuntimeSnapshot,
    bindComposerSession,
    blocks,
    queued,
    restoredQueue,
    composerSubmissions,
    draftStorageError,
    captureSkills,
    checkpointRestoreToolUseId,
    codeReferences,
    clearSkills,
    conversationStarted,
    deletionBlocksRuntime,
    detachImageDrafts,
    detachPdfDrafts,
    detachFileDrafts,
    imageDrafts.length,
    input,
    setInput,
    mergeRestoredSkills,
    pdfDrafts.length,
    fileDrafts.length,
    restoredInputIds,
    restoreImageDrafts,
    restorePdfDrafts,
    restoreFileDrafts,
    resumingSessionId,
    sessionTransitionPending,
    stopping,
    setBtwMode,
    workActive,
    workspace,
  ])

  useEffect(() => {
    if (loadingConversation || runtimeId !== runtimeIdRef.current) return
    const current = questionInput.getSnapshot()
    const next = reconcileQuestionDraft(current, view.pendingQuestions)
    if (next !== current) questionInput.replace(next)
  }, [loadingConversation, runtimeId, view.pendingQuestions, questionInput])

  const answerableQuestions = useMemo(() => {
    const reserved = new Set(queued.flatMap(item => item.questionIds ?? []))
    return reserved.size ? view.pendingQuestions.filter(item => !reserved.has(item.id)) : view.pendingQuestions
  }, [queued, view.pendingQuestions])

  const answerQuestion = useCallback(async (resolutions: QuestionSubmission) => {
    if (resolutions.some(item => item.answer !== null) && workspaceSendUnavailableReason) { showError(workspaceSendUnavailableReason); return }
    const owner = runtimeIdRef.current
    try {
      const result = await sendRuntimeCommand({ type: 'resolve-user-question', resolutions })
      if (!result?.ok) throw new Error(result?.error ?? '问题处理失败，请重试')
    } catch (error) {
      if (runtimeIdRef.current === owner) showError(error instanceof Error ? error.message : String(error))
    }
  }, [sendRuntimeCommand, showError, workspaceSendUnavailableReason])

  const editUserMessage = useCallback(async (
    block: Extract<Block, { kind: 'user' }>,
    text: string,
    restoreFiles: boolean,
  ) => {
    if (interactionBusy || stopping) return false
    if (workspaceSendUnavailableReason) throw new Error(workspaceSendUnavailableReason)
    const referenceError = serverReferenceError(text, workspace.mode === 'ssh' ? workspace : undefined)
    if (referenceError) throw new Error(referenceError)
    const target = block.btw && block.inputId
      ? { kind: 'btw' as const, inputId: block.inputId }
      : block.turnId
        ? { kind: 'main' as const, turnId: block.turnId, restoreFiles }
        : null
    if (!target) return false
    scrollToEnd()
    setShowJumpBottom(false)
    const result = await sendRuntimeCommand({ type: 'edit-user-message', target, text })
    if (!result?.ok) throw new Error(result?.error ?? '重新发送失败，请重试')
    return true
  }, [interactionBusy, scrollToEnd, sendRuntimeCommand, workspace, workspaceSendUnavailableReason, stopping])

  const respondApproval = useCallback((approved: boolean, remember = false) => {
    if (!approval) return
    void sendRuntimeCommand({
      type: 'approval-response',
      requestId: approval.requestId,
      approved,
      remember,
    })
    setApproval(null)
  }, [approval, sendRuntimeCommand])

  const toggle = useCallback((id: string) => {
    const shouldExpand = !expandedIdsRef.current.has(id)
    const nextExpanded = new Set(expandedIdsRef.current)
    shouldExpand ? nextExpanded.add(id) : nextExpanded.delete(id)
    expandedIdsRef.current = nextExpanded
    const key = previewSession.current ?? rightPanelSessionKey(runtimeIdRef.current, sessionIdRef.current)
    sessionViews.presentations.setExpanded(key, id, shouldExpand)
    setExpansionRevision(revision => revision + 1)
  }, [sessionViews])

  const changeQueuedMessagesCollapsed = useCallback((collapsed: boolean) => {
    const key = rightPanelSessionKey(runtimeIdRef.current, sessionIdRef.current)
    sessionViews.presentations.setQueuedMessagesCollapsed(key, collapsed)
    setQueuedMessagesCollapsed(collapsed)
  }, [sessionViews])

  const modelNeedsRefresh = Boolean(selectedModel?.hasKey && !selectedModel.available && !selectedModel.retired)
  useEffect(() => {
    if (!modelNeedsRefresh) return
    const refresh = () => {
      if (document.visibilityState !== 'visible') return
      // 代理启动时可能先返回部分目录；可用后由依赖变化撤销重查。
      void refreshModelCatalog()
    }
    const timer = window.setInterval(refresh, 15_000)
    window.addEventListener('focus', refresh)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', refresh)
    }
  }, [modelNeedsRefresh, refreshModelCatalog])
  const canAttachImages = Boolean(
    selectedModel?.available
      && (btwMode ? selectedModel.imageInputMode === 'native' : selectedModel.imageInputMode !== 'none'),
  )
  const canAttachDocuments = Boolean(selectedModel?.available && !btwMode)
  const addAttachmentFiles = useCallback((selection: readonly File[], directories?: ReadonlySet<File>) => {
    if (attachmentLocked) { showError('当前操作暂时锁定附件，请稍后重试'); return }
    const { images, pdfs, files } = classifyAttachmentFiles(selection, directories)
    if (images.length) {
      if (canAttachImages) addImageFiles(images)
      else showError(modelUnavailableReason ?? '当前模型没有可用的识图能力')
    }
    if (pdfs.length || files.length) {
      if (!canAttachDocuments) { showError(modelUnavailableReason ?? '当前对话模式仅支持图片附件'); return }
      addPdfFiles(pdfs)
      addFiles(files, directories)
    }
  }, [attachmentLocked, canAttachImages, canAttachDocuments, addImageFiles, addPdfFiles, addFiles, modelUnavailableReason, showError])
  const pasteAttachments = useCallback((event: ClipboardEvent) => {
    if (!event.clipboardData) return
    const files = collectPastedFiles(event.clipboardData)
    if (!files.length) return
    event.preventDefault()
    addAttachmentFiles(files)
  }, [addAttachmentFiles])
  const attachmentDrop = useAttachmentDropTarget(!attachmentLocked && (canAttachImages || canAttachDocuments), addAttachmentFiles)
  const currentSession = sessions.find((session) => session.sessionId === sessionIdRef.current)
  const taskTitle = currentSession?.title
    || (blocks.length > 0 ? '未命名会话' : '新会话')
  const sendDisabled = composerControlsLocked || messageEmpty || Boolean(workspaceSendUnavailableReason)
  const primaryAction = composerPrimaryAction({
    busy: workActive,
    submissionPending,
    hasDraft: !messageEmpty,
  })
  const contextBaseRef = workspace.mode === 'pending-worktree'
    ? workspace.baseRef
    : workspace.mode === 'worktree'
      ? workspace.baseRef
      : null

  const pendingSession = sessions.find((session) => session.sessionId === resumingSessionId)
  const headerWorkspace = loadingConversation ? pendingSession?.workspace : workspace
  const pendingMember = pendingSession?.workspace?.mode === 'ssh'
    ? pendingSession.workspace.additional?.find(server => serverViewKey(server) === rightPanelState.serverKey)
    : undefined
  const readingWorkspace = history.preview ? pendingSession?.workspace : workspace
  const readingDirectory = readingWorkspace ? workspaceDisplayDirectory(readingWorkspace) : null
  const pendingDraft = loadingConversation
    ? [...pendingSubmissions.values()].find((submission) => submission.sessionId === resumingSessionId)?.remainder
      ?? sessionViews.drafts.get(resumingSessionId)
    : undefined
  // 草稿仍由已确认的运行时持有；切换期间只展示目标草稿，避免旧请求改写输入。
  const composerDraft = loadingConversation
    ? {
        text: pendingDraft?.text ?? '',
        images: pendingDraft?.images ?? [],
        pdfs: pendingDraft?.pdfs ?? [],
        files: pendingDraft?.files ?? [],
        skills: pendingDraft?.skills ?? [],
        codeReferences: pendingDraft?.codeReferences,
        btwMode: pendingDraft?.btwMode ?? null,
      }
    : { images: imageDrafts, pdfs: pdfDrafts, files: fileDrafts, skills: selectedSkills, codeReferences: codeItems, btwMode }

  const sshView = viewWorkspace.mode === 'ssh' ? viewWorkspace : undefined
  const codeReview = useMemo<Omit<CodeReview, 'version'> | null>(() => viewDirectory ? {
    workspace: viewDirectory, ssh: sshView, items: codeItems, disabled: attachmentLocked,
    add(reference) {
      if (runtimeIdRef.current !== runtimeId || attachmentLocked) return false
      if (!codeReferences.add(reference)) {
        showError('代码引用空间已满，请缩小选区或移除已有引用。')
        return false
      }
      if (!reference.comment) {
        if (panelFullscreen) {
          setRightPanelFullscreen(false)
          requestAnimationFrame(() => { if (runtimeId === runtimeIdRef.current) composerInputRef.current?.focus() })
        } else composerInputRef.current?.focus()
      }
      return true
    },
    remove: codeReferences.remove,
  } : null, [viewDirectory, sshView, codeItems, attachmentLocked, runtimeId, codeReferences, showError, panelFullscreen])

  const panelSessionKey = rightPanelSessionKey(runtimeId, sessionIdRef.current)
  const markdownViewOwner = useMemo(() => ({
    key: panelSessionKey,
    cache: sessionViews.presentations,
    initialFileChanges,
  }), [sessionViews, panelSessionKey, initialFileChanges])
  return (
    <ConversationFeedbackContext value={showConversationFeedback}>
    <ComposerServersContext value={mentionServers}>
    <SshActionsProvider>
    <div
      ref={panelLayout.rootRef}
      className="relative flex h-screen gap-1 overflow-hidden bg-[var(--wc-canvas)] p-1 text-[var(--wc-ink)]"
      {...attachmentDrop.handlers}
    >
      {attachmentDrop.active && <AttachmentDropOverlay>
        {attachmentLocked
          ? '当前操作暂时锁定附件'
          : canAttachDocuments ? '松开以添加附件' : canAttachImages ? '松开以添加图片' : '当前没有可用模型'}
      </AttachmentDropOverlay>}

      <div className="contents" inert={panelFullscreen}>
        <AppSidebar
          layout={panelLayout}
          collapsed={sidebarCollapsed}
          sessions={sessions}
          projects={projects}
          sshConnections={sshConnections}
          onStartSession={startWorkspaceSession}
          onSelectProject={pickProject}
          onRenameProject={renameProject}
          onRemoveProject={removeProject}
          selectedSessionId={resumingSessionId ?? sessionIdRef.current}
          navigationLocked={sessionNavigationLocked}
          error={sessionListError}
          busy={sessionChangeLocked}
          deletingSessionIds={deletingSessionIds}
          onCollapsedChange={setSidebarCollapsed}
          onNewSession={() => startNewSession()}
          onResume={resumeSession}
          onPinnedChange={setSessionPinned}
          onRename={renameSession}
          onDelete={deleteSession}
          onError={showError}
          onOpenSettings={openConnectionSettings}
        />
      </div>

      <section className="wc-shell-panel flex min-w-0 flex-1 flex-col bg-[var(--wc-surface)]">
        <div className="contents" inert={panelFullscreen}>
          <TaskHeader
            host={headerWorkspace?.mode === 'host' && !loadingConversation ? { status: hostConnection.host?.status, loading: hostConnection.loading, onConnect: hostConnection.connect } : undefined}
            workspaceLabel={headerWorkspace?.mode === 'host' ? (!loadingConversation && hostConnection.host?.name) || headerWorkspace.label : undefined}
            ssh={headerWorkspace?.mode === 'ssh' ? {
              runtimeId, workspace: headerWorkspace, connections: sshConnections, loading: sshConnection.loading,
              onChanged: next => {
                if (runtimeId === runtimeIdRef.current) {
                  selectServerView(next)
                  setWorkspace(next)
                }
                void refreshSessions()
              },
            } : undefined}
            sessionId={loadingConversation ? resumingSessionId : sessionIdRef.current}
            onRename={renameSession}
            title={loadingConversation ? pendingSession?.title || '未命名会话' : taskTitle}
            projectDir={loadingConversation
              ? headerWorkspace ? pendingMember?.workingDirectory ?? workspaceDisplayDirectory(headerWorkspace) : null
              : workspace.mode === 'pending-managed' ? null : viewDirectory}
            workspaceMode={headerWorkspace?.mode ?? 'pending-managed'}
            backgroundTasks={loadingConversation ? [] : backgroundTasks}
            presentationCache={sessionViews.presentations}
            onStopBackgroundTask={stopBackgroundTask}
            rightPanelOpen={rightPanelState.open}
            disabled={loadingConversation}
            onOpenWorkspaceFolder={openCurrentWorkspaceFolder}
            onToggleRightPanel={() => updateRightPanelState((current) => ({
              ...current,
              open: !current.open,
            }))}
          />
        </div>
        <div className="relative flex min-h-0 flex-1">
          <aside
            inert={panelFullscreen}
            className="wc-conversation-navigator"
            aria-label="会话定位"
            aria-hidden={loadingBody}
          >
            {!loadingBody && (
              <ConversationNavigator
                key={history.runtimeId}
                sections={tailSections}
                earlierEntries={history.earlierEntries}
                visibleWindow={history.reading}
                navigationTargetIds={btwPresentation.navigationTargetIds}
                scrollRef={scrollRef}
                onNavigate={navigateConversation}
              />
            )}
          </aside>
          <section className="wc-conversation relative flex min-w-0 flex-1 flex-col" inert={panelFullscreen}
            style={{ '--wc-content-font-size': `${conversationFontSize}px` } as CSSProperties}>
            {conversationFeedback && (conversationFeedback.floating || !loadingConversation || showConnectionSettings) && (
              <ConversationFeedbackToast
                key={conversationFeedback.id}
                feedback={conversationFeedback}
                floating={conversationFeedback.floating || showConnectionSettings || panelFullscreen}
                onDismiss={dismissConversationFeedback}
              />
            )}
            <div className="relative flex min-h-0 flex-1">
              <main
                ref={scrollRef}
                onScroll={onScroll}
                className="wc-scrollbar min-h-0 flex-1 overflow-y-auto bg-[var(--wc-surface)] px-5 py-5"
              >
                <div
                  ref={conversationContentRef}
                  className="wc-conversation-content wc-conversation-balanced-content mx-auto w-full max-w-4xl"
                >
                  <MarkdownNavigation baseDir={readingDirectory} onNavigate={showRightPanelPage}>
                    <ConversationView
                      remote={isRemoteWorkspace(readingWorkspace)}
                      runtimeId={history.runtimeId}
                      markdownViewOwner={history.preview ? undefined : markdownViewOwner}
                      pendingSessionId={loadingBody ? resumingSessionId : null}
                      readOnly={!!history.preview}
                      onReady={restoreConversationAfterRender}
                      active={!loadingBody}
                      emptyState={!history.preview && !conversationStarted && !pendingMessage && (
                        <div className="mx-auto mt-[18vh] max-w-md text-center">
                          <h2 className="text-lg font-semibold tracking-tight">想一起做点什么？</h2>
                          <p className="mt-1.5 text-sm leading-6 text-[var(--wc-muted)]">
                            {explicitProjectSelected
                              ? '描述目标，WhyCode 会在当前工作区中读取、修改和验证。'
                              : '先选择一个项目，或直接在默认工作区中开始。'}
                          </p>
                        </div>
                      )}
                      items={btwPresentation.items}
                      latestBtwConversationId={btwPresentation.latestBtwConversationId}
                      expandedIds={readingExpanded}
                      editableBlockId={history.preview ? null : editableBlockId}
                      busy={interactionBusy}
                      checkpointRestoreAnchorIds={checkpointRestoreAnchors}
                      checkpointRestoreToolUseId={checkpointRestoreToolUseId}
                      fileRollbackBoundaryTurnId={history.tail.fileRollbackBoundaryTurnId}
                      forkSourceTurnId={forkOrigin?.sourceTurnId ?? null}
                      skills={skillCatalog.skills}
                      projectDir={readingDirectory}
                      onCheckpointRestoreRequest={requestCheckpointRestore}
                      onNavigate={navigateConversation}
                      onEdit={editUserMessage}
                      onFork={forkConversation}
                      onOpenFilePreview={showRightPanelPage}
                      onOpenChanges={showRightPanelPage}
                      onOpenCompaction={openCompactionSummary}
                      onToggle={toggle}
                    >
                      {!history.preview && history.after === null && <>
                        {presentedInputs.inline.map(input => (
                          <PendingUserMessage key={input.id} runtimeId={history.runtimeId} input={input} />
                        ))}
                        {pendingMessage && <PendingUserMessage draft={pendingMessage} progress={activeSubmission?.fileProgress} />}
                        {!conversationStarted && pendingMessage && worktreePreparation && (
                          <WorktreePreparation baseRef={worktreePreparation.baseRef} />
                        )}
                        {thinkingGapVisible && <ThinkingGapIndicator />}
                      </>}
                      {/* 预览和正式正文共用同一次淡入，交接时不重启动画。 */}
                      {history.runtimeId && <span key={history.runtimeId} aria-hidden="true" className="wc-conversation-reveal" />}
                    </ConversationView>
                  </MarkdownNavigation>
                </div>
              </main>
            </div>

            <div className="relative shrink-0 px-4 pb-4 pt-1">
              <div className="wc-conversation-balanced-content relative mx-auto w-full max-w-4xl">
                {!loadingBody && showJumpBottom && (
                  <button
                    type="button"
                    className="wc-focus-ring absolute -top-9 left-1/2 -translate-x-1/2 rounded-full border border-[var(--wc-line)] bg-white px-3 py-1.5 text-xs text-[var(--wc-muted)] shadow-sm hover:border-[var(--wc-line-strong)]"
                    onClick={jumpToBottom}
                    title="回到底部并恢复自动跟随"
                  >
                    ↓ 回到底部
                  </button>
                )}

                <div hidden={loadingConversation}>
                  {approval && (
                    <div className="mb-2">
                      <ApprovalCard approval={approval} onRespond={respondApproval} />
                    </div>
                  )}

                  {negoStatus && (
                    <div className="mb-2 rounded-xl bg-[var(--wc-sage)] px-3 py-2 text-xs text-[var(--wc-sage-ink)]">
                      {negoStatus}
                    </div>
                  )}

                  {!history.preview && history.after !== null && (
                    <HistoryInputPreviews
                      inputs={presentedInputs.inline}
                      submitting={pendingMessage}
                      progress={activeSubmission?.fileProgress}
                    />
                  )}

                  {(presentedInputs.queue.length > 0 || pendingQueuedMessage) && (
                    <QueuedMessageList
                      key={runtimeId}
                      messages={presentedInputs.queue}
                      submitting={pendingQueuedMessage}
                      progress={activeSubmission?.fileProgress}
                      collapsed={queuedMessagesCollapsed}
                      onCollapsedChange={changeQueuedMessagesCollapsed}
                      confirmOverwrite={hasComposerDraft}
                      editDisabled={attachmentLocked}
                      pendingActions={queuedActionPending}
                      onAction={actOnQueuedMessage}
                    />
                  )}

                  {workStartedAt !== null && (
                    <div className="mb-1.5 grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,2fr)_minmax(0,1fr)] items-center gap-3 px-2 text-xs">
                      <span className="whitespace-nowrap text-[var(--wc-faint)]">
                        <ProcessingTime startedAt={workStartedAt} />
                      </span>
                      <ComposerFileChanges changes={currentFileChanges} />
                    </div>
                  )}
                </div>

                <footer
                  className={`wc-composer relative p-2.5 ${composerDraft.btwMode ? 'wc-composer-btw' : ''}`}
                  aria-busy={resumingSessionId !== null}
                  inert={resumingSessionId !== null}
                >
                  <div hidden={loadingConversation}>
                    {!questionCollapsed && answerableQuestions.length > 0 && <QuestionCard key={runtimeId}
                      questions={answerableQuestions} input={questionInput} disabled={composerControlsLocked}
                      onResolve={answerQuestion}
                      stopControl={workActive && <ComposerActionButton runtimeId={runtimeId} workStartedAt={workStartedAt}
                        primaryAction="stop" runningSubagentCount={subagents.filter(item => isSubagentRunning(item.status)).length}
                        stopping={stopping} stopDisabled={composerDisabled} sendDisabled={false} onSend={() => send(false)} onStop={stop} />} />}
                  </div>
                  <div hidden={!loadingConversation && answerableQuestions.length > 0 && !questionCollapsed}>
                    {showMcpStatus && !skillTrigger && !attachmentLocked && (
                      <ComposerMcpStatus
                        key={`mcp:${runtimeId}`}
                        runtimeId={runtimeId}
                        composerRef={composerInputRef}
                        onClose={() => setShowMcpStatus(false)}
                      />
                    )}
                    {skillTrigger && !attachmentLocked && (
                      <ComposerSlashMenu
                        id={composerMenuId}
                        items={composerMenuItems}
                        activeIndex={Math.min(skillActiveIndex, Math.max(0, composerMenuItems.length - 1))}
                        diagnostics={skillCatalog.diagnostics}
                        loading={skillCatalogLoading}
                        limitReached={skillLimitReached}
                        onSelect={selectComposerMenuItem}
                        onActivate={setSkillActiveIndex}
                      />
                    )}

                    {!loadingConversation && !conversationStarted && !submissionPending && (
                      <WorkspaceContextBar
                        key={`workspace:${runtimeId}`}
                        runtimeId={runtimeId}
                        projects={projects}
                        sshConnections={sshConnections}
                        workspace={workspace}
                        projectDir={projectDir}
                        baseRef={contextBaseRef}
                        busy={sessionChangeLocked}
                        canChangeWorkspace={canChangeSessionWorkspace(sessionIdRef.current)}
                        onPickProject={pickProject}
                        onClearProject={() => startNewSession(true)}
                        onStart={startWorkspaceSession}
                      />
                    )}

                    <ImageDraftStrip drafts={composerDraft.images} onRemove={removeImageDraft} onEditReference={id => {
                      const draft = imageDrafts.find(item => item.id === id)
                      if (!draft?.source || composerDisabled || resumingSessionId !== null || !canAttachImages) return
                      try {
                        showRightPanelPage(browserReferencePage(rightPanelStateRef.current, draft.source.page.url,
                          !!draft.source.page.file?.remote, { kind: 'edit', draftId: id }, draft.browserId, isRemoteWorkspace(workspace), draft.source.page.file?.ssh))
                      } catch (error) { showError(String(error)) }
                    }} />
                    <div className="wc-composer-chips">
                      <CodeReferenceChips items={composerDraft.codeReferences} onRemove={attachmentLocked ? undefined : codeReferences.remove} />
                      {!loadingConversation && questionCollapsed && answerableQuestions.length > 0 && <button type="button" className="wc-question-summary wc-focus-ring"
                        onClick={() => {
                          const draft = questionInput.getSnapshot()
                          if (draft) questionInput.replace({ ...draft, collapsed: false })
                        }}>
                        <MessageCircleQuestionMark size={14} />{answerableQuestions.length} 个待答问题
                      </button>}
                      <DocumentDraftStrip pdf drafts={composerDraft.pdfs} onRemove={attachmentLocked ? undefined : removePdfDraft} />
                      <DocumentDraftStrip drafts={composerDraft.files} onRemove={attachmentLocked ? undefined : removeFileDraft} />
                      <SkillChips skills={composerDraft.skills} disabled={composerControlsLocked} onRemove={removeSelectedSkill} />
                    </div>
                    {isRemoteWorkspace(readingWorkspace) && composerDraft.files?.some(file => file.kind === 'path' && file.byteLength === null) && (
                      <div className="mb-1 px-1.5 text-xs text-[var(--wc-muted)]">发送时会将整个文件夹复制到远端，包括隐藏文件。</div>
                    )}

                    {composerDraft.btwMode && (
                      <div className="mb-1 flex items-center px-1.5">
                        <span className="inline-flex items-center gap-1 rounded-lg bg-black/[0.045] px-2 py-1 text-xs text-[var(--wc-muted)]">
                          {composerDraft.btwMode.toUpperCase()} · 临时侧对话
                          <button
                            type="button"
                            className="wc-focus-ring rounded px-0.5 text-[var(--wc-faint)] hover:text-[var(--wc-ink)]"
                            onClick={() => setBtwMode(null)}
                            aria-label="退出临时侧对话模式"
                            title="退出临时侧对话模式"
                          >
                            ×
                          </button>
                        </span>
                      </div>
                    )}

                    <ComposerInput
                      ref={composerInputRef}
                      aria-controls={skillTrigger && !attachmentLocked ? composerMenuId : undefined}
                      aria-activedescendant={skillTrigger && !attachmentLocked ? composerActiveOptionId : undefined}
                      scopeKey={resumingSessionId ?? `${runtimeId}:${restoredInputIds.join(',')}`}
                      runtimeId={runtimeId}
                      className="wc-composer-text wc-scrollbar max-h-40 w-full overflow-y-auto bg-transparent px-1.5 py-1 text-[var(--wc-ink)] caret-[var(--wc-ink)] outline-none"
                      text={input}
                      previewText={loadingConversation ? composerDraft.text : undefined}
                      onChange={(text, cursor) => {
                        setShowMcpStatus(false)
                        updateSkillMenu(text, cursor)
                      }}
                      onSelect={cursor => updateSkillMenu(input.getSnapshot(), cursor)}
                      onBlur={closeSkillMenu}
                      onPaste={pasteAttachments}
                      disabled={composerDisabled || resumingSessionId !== null}
                      onKeyDown={(event) => {
                        if (handlePickerKeyDown(event)) return
                        if (event.key === 'Escape' && btwMode) {
                          event.preventDefault()
                          setBtwMode(null)
                          return
                        }
                        const action = composerKeyAction({
                          key: event.key,
                          shiftKey: event.shiftKey,
                          ctrlKey: event.ctrlKey,
                          isComposing: event.isComposing,
                        })
                        if (action === 'ignore' || action === 'newline') return
                        event.preventDefault()
                        send(action === 'send-immediately')
                      }}
                      placeholder={
                        loadingConversation
                          ? '输入消息…（/ 选择功能或 Skill，Shift+Enter 换行）'
                          : stopping
                            ? '正在停止当前任务并清理子进程…'
                            : worktreePreparation
                              ? '正在创建 Worktree 并检出文件…'
                              : sessionTransitionPending
                                ? '正在切换会话…'
                                : deletionBlocksRuntime
                                  ? '正在删除当前会话及其关联数据…'
                                  : checkpointRestoreToolUseId
                                    ? '正在安全回滚文件，请等待完成…'
                                    : status === 'waiting-approval'
                                      ? 'Agent 在等你审批上方的请求…'
                                      : btwMode
                                        ? `${btwMode.toUpperCase()}：本次问答不会写入主上下文`
                                        : busy
                                          ? '工作中——Enter 排队，Ctrl+Enter 立即插话，/ 选择功能或 Skill'
                                          : mentionServers.length
                                            ? '输入消息…（@ 引用服务器，/ 选择功能或 Skill，Shift+Enter 换行）'
                                            : '输入消息…（/ 选择功能或 Skill，Shift+Enter 换行）'
                      }
                    />

                    <ComposerToolbar
                      runtimeId={runtimeId}
                      workStartedAt={workStartedAt}
                      runningSubagentCount={subagents.filter((subagent) => isSubagentRunning(subagent.status)).length}
                      canAttachImages={canAttachImages}
                      canAttachDocuments={canAttachDocuments}
                      attachmentLocked={composerControlsLocked}
                      configurationLocked={composerControlsLocked}
                      permissionLocked={
                        sessionTransitionPending
                        || deletionBlocksRuntime
                      }
                      permMode={permMode}
                      consensus={consensus}
                      models={models}
                      modelId={modelId}
                      modelSettings={modelSettings}
                      contextUsage={conversationStarted ? contextUsage : null}
                      primaryAction={primaryAction}
                      stopping={stopping}
                      stopDisabled={
                        stopping
                        || sessionTransitionPending
                        || deletionBlocksRuntime
                        || checkpointRestoreToolUseId !== null
                      }
                      sendDisabled={sendDisabled}
                      sendUnavailableReason={workspaceSendUnavailableReason ?? undefined}
                      onFiles={addAttachmentFiles}
                      onPermissionChange={changePermission}
                      onToggleConsensus={toggleConsensus}
                      onModelChange={changeModel}
                      onSend={() => send(false)}
                      onStop={stop}
                    />
                  </div>
                </footer>
              </div>
            </div>
          </section>

          <div
            ref={panelLayout.refs.right}
            data-fullscreen={panelFullscreen}
            data-panel-open={rightPanelState.open ? 'true' : 'false'}
            aria-busy={loadingConversation}
            inert={loadingConversation}
            className="wc-resizable-panel wc-right-panel-shell relative h-full shrink-0 overflow-clip bg-[var(--wc-surface)] transition-[width,margin-left] duration-[var(--wc-motion-layout)] ease-out"
            style={{
              width: rightPanelState.open
                ? panelWidthExpression('right', panelLayout.widths.right)
                : undefined,
            }}
          >
            {!panelFullscreen && (rightPanelState.open || rightPanelResizeActive) && (
              <PanelResizeHandle
                side="right"
                layout={panelLayout}
                onResizeActiveChange={setRightPanelResizeActive}
              />
            )}
            <div
              className={`absolute inset-y-0 left-0 w-[348px] transition-[opacity,transform] duration-[var(--wc-motion-layout)] ease-out ${
                rightPanelState.open
                  ? 'pointer-events-none -translate-x-3 opacity-0'
                  : 'translate-x-0 opacity-100 max-[1440px]:opacity-0'
              }`}
              aria-hidden={rightPanelState.open}
              inert={rightPanelState.open}
            >
              <TaskInspector
                runtimeId={runtimeId}
                workspace={viewWorkspace}
                servers={workspace.mode === 'ssh' && workspace.additional && viewWorkspace.mode === 'ssh' && !loadingConversation ? {
                  workspace, selected: serverViewKey(viewWorkspace), onSelect: key => selectServerView(workspace, key),
                } : undefined}
                plan={view.taskPlan}
                activeSkills={activeSkills}
                view={committedRightPanelState.inspectorView}
                onViewChange={(inspectorView) => updateRightPanelState((current) => ({
                  ...current, inspectorView,
                }))}
                subagents={subagents}
                gitAccess={gitAccess}
                gitData={gitData}
                conversationStarted={conversationStarted}
                onOpenGit={() => showRightPanelPage(gitOverviewPage(gitPage?.kind === 'git' ? gitPage : defaultGitPage(), gitData.snapshot?.repository))}
                onOpenSubagents={() => {
                  showRightPanelPage({ kind: 'subagent-overview' })
                }}
              />
            </div>
            <div
              className={`absolute inset-y-0 right-0 w-full transition-[opacity,transform] duration-[var(--wc-motion-layout)] ease-out ${
                rightPanelState.open
                  ? 'translate-x-0 opacity-100'
                  : 'pointer-events-none translate-x-8 opacity-0'
              }`}
              aria-hidden={!rightPanelState.open}
              inert={!rightPanelState.open}

            >
              <RightPanel
                codeReview={codeReview}
                gitData={gitData}
                gitRevision={gitRevision}
                gitAccess={gitAccess}
                remote={isRemoteWorkspace(workspace)}
                active={rightPanelState.open}
                loading={loadingConversation}
                runtimeId={loadingConversation ? '' : runtimeId}
                viewId={loadingConversation ? '' : viewId}
                server={workspace.mode === 'ssh' && workspace.additional ? sshView?.label : undefined}
                refreshRevision={`${view.fileSystemRevision}:${filePreviewInteractionRevision}`}
                parentSessionId={loadingConversation ? resumingSessionId : sessionIdRef.current}
                subagents={loadingConversation ? [] : subagents}
                conversationFontSize={conversationFontSize}
                skills={skillCatalog.skills}
                projectDir={projectDir}
                state={rightPanelState}
                reservedServerTabs={workspace.mode === 'ssh' ? sessionViews.panels.reservedServerTabs(panelSessionKey) : 0}
                workspacePath={viewDirectory}
                fullscreen={panelFullscreen}
                onToggleFullscreen={() => setRightPanelFullscreen(value => !value)}
                onCollapse={() => changePanelOpen('right', false)}
                onOpenPage={showRightPanelPage}
                onUpdatePage={changeRightPanelPage}
                onRegisterBrowserPage={(owner, sessionId, page) => {
                  if (owner === runtimeIdRef.current) updateRightPanelState(current => registerBrowserPage(current, page))
                  else {
                    const store = sessionViews.panels
                    const key = rightPanelSessionKey(owner, sessionId)
                    const current = store.get(key), next = registerBrowserPage(current, page)
                    if (next !== current) store.set(key, next)
                  }
                }}
                onSelectTab={selectRightPanelTab}
                onCloseTab={closeRightPanelPage}
                onMoveTab={(id, targetId) => updateRightPanelState(current => moveRightPanelTab(current, id, targetId))}
                terminalOpening={terminalOpening}
                terminalUnavailableReason={workspace.mode === 'host' ? '远端主机请通过 RunCommand 执行命令' : undefined}
                onOpenTerminal={() => { void openRightPanelTerminal() }}
                canReferencePath={!composerDisabled && resumingSessionId === null}
                canReferenceBrowser={!composerDisabled && resumingSessionId === null && canAttachImages}
                referenceDrafts={imageDrafts}
                onReferenceBrowser={(owner, image, replaceId) => {
                  if (owner !== runtimeIdRef.current || composerDisabled || resumingSessionId !== null || !canAttachImages) return false
                  const added = addBrowserReference(image, replaceId)
                  if (added && panelFullscreen) setRightPanelFullscreen(false)
                  return added
                }}
                onReferencePath={(owner, reference) => {
                  if (owner === runtimeIdRef.current && !composerDisabled && resumingSessionId === null) {
                    if (panelFullscreen) setRightPanelFullscreen(false)
                    composerInputRef.current?.appendReference(reference)
                    if (panelFullscreen) requestAnimationFrame(() => {
                      if (owner === runtimeIdRef.current) composerInputRef.current?.focus()
                    })
                  }
                }}
                workspacePosition={sessionViews.presentations.get(panelSessionKey)?.workspacePositions?.get(rightPanelState.serverKey ?? 'initial')}
                onWorkspacePositionChange={position => {
                  if (sessionViews.panels.hasWorkspaceTab(panelSessionKey, rightPanelState.serverKey)) {
                    sessionViews.presentations.saveWorkspacePosition(panelSessionKey, position, rightPanelState.serverKey)
                  }
                }}
              />
            </div>
          </div>
        </div>
      </section>

      {sessionTransition === 'fork' && <ForkProgressDialog />}
      {settingsSection !== null && (
        <ConnectionSettingsPanel
          initialSection={settingsSection}
          mcpProject={loadingConversation ? null : mcpSettingsProject(runtimeId, workspace, sshConnection.connection)}
          onStartSession={startWorkspaceSession}
          workspaceCleanup={workspaceCleanup}
          conversationFontSize={conversationFontSize}
          onConversationFontSizeChange={setConversationFontSize}
          completionSound={{ enabled: completionSoundEnabled, setEnabled: setCompletionSoundEnabled,
            preview: () => { void playCompletionSound(true).catch(error => showConversationFeedback('error', `无法播放提示音：${String(error)}`, true)) } }}
          onClose={() => { setSettingsSection(null); void refreshSessions() }}
          onChanged={connectionSettingsChanged}
          onError={showBackgroundError}
        />
      )}
    </div>
    </SshActionsProvider>
    </ComposerServersContext>
    </ConversationFeedbackContext>
  )
}

function withoutQueuedAction(
  current: Partial<Record<string, QueuedMessageAction>>,
  id: string,
): Partial<Record<string, QueuedMessageAction>> {
  if (!(id in current)) return current
  const next = { ...current }
  delete next[id]
  return next
}

function sameSidebarItems(
  current: readonly unknown[],
  next: readonly unknown[],
): boolean {
  if (current.length !== next.length) return false
  return current.every((item, index) => JSON.stringify(item) === JSON.stringify(next[index]))
}
