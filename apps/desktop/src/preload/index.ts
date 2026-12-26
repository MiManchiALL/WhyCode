import type { RetainedWorkspaceList, RetainedWorkspaceTarget, WorkspaceDeletionPreview } from '../shared/workspace-lifecycle.ts'
import {
  contextBridge,
  ipcRenderer,
  webFrame,
  webUtils,
  type IpcRendererEvent,
} from 'electron'
import type {
  BackgroundTaskState,
  CoreCommand,
  SkillCatalogSnapshot,
  SubagentEventEnvelope,
  SubagentState,
  SubagentTranscriptSnapshot,
} from '@whycode/core'
import type { ConversationHistoryRequest, ConversationHistoryResult, ConversationPreview } from '../shared/conversation-history.ts'
import type { CompactionSummaryRequest, CompactionSummaryResult } from '../shared/compaction-summary.ts'
import { IPC } from '../shared/ipc.ts'
import type { DiagnosticState, RendererDiagnostic } from '../shared/diagnostics.ts'
import type { RenameSessionRequest, RenameSessionResult } from '../shared/session-name.ts'
import type { SessionSidebarSnapshot } from '../shared/projects.ts'
import type { OpenWorkspaceFileRequest, ReadWorkspaceFileRequest, WorkspaceFileChange, WorkspaceFileResult } from '../shared/workspace-files.ts'
import type { TerminalControl, TerminalEvent, TerminalInfo } from '../shared/terminal.ts'
import type { BrowserCommand, BrowserDataClearMode, BrowserDataState, BrowserEvent, BrowserNavigationResult } from '../shared/browser.ts'
import type { BrowserHostState, BrowserViewRequest, BrowserViewAction } from '../shared/browser-agent.ts'
import type { BrowserPickOptions, BrowserTargetCapture, BrowserReferenceSelection, BrowserReferenceProjection } from '../shared/browser-reference.ts'
import type {
  CheckpointFileChangesRequest,
  CheckpointFileChangesResult,
  CheckpointFileCurrentMatchRequest,
  CheckpointFileCurrentMatchResult,
  CheckpointFilePreviewRequest,
  CheckpointFilePreviewResult,
  DeleteSessionResult,
  DeleteSessionOptions,
  ForkSessionRequest,
  ForkSessionResult,
  NewSessionRequest,
  NewSessionResult,
  ResumeSessionResult,
  RuntimeSnapshot,
  RuntimeCommandEnvelope,
  RuntimeCommandResult,
  SessionDeletionState,
  SetSessionPinnedRequest,
  SetSessionPinnedResult,
} from '../shared/session.ts'
import type {
  WorkspaceActionResult,
  WorkspaceCandidate,
} from '../shared/workspace.ts'
import type { GitComparison, GitSnapshot, GitFilePreview, GitHistory, GitMutation } from '../shared/git.ts'
import type {
  AddMcpServerRequest,
  ConnectionSettingsSnapshot,
  McpSettingsItem,
  McpStatusSnapshot,
  McpOAuthRequest,
  ModelListItem,
  McpSettingsTarget,
  SaveAuxiliaryModelSettingsRequest,
  SaveCliProxyApiSettingsRequest,
  SaveConsensusModelSettingsRequest,
  SaveProviderSettingsRequest,
  SaveMcpSecretHeaderRequest,
  SaveWebSearchSettingsRequest,
  SaveWebFetchSettingsRequest,
  SetMcpServerEnabledRequest,
  SettingsMutationResult,
} from '../shared/settings.ts'
import {
  RUNTIME_EVENT_PORT_READY_MESSAGE,
  RUNTIME_EVENT_PORT_REQUEST_MESSAGE,
} from '../shared/runtime-event-port.ts'

type PreloadMessagePort = IpcRendererEvent['ports'][number]

interface PreloadWindowMessageEvent {
  source: unknown
  data: unknown
}

interface PreloadWindow {
  addEventListener: (
    type: 'message',
    listener: (event: PreloadWindowMessageEvent) => void,
  ) => void
  postMessage: (
    message: string,
    targetOrigin: string,
    transfer?: PreloadMessagePort[],
  ) => void
}

const preloadWindow = globalThis as unknown as PreloadWindow
let pendingRuntimeEventPort: PreloadMessagePort | null = null
let rendererWaitingForRuntimeEventPort = false
let runtimeEventPortRequestInFlight = false

function deliverRuntimeEventPort(): void {
  if (!rendererWaitingForRuntimeEventPort || !pendingRuntimeEventPort) return
  const port = pendingRuntimeEventPort
  pendingRuntimeEventPort = null
  rendererWaitingForRuntimeEventPort = false
  preloadWindow.postMessage(RUNTIME_EVENT_PORT_READY_MESSAGE, '*', [port])
}

ipcRenderer.on(IPC.runtimeEventPort, (event) => {
  runtimeEventPortRequestInFlight = false
  const port = event.ports[0]
  if (!port) return
  pendingRuntimeEventPort?.close()
  pendingRuntimeEventPort = port
  deliverRuntimeEventPort()
})

preloadWindow.addEventListener('message', (event) => {
  if (
    event.source !== globalThis
    || event.data !== RUNTIME_EVENT_PORT_REQUEST_MESSAGE
  ) return
  rendererWaitingForRuntimeEventPort = true
  if (pendingRuntimeEventPort) {
    deliverRuntimeEventPort()
    return
  }
  if (runtimeEventPortRequestInFlight) return
  runtimeEventPortRequestInFlight = true
  ipcRenderer.send(IPC.runtimeEventPortRequest)
})

/** 暴露给 Renderer 的类型安全 API（window.whycode） */
const api = {
  getDiagnosticState: (): Promise<DiagnosticState> => ipcRenderer.invoke(IPC.diagnosticsState),
  openDiagnosticDirectory: (): Promise<void> => ipcRenderer.invoke(IPC.diagnosticsOpen),
  exportDiagnostics: (): Promise<boolean> => ipcRenderer.invoke(IPC.diagnosticsExport),
  clearDiagnostics: (): Promise<void> => ipcRenderer.invoke(IPC.diagnosticsClear),
  reportRendererDiagnostic: (report: RendererDiagnostic): void => ipcRenderer.send(IPC.rendererDiagnostic, report),
  onDiagnosticsChanged: (callback: (state: DiagnosticState) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, state: DiagnosticState) => callback(state)
    ipcRenderer.on(IPC.diagnosticsChanged, listener)
    return () => ipcRenderer.off(IPC.diagnosticsChanged, listener)
  },
  remoteHosts: (request: import('../shared/remote-hosts.ts').RemoteHostRequest): Promise<import('../shared/remote-hosts.ts').RemoteHostResult> => ipcRenderer.invoke(IPC.remoteHosts, request),
  onRemoteHostsChanged: (listener: () => void): (() => void) => {
    const wrapped = () => listener()
    ipcRenderer.on(IPC.remoteHostsChanged, wrapped)
    return () => { ipcRenderer.removeListener(IPC.remoteHostsChanged, wrapped) }
  },
  ssh: (request: import('../shared/ssh.ts').SshRequest): Promise<import('../shared/ssh.ts').SshResult> => ipcRenderer.invoke(IPC.ssh, request),
  onSshSkillsChanged: (listener: () => void): (() => void) => {
    const wrapped = () => listener()
    ipcRenderer.on(IPC.sshSkillsChanged, wrapped)
    return () => { ipcRenderer.removeListener(IPC.sshSkillsChanged, wrapped) }
  },
  onSshChanged: (listener: () => void): (() => void) => {
    const wrapped = () => listener()
    ipcRenderer.on(IPC.sshChanged, wrapped)
    return () => { ipcRenderer.removeListener(IPC.sshChanged, wrapped) }
  },
  onBeforeClose: (save: () => Promise<void>): (() => void) => {
    const listener = (_: unknown, state: unknown) => {
      if (state !== 'flush') return
      void Promise.resolve().then(save).then(
        () => ipcRenderer.send(IPC.composerPersistence, 'saved'),
        () => ipcRenderer.send(IPC.composerPersistence, 'failed'),
      )
    }
    ipcRenderer.on(IPC.composerPersistence, listener)
    ipcRenderer.send(IPC.composerPersistence, 'ready')
    return () => {
      ipcRenderer.off(IPC.composerPersistence, listener)
      ipcRenderer.send(IPC.composerPersistence, 'unready')
    }
  },
  createTerminal: (runtimeId: string): Promise<TerminalInfo> =>
    ipcRenderer.invoke(IPC.createTerminal, runtimeId),
  closeTerminal: (terminalId: string): Promise<void> =>
    ipcRenderer.invoke(IPC.closeTerminal, terminalId),
  controlTerminal: (control: TerminalControl): void =>
    ipcRenderer.send(IPC.terminalControl, control),
  onTerminalEvent: (listener: (event: TerminalEvent) => void): (() => void) => {
    const wrapped = (_: unknown, event: TerminalEvent) => listener(event)
    ipcRenderer.on(IPC.terminalEvent, wrapped)
    return () => ipcRenderer.off(IPC.terminalEvent, wrapped)
  },
  onTerminalClosed: (listener: (terminalId: string) => void): (() => void) => {
    const wrapped = (_: unknown, terminalId: string) => listener(terminalId)
    ipcRenderer.on(IPC.terminalClosed, wrapped)
    return () => ipcRenderer.off(IPC.terminalClosed, wrapped)
  },
  sendCommand: (
    runtimeId: string,
    command: CoreCommand,
  ): Promise<RuntimeCommandResult | void> =>
    ipcRenderer.invoke(IPC.command, {
      runtimeId,
      command,
    } satisfies RuntimeCommandEnvelope),
  listModels: (runtimeId?: string): Promise<ModelListItem[]> =>
    ipcRenderer.invoke(IPC.listModels, runtimeId),
  listSkills: (runtimeId?: string): Promise<SkillCatalogSnapshot> =>
    ipcRenderer.invoke(IPC.listSkills, runtimeId),
  mcpStatus: (runtimeId: string): Promise<McpStatusSnapshot> =>
    ipcRenderer.invoke(IPC.mcpStatus, runtimeId),
  connectionSettings: (): Promise<ConnectionSettingsSnapshot> =>
    ipcRenderer.invoke(IPC.connectionSettings),
  getFollowSystemProxy: (): Promise<boolean> => ipcRenderer.invoke(IPC.getFollowSystemProxy),
  setFollowSystemProxy: (enabled: boolean): Promise<void> => ipcRenderer.invoke(IPC.setFollowSystemProxy, enabled),
  mcpSettings: (target: McpSettingsTarget): Promise<McpSettingsItem> => ipcRenderer.invoke(IPC.mcpSettings, target),
  saveProviderSettings: (
    request: SaveProviderSettingsRequest,
  ): Promise<SettingsMutationResult> => ipcRenderer.invoke(IPC.saveProviderSettings, request),
  saveCliProxyApiSettings: (
    request: SaveCliProxyApiSettingsRequest,
  ): Promise<SettingsMutationResult> => ipcRenderer.invoke(IPC.saveCliProxyApiSettings, request),
  saveAuxiliaryModelSettings: (
    request: SaveAuxiliaryModelSettingsRequest,
  ): Promise<SettingsMutationResult> => ipcRenderer.invoke(
    IPC.saveAuxiliaryModelSettings,
    request,
  ),
  saveConsensusModelSettings: (
    request: SaveConsensusModelSettingsRequest,
  ): Promise<SettingsMutationResult> => ipcRenderer.invoke(
    IPC.saveConsensusModelSettings,
    request,
  ),
  saveWebSearchSettings: (
    request: SaveWebSearchSettingsRequest,
  ): Promise<SettingsMutationResult> => ipcRenderer.invoke(IPC.saveWebSearchSettings, request),
  saveWebFetchSettings: (
    request: SaveWebFetchSettingsRequest,
  ): Promise<SettingsMutationResult> => ipcRenderer.invoke(IPC.saveWebFetchSettings, request),
  setMcpServerEnabled: (
    request: SetMcpServerEnabledRequest,
  ): Promise<SettingsMutationResult<McpSettingsItem>> => ipcRenderer.invoke(IPC.setMcpServerEnabled, request),
  addMcpServer: (
    request: AddMcpServerRequest,
  ): Promise<SettingsMutationResult<McpSettingsItem>> => ipcRenderer.invoke(IPC.addMcpServer, request),
  saveMcpSecretHeader: (
    request: SaveMcpSecretHeaderRequest,
  ): Promise<SettingsMutationResult<McpSettingsItem>> => ipcRenderer.invoke(IPC.saveMcpSecretHeader, request),
  authorizeMcpOAuth: (
    request: McpOAuthRequest,
  ): Promise<SettingsMutationResult<McpSettingsItem>> => ipcRenderer.invoke(IPC.authorizeMcpOAuth, request),
  disconnectMcpOAuth: (
    request: McpOAuthRequest,
  ): Promise<SettingsMutationResult<McpSettingsItem>> => ipcRenderer.invoke(IPC.disconnectMcpOAuth, request),
  openMcpConfig: (
    request: McpSettingsTarget,
  ): Promise<import('../shared/settings.ts').OpenMcpConfigResult> => ipcRenderer.invoke(IPC.openMcpConfig, request),
  saveRemoteMcpConfig: (
    request: import('../shared/ssh-mcp.ts').RemoteMcpDocument,
  ): Promise<SettingsMutationResult<McpSettingsItem>> => ipcRenderer.invoke(IPC.saveRemoteMcpConfig, request),
  /** sandbox Renderer 不能读取 File.path；只通过 Electron 官方桥接取得本地选择路径。 */
  getPathForFile: (file: File): string => webUtils.getPathForFile(file),
  onConversationPreview: (callback: (preview: ConversationPreview) => void) => {
    const listener = (_event: IpcRendererEvent, preview: ConversationPreview) => callback(preview)
    ipcRenderer.on(IPC.conversationPreview, listener)
    return () => { ipcRenderer.off(IPC.conversationPreview, listener) }
  },
  conversationHistory: (request: ConversationHistoryRequest): Promise<ConversationHistoryResult> =>
    ipcRenderer.invoke(IPC.conversationHistory, request),
  compactionSummary: (request: CompactionSummaryRequest): Promise<CompactionSummaryResult> =>
    ipcRenderer.invoke(IPC.compactionSummary, request),
  runtimeSnapshot: (runtimeId?: string, anchor?: string): Promise<RuntimeSnapshot> =>
    ipcRenderer.invoke(IPC.runtimeSnapshot, runtimeId, anchor),
  subagentTranscript: (
    parentSessionId: string,
    subagentId: string,
  ): Promise<SubagentTranscriptSnapshot> =>
    ipcRenderer.invoke(IPC.subagentTranscript, parentSessionId, subagentId),
  checkpointFileChanges: (request: CheckpointFileChangesRequest): Promise<CheckpointFileChangesResult> =>
    ipcRenderer.invoke(IPC.checkpointFileChanges, request),
  checkpointFilePreview: (
    request: CheckpointFilePreviewRequest,
  ): Promise<CheckpointFilePreviewResult> =>
    ipcRenderer.invoke(IPC.checkpointFilePreview, request),
  checkpointFileCurrentMatch: (
    request: CheckpointFileCurrentMatchRequest,
  ): Promise<CheckpointFileCurrentMatchResult> =>
    ipcRenderer.invoke(IPC.checkpointFileCurrentMatch, request),
  openWorkspaceFile: (request: OpenWorkspaceFileRequest): Promise<WorkspaceFileResult> =>
    ipcRenderer.invoke(IPC.openWorkspaceFile, request),
  browserHostState: (): Promise<BrowserHostState> => ipcRenderer.invoke(IPC.browserHostState),
  getBrowserHostZoom: (): number => webFrame.getZoomFactor(),
  syncBrowserView: (view: BrowserViewRequest): Promise<BrowserHostState> => ipcRenderer.invoke(IPC.syncBrowserView, view),
  browserViewAction: (action: BrowserViewAction): Promise<BrowserHostState> => ipcRenderer.invoke(IPC.browserViewAction, action),
  onBrowserHostChanged: (callback: (state: BrowserHostState) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, state: BrowserHostState) => callback(state)
    ipcRenderer.on(IPC.browserHostChanged, listener)
    return () => ipcRenderer.removeListener(IPC.browserHostChanged, listener)
  },
  navigateBrowserPage: (id: string, url: string, runtimeId?: string): Promise<BrowserNavigationResult> => ipcRenderer.invoke(IPC.navigateBrowserPage, id, url, runtimeId),
  browserCommand: (id: string, command: BrowserCommand): Promise<void> => ipcRenderer.invoke(IPC.browserCommand, id, command),
  browserPopupPreview: (id: string): Promise<Uint8Array<ArrayBuffer> | null> => ipcRenderer.invoke(IPC.browserPopupPreview, id),
  trustBrowserCertificate: (id: string, certificateId: string): Promise<string> => ipcRenderer.invoke(IPC.trustBrowserCertificate, id, certificateId),
  pickBrowserTarget: (id: string, options: BrowserPickOptions): Promise<BrowserTargetCapture | null> => ipcRenderer.invoke(IPC.pickBrowserTarget, id, options),
  displayBrowserReference: (id: string, options: BrowserReferenceSelection): Promise<BrowserReferenceProjection | null> => ipcRenderer.invoke(IPC.displayBrowserReference, id, options),
  cancelBrowserReference: (id: string): void => ipcRenderer.send(IPC.cancelBrowserReference, id),
  openBrowserExternally: (id: string): Promise<void> => ipcRenderer.invoke(IPC.openBrowserExternally, id),
  getBrowserDataState: (): Promise<BrowserDataState> => ipcRenderer.invoke(IPC.getBrowserDataState),
  clearBrowserData: (mode: BrowserDataClearMode): Promise<void> => ipcRenderer.invoke(IPC.clearBrowserData, mode),
  onBrowserDataChanged: (callback: (state: BrowserDataState) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, value: BrowserDataState) => callback(value)
    ipcRenderer.on(IPC.browserDataChanged, listener)
    return () => ipcRenderer.removeListener(IPC.browserDataChanged, listener)
  },
  onBrowserEvent: (callback: (event: BrowserEvent) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, value: BrowserEvent) => callback(value)
    ipcRenderer.on(IPC.browserEvent, listener)
    return () => ipcRenderer.removeListener(IPC.browserEvent, listener)
  },
  readWorkspaceFile: (request: ReadWorkspaceFileRequest): Promise<WorkspaceFileResult> =>
    ipcRenderer.invoke(IPC.readWorkspaceFile, request),
  checkWorkspaceFile: (id: string): Promise<{ ok: true } | { ok: false; error: string }> =>
    ipcRenderer.invoke(IPC.checkWorkspaceFile, id),
  closeWorkspaceFile: (id: string): void => ipcRenderer.send(IPC.closeWorkspaceFile, id),
  revealWorkspaceFile: (id: string): Promise<void> => ipcRenderer.invoke(IPC.revealWorkspaceFile, id),
  saveWorkspaceFile: (id: string): Promise<boolean> => ipcRenderer.invoke(IPC.saveWorkspaceFile, id),
  openWorkspaceFileExternally: (id: string): Promise<void> => ipcRenderer.invoke(IPC.openWorkspaceFileExternally, id),
  onWorkspaceFileChanged: (callback: (change: WorkspaceFileChange) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, change: WorkspaceFileChange) => callback(change)
    ipcRenderer.on(IPC.workspaceFileChanged, listener)
    return () => ipcRenderer.removeListener(IPC.workspaceFileChanged, listener)
  },
  pickProjectDir: (projectId?: string): Promise<WorkspaceActionResult<string | null>> =>
    ipcRenderer.invoke(IPC.pickProjectDir, projectId),
  inspectDraftWorkspace: (runtimeId: string): Promise<WorkspaceActionResult<WorkspaceCandidate | null>> =>
    ipcRenderer.invoke(IPC.inspectDraftWorkspace, runtimeId),
  gitSnapshot: (runtimeId: string, comparison: GitComparison): Promise<WorkspaceActionResult<GitSnapshot>> =>
    ipcRenderer.invoke(IPC.gitSnapshot, runtimeId, comparison),
  gitFilePreview: (runtimeId: string, comparison: GitComparison, path: string): Promise<WorkspaceActionResult<GitFilePreview>> =>
    ipcRenderer.invoke(IPC.gitFilePreview, runtimeId, comparison, path),
  gitHistory: (runtimeId: string, skip: number): Promise<WorkspaceActionResult<GitHistory>> =>
    ipcRenderer.invoke(IPC.gitHistory, runtimeId, skip),
  gitMutate: (runtimeId: string, mutation: GitMutation): Promise<WorkspaceActionResult<string>> =>
    ipcRenderer.invoke(IPC.gitMutate, runtimeId, mutation),
  openWorkspaceFolder: (runtimeId: string): Promise<WorkspaceActionResult> =>
    ipcRenderer.invoke(IPC.openWorkspaceFolder, runtimeId),
  discardWorktree: (runtimeId: string): Promise<DeleteSessionResult> =>
    ipcRenderer.invoke(IPC.discardWorktree, runtimeId),
  consensusStatus: (): Promise<{ ready: boolean; reason: string | null; enabled: boolean }> =>
    ipcRenderer.invoke(IPC.consensusStatus),
  listSessionSidebar: (): Promise<SessionSidebarSnapshot> => ipcRenderer.invoke(IPC.listSessionSidebar),
  renameProject: (id: string, name: string): Promise<WorkspaceActionResult> => ipcRenderer.invoke(IPC.renameProject, id, name),
  removeProject: (id: string): Promise<WorkspaceActionResult> => ipcRenderer.invoke(IPC.removeProject, id),
  resumeSession: (sessionId: string, historyAnchor?: string): Promise<ResumeSessionResult> =>
    ipcRenderer.invoke(IPC.resumeSession, sessionId, historyAnchor),
  forkSession: (request: ForkSessionRequest): Promise<ForkSessionResult> =>
    ipcRenderer.invoke(IPC.forkSession, request),
  newSession: (request?: NewSessionRequest): Promise<NewSessionResult> =>
    ipcRenderer.invoke(IPC.newSession, request),
  setSessionPinned: (request: SetSessionPinnedRequest): Promise<SetSessionPinnedResult> =>
    ipcRenderer.invoke(IPC.setSessionPinned, request),
  renameSession: (request: RenameSessionRequest): Promise<RenameSessionResult> =>
    ipcRenderer.invoke(IPC.renameSession, request),
  deleteSession: (sessionId: string, options: DeleteSessionOptions): Promise<DeleteSessionResult> =>
    ipcRenderer.invoke(IPC.deleteSession, sessionId, options),
  previewSessionDeletion: (sessionId: string): Promise<WorkspaceActionResult<WorkspaceDeletionPreview>> =>
    ipcRenderer.invoke(IPC.previewSessionDeletion, sessionId),
  listRetainedWorkspaces: (): Promise<WorkspaceActionResult<RetainedWorkspaceList>> =>
    ipcRenderer.invoke(IPC.listRetainedWorkspaces),
  previewRetainedWorkspace: (target: RetainedWorkspaceTarget): Promise<WorkspaceActionResult<WorkspaceDeletionPreview>> =>
    ipcRenderer.invoke(IPC.previewRetainedWorkspace, target),
  openRetainedWorkspace: (target: RetainedWorkspaceTarget): Promise<WorkspaceActionResult> =>
    ipcRenderer.invoke(IPC.openRetainedWorkspace, target),
  renameRetainedWorkspace: (target: RetainedWorkspaceTarget, name: string): Promise<WorkspaceActionResult> =>
    ipcRenderer.invoke(IPC.renameRetainedWorkspace, target, name),
  deleteRetainedWorkspace: (target: RetainedWorkspaceTarget): Promise<WorkspaceActionResult> =>
    ipcRenderer.invoke(IPC.deleteRetainedWorkspace, target),
  openPdfAttachment: (
    runtimeId: string,
    attachmentId: string,
  ): Promise<{ ok: boolean; error?: string }> =>
    ipcRenderer.invoke(IPC.openPdfAttachment, runtimeId, attachmentId),
  onBackgroundTasks: (
    listener: (state: BackgroundTaskState) => void,
  ): (() => void) => {
    const wrapped = (_: unknown, state: BackgroundTaskState) => listener(state)
    ipcRenderer.on(IPC.backgroundTasks, wrapped)
    return () => ipcRenderer.off(IPC.backgroundTasks, wrapped)
  },
  onSessionDeletion: (
    listener: (state: SessionDeletionState) => void,
  ): (() => void) => {
    const wrapped = (_: unknown, state: SessionDeletionState) => listener(state)
    ipcRenderer.on(IPC.sessionDeletion, wrapped)
    return () => ipcRenderer.off(IPC.sessionDeletion, wrapped)
  },
  onSubagents: (
    listener: (state: SubagentState) => void,
  ): (() => void) => {
    const wrapped = (_: unknown, state: SubagentState) => listener(state)
    ipcRenderer.on(IPC.subagents, wrapped)
    return () => ipcRenderer.off(IPC.subagents, wrapped)
  },
  onSubagentEvent: (
    listener: (event: SubagentEventEnvelope) => void,
  ): (() => void) => {
    const wrapped = (_: unknown, event: SubagentEventEnvelope) => listener(event)
    ipcRenderer.on(IPC.subagentEvent, wrapped)
    return () => ipcRenderer.off(IPC.subagentEvent, wrapped)
  },
}

export type WhycodeApi = typeof api

contextBridge.exposeInMainWorld('whycode', api)
