import { sshServers, sshServerViewSchema, type SshServerView, type SshWorkspace } from '@whycode/core/ssh'
import type { BrowserPageDescriptor } from '../../shared/browser-agent.ts'
import { serverViewKey } from '../../shared/workspace.ts'
import { filePathKey } from './local-files.ts'
import type { TerminalInfo } from '../../shared/terminal.ts'
import { MAX_PREVIEW_VIEWS } from '../../shared/workspace-files.ts'
import { browserDisplayUrl } from '../../shared/browser.ts'
import { gitComparisonSchema, type GitComparison } from '../../shared/git.ts'

// 根目录之外，为文件预览及用户的保存/定位操作各留一个视图。
export const MAX_EXPANDED_WORKSPACE_DIRECTORIES = MAX_PREVIEW_VIEWS - 3

export type FilePreviewToolName = 'WriteFile' | 'EditFile'

export interface FileLineLocation { line: number; endLine?: number }
export type FileLocation = FileLineLocation | { anchor: string }

export type RightPanelFileSource =
  | {
      kind: 'snapshot'
      toolUseId: string
      toolName: FilePreviewToolName
    }
  | { kind: 'current'; location?: FileLocation }

export type BrowserReferenceRequest = { kind: 'new' } | { kind: 'edit'; draftId: string }

export type RightPanelPage =
  | { kind: 'terminal'; terminal: TerminalInfo }
  | (BrowserPageDescriptor & { kind: 'browser'; referenceRequest?: BrowserReferenceRequest })
  | { kind: 'workspace'; directory?: string; expanded: string[] }
  | { kind: 'changes'; checkpointIds: string[]; expandedPaths: string[]; selectedPath: string | null }
  | { kind: 'compaction'; index: number }
  | GitPage
  | { kind: 'subagent-overview' }
  | { kind: 'subagent-transcript'; subagentId: string }
  | {
      kind: 'file'
      ssh?: SshServerView
      path: string
      name: string
      source: RightPanelFileSource
      wrap?: boolean
      previewMode?: 'preview' | 'code'
    }

export interface GitPage {
  kind: 'git'
  mode: GitComparison['mode']
  baseRef: string | null
  commit: string | null
  expandedPaths: string[]
  selectedPath: string | null
}

export function gitPageComparison(page: GitPage): GitComparison {
  if (page.mode === 'branch') return { mode: 'branch', baseRef: page.baseRef }
  if (page.mode === 'commit') return { mode: 'commit', commit: page.commit ?? '' }
  return { mode: page.mode }
}

export function defaultGitPage(): GitPage {
  return { kind: 'git', mode: 'branch', baseRef: null, commit: null, expandedPaths: [], selectedPath: null }
}

export interface RightPanelTab {
  id: string
  page: RightPanelPage
}

export type ServerSelection = string | {
  ssh: SshServerView
  page: Extract<RightPanelPage, { kind: 'file' | 'workspace' }>
}

export type TaskInspectorView = 'plan' | 'skills'

export interface RightPanelSessionState {
  /** 未指定时指向最初加入的服务器。 */
  serverKey?: string
  inspectorView: TaskInspectorView
  open: boolean
  tabs: RightPanelTab[]
  activeTabId: string | null
}

interface StoredRightPanelState extends RightPanelSessionState {
  key: string
}

interface KeyValueStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

const STORAGE_KEY = 'whycode:right-panel-sessions:v1'
const RUNTIME_PREFIX = 'runtime:'
const MAX_STORED_SESSIONS = 200
export const MAX_RIGHT_PANEL_TABS = 12

/** 新网页获得独立标签但不展开侧栏；已有网页的更新不改变选择。 */
export function registerBrowserPage(state: RightPanelSessionState, page: Extract<RightPanelPage, { kind: 'browser' }>): RightPanelSessionState {
  const existing = state.tabs.find(tab => tab.id === rightPanelTabId(page))?.page
  if (existing?.kind === 'browser' && existing.url === page.url && existing.title === page.title && existing.workspaceFile === page.workspaceFile
    && existing.ssh?.label === page.ssh?.label && existing.ssh?.scratchId === page.ssh?.scratchId) return state
  const next = existing ? updateRightPanelPage(state, page) : openRightPanelPage(state, page)
  return { ...next, open: state.open }
}

const DEFAULT_STATE: RightPanelSessionState = {
  inspectorView: 'plan',
  open: false,
  tabs: [],
  activeTabId: null,
}

export class RightPanelSessionStore {
  private readonly states = new Map<string, RightPanelSessionState>()
  private readonly storage: KeyValueStorage | null

  constructor(storage: KeyValueStorage | null = browserStorage()) {
    this.storage = storage
    if (!storage) return
    try {
      const parsed = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]')
      if (!Array.isArray(parsed)) return
      for (const value of parsed.slice(-MAX_STORED_SESSIONS)) {
        const state = parseStoredState(value)
        if (state) this.states.set(state.key, stateValue(state))
      }
    } catch {
      // 无效或不可用的 Renderer 存储只丢弃界面偏好，不影响会话事实。
    }
  }

  get(key: string): RightPanelSessionState {
    const state = this.states.get(key)
    return state ? structuredClone(state) : structuredClone(DEFAULT_STATE)
  }

  activate(key: string): RightPanelSessionState {
    const state = this.states.get(key)
    if (state) {
      this.states.delete(key)
      this.states.set(key, state)
    }
    return this.get(key)
  }

  hasWorkspaceTab(key: string, serverKey = 'initial') {
    const active = this.states.get(key)
    const owner = (active?.serverKey ?? 'initial') === serverKey ? active : this.states.get(key + '/' + serverKey)
    return owner?.tabs.some(tab => tab.page.kind === 'workspace') ?? false
  }

  /** 普通网页跨成员共享，给后台视图的终端和文件网页留出恢复位置。 */
  reservedServerTabs(key: string) {
    let count = 0
    for (const [id, view] of this.states) {
      if (id.startsWith(key + '/')) count = Math.max(count, view.tabs.filter(tab => !discardablePage(tab.page)).length)
    }
    return count
  }

  /** 只切换工作区标签。后台视图也受现有容量、终端关闭和会话清理规则约束。 */
  selectServer(key: string, state: RightPanelSessionState, workspace: SshWorkspace, selection?: ServerSelection): RightPanelSessionState {
    const available = new Set(sshServers(workspace).map(serverViewKey))
    const current = state.serverKey ?? 'initial'
    const target = typeof selection === 'object' ? serverViewKey(selection.ssh)
      : selection ?? (available.has(current) ? current : serverViewKey(workspace))
    if (!available.has(target)) throw new Error('此服务器已从会话移除，无法打开')
    // 文件与服务端视图一起提交。目标不存在或放不下新标签时保留原来的选择。
    const openTarget = (view: RightPanelSessionState) => {
      if (typeof selection !== 'object') return view
      const { page, ssh } = selection
      const next = openRightPanelPage(view, page.kind === 'file' ? { ...page, ssh } : page)
      if (next === view) throw new Error('标签页已满，请先关闭部分标签')
      return next
    }
    const dropRemovedFiles = (view: RightPanelSessionState) => {
      for (const { id, page } of view.tabs) {
        if ((page.kind === 'browser' || page.kind === 'file' && page.source.kind === 'current')
          && page.ssh && !available.has(serverViewKey(page.ssh))) view = closeRightPanelTab(view, id)
      }
      return view
    }
    let removed = false
    for (const [id, view] of this.states) {
      if (!id.startsWith(key + '/')) continue
      if (!available.has(id.slice(key.length + 1))) this.states.delete(id)
      else {
        const cleaned = dropRemovedFiles(view)
        if (cleaned === view) continue
        this.states.set(id, cleaned)
      }
      removed = true
    }
    const cleaned = dropRemovedFiles(state)
    if (current === target) {
      const next = openTarget(cleaned)
      if (next !== state) this.set(key, next)
      else if (removed) this.persist()
      return next
    }
    state = cleaned

    const shared = state.tabs.filter(tab => !workspaceTab(tab))
    const scoped = state.tabs.filter(workspaceTab)
    const restored = this.states.get(key + '/' + target)
    const tabs = [...shared, ...restored?.tabs.filter(workspaceTab) ?? []]
    const preferred = shared.find(tab => tab.id === state.activeTabId)?.id ?? restored?.activeTabId
    while (tabs.length > MAX_RIGHT_PANEL_TABS) {
      if (!discardTab(tabs, preferred)) throw new Error('标签页已满，请先关闭部分标签')
    }
    const activeTabId = tabs.find(tab => tab.id === preferred)?.id ?? tabs.at(-1)?.id ?? null
    const next = openTarget({ ...state, tabs, activeTabId, serverKey: target })
    if (available.has(current) && scoped.length) {
      this.states.set(key + '/' + current, {
        ...DEFAULT_STATE, tabs: scoped, activeTabId: scoped.find(tab => tab.id === state.activeTabId)?.id ?? null,
      })
    }
    this.states.delete(key + '/' + target)
    this.set(key, next)
    return next
  }

  set(key: string, state: RightPanelSessionState): void {
    this.states.delete(key)
    if (state.serverKey || state.open || state.tabs.length > 0 || state.inspectorView === 'skills') {
      this.states.set(key, structuredClone(state))
    }
    this.trimAndPersist()
  }

  move(sourceKey: string, targetKey: string): void {
    if (sourceKey === targetKey) return
    for (const [key, source] of this.states) {
      if (key !== sourceKey && !key.startsWith(sourceKey + '/')) continue
      this.states.delete(key)
      const destination = targetKey + key.slice(sourceKey.length)
      if (!this.states.has(destination)) this.states.set(destination, source)
    }
    this.persist()
  }

  prune(retained: ReadonlySet<string>): void {
    let changed = false
    for (const [key, state] of this.states) {
      if (retained.has(key.split('/')[0]!)) continue
      this.states.delete(key)
      changed = true
      if (key.startsWith(RUNTIME_PREFIX)) {
        const id = key.slice(RUNTIME_PREFIX.length)
        if (retained.has(id.split('/')[0]!) && !this.states.has(id)) this.states.set(id, state)
      }
    }
    if (changed) this.persist()
  }

  delete(key: string): void {
    for (const id of this.states.keys()) if (id === key || id.startsWith(key + '/')) this.states.delete(id)
    this.persist()
  }

  removeTerminal(terminalId: string): void {
    for (const [key, state] of this.states) {
      const tab = state.tabs.find((item) => item.page.kind === 'terminal'
        && item.page.terminal.id === terminalId)
      if (tab) this.states.set(key, closeRightPanelTab(state, tab.id))
    }
    this.persist()
  }

  removeBrowserTabs(): void {
    for (const [key, state] of this.states) this.states.set(key, closeBrowserTabs(state))
    this.persist()
  }

  removeBrowserTab(tabId: string): void {
    for (const [key, state] of this.states) {
      if (state.tabs.some(tab => tab.id === tabId && tab.page.kind === 'browser')) {
        this.states.set(key, closeRightPanelTab(state, tabId))
        this.persist()
        return
      }
    }
  }

  private trimAndPersist(): void {
    while (this.states.size > MAX_STORED_SESSIONS) {
      const oldest = [...this.states].find(([, state]) =>
        !state.tabs.some((tab) => tab.page.kind === 'terminal'))?.[0]
      if (oldest === undefined) break
      this.states.delete(oldest)
    }
    this.persist()
  }

  private persist(): void {
    if (!this.storage) return
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify(
        [...this.states].map(([key, state]) => {
          const tabs = state.tabs.filter((tab) => tab.page.kind !== 'terminal'
            && !(tab.page.kind === 'browser' && tab.page.url.startsWith('data:')))
            .map(tab => {
              const { page } = tab
              if (page.kind === 'browser') return { ...tab, page: { ...page, referenceRequest: undefined } }
              if (page.kind === 'file' && page.source.kind === 'current' && page.source.location) {
                return { ...tab, page: { ...page, source: { kind: 'current' } } }
              }
              return tab
            })
          return {
            key, open: state.open, tabs, inspectorView: state.inspectorView, serverKey: state.serverKey,
            activeTabId: tabs.some((tab) => tab.id === state.activeTabId)
              ? state.activeTabId : (tabs.at(-1)?.id ?? null),
          }
        }),
      ))
    } catch {
      // 当前进程仍保留偏好；磁盘不可用不应打断主界面。
    }
  }
}

export function rightPanelSessionKey(runtimeId: string, sessionId: string | null): string {
  return sessionId ?? RUNTIME_PREFIX + runtimeId
}

export function activeRightPanelPage(state: RightPanelSessionState): RightPanelPage | null {
  return state.tabs.find((tab) => tab.id === state.activeTabId)?.page ?? null
}

/** 明确引用同一页面时复用原 guest；普通“新标签页”仍保留独立浏览器。 */
export function browserReferencePage(state: RightPanelSessionState, url: string, workspaceFile: boolean,
  request: BrowserReferenceRequest, browserId?: string, remote = false, ssh?: SshServerView): Extract<RightPanelPage, { kind: 'browser' }> {
  const key = (value: string) => {
    const address = browserDisplayUrl(value)
    if (!address.startsWith('file:')) return address
    const parsed = new URL(address)
    const path = decodeURIComponent(parsed.pathname).replace(/^\/(?=[A-Za-z]:\/)/u, '')
    return `file:${filePathKey(path)}${parsed.search}`
  }
  const pages = state.tabs.flatMap(tab => tab.page.kind === 'browser' ? [tab.page] : [])
  const matches = (page: typeof pages[number]) => {
    if (remote && url.startsWith('file:')) {
      if (!!page.workspaceFile !== workspaceFile) return false
      if (ssh && (!page.ssh || serverViewKey(page.ssh) !== serverViewKey(ssh))) return false
    }
    return key(page.url) === key(url)
  }
  const original = pages.find(page => page.id === browserId && (url.startsWith('data:') ? page.url.startsWith('data:') : matches(page)))
  // 不同弹窗都可能是 about:blank，网址无法标识发起页写入的正文。
  const existing = original ?? (url === 'about:blank' ? undefined : pages.find(matches))
  if (!existing && (url === 'about:blank' || url.startsWith('data:'))) throw new Error('临时页面已关闭，请重新打开后引用')
  return existing ? { ...existing, referenceRequest: request }
    : { kind: 'browser', id: crypto.randomUUID(), url, title: '', workspaceFile, ...(ssh && { ssh }), referenceRequest: request }
}

export function openRightPanelPage(
  state: RightPanelSessionState,
  page: RightPanelPage,
): RightPanelSessionState {
  const id = rightPanelTabId(page)
  const tabs = state.tabs.slice()
  const existingIndex = tabs.findIndex((tab) => tab.id === id)
  const tab = { id, page }
  if (existingIndex >= 0) {
    const existing = tabs[existingIndex]!.page
    if (page.kind === 'workspace' && existing.kind === 'workspace' && page.directory === existing.directory) {
      return { ...state, open: true, activeTabId: id }
    }
    tabs[existingIndex] = page.kind === 'file' && existing.kind === 'file'
      ? { id, page: { ...existing, ...page } } : tab
  } else {
    if (tabs.length >= MAX_RIGHT_PANEL_TABS && !discardTab(tabs, state.activeTabId)) return state
    tabs.push(tab)
  }
  return { ...state, open: true, tabs, activeTabId: id }
}

export function canAddRightPanelTab(state: RightPanelSessionState): boolean {
  return state.tabs.length < MAX_RIGHT_PANEL_TABS || state.tabs.some(tab => discardablePage(tab.page))
}

function workspaceTab({ page }: RightPanelTab): boolean {
  return page.kind === 'file' || page.kind === 'workspace' || page.kind === 'terminal' || page.kind === 'git'
    || (page.kind === 'browser' && page.workspaceFile === true)
}

function discardablePage(page: RightPanelPage): boolean {
  return page.kind !== 'terminal' && page.kind !== 'browser'
}

function discardTab(tabs: RightPanelTab[], active?: string | null) {
  let index = tabs.findIndex(tab => tab.id !== active && discardablePage(tab.page))
  if (index < 0) index = tabs.findIndex(tab => discardablePage(tab.page))
  if (index < 0) return false
  tabs.splice(index, 1)
  return true
}

export function selectRightPanelTab(
  state: RightPanelSessionState,
  tabId: string,
): RightPanelSessionState {
  return state.tabs.some((tab) => tab.id === tabId)
    ? { ...state, activeTabId: tabId }
    : state
}

export function closeRightPanelTab(
  state: RightPanelSessionState,
  tabId: string,
): RightPanelSessionState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId)
  if (index < 0) return state
  const tabs = state.tabs.filter((tab) => tab.id !== tabId)
  if (state.activeTabId !== tabId) return { ...state, tabs }
  const replacement = tabs[Math.min(index, tabs.length - 1)] ?? null
  return { ...state, tabs, activeTabId: replacement?.id ?? null }
}

export function closeBrowserTabs(state: RightPanelSessionState): RightPanelSessionState {
  return state.tabs.filter(tab => tab.page.kind === 'browser')
    .reduce((next, tab) => closeRightPanelTab(next, tab.id), state)
}

export function moveRightPanelTab(state: RightPanelSessionState, tabId: string, targetId: string): RightPanelSessionState {
  const from = state.tabs.findIndex(tab => tab.id === tabId)
  const to = state.tabs.findIndex(tab => tab.id === targetId)
  if (from < 0 || to < 0 || from === to) return state
  const tabs = state.tabs.slice()
  tabs.splice(to, 0, ...tabs.splice(from, 1))
  return { ...state, tabs }
}

export function updateRightPanelPage(state: RightPanelSessionState, page: RightPanelPage): RightPanelSessionState {
  const id = rightPanelTabId(page)
  if (!state.tabs.some(tab => tab.id === id)) return state
  return { ...state, tabs: state.tabs.map(tab => tab.id === id
    ? { id, page: tab.page.kind === 'browser' && page.kind === 'browser' && 'referenceRequest' in tab.page
      ? { referenceRequest: tab.page.referenceRequest, ...page } : page } : tab) }
}

export function browserTabId(id: string): string { return `browser:${id}` }

export function rightPanelTabId(page: RightPanelPage): string {
  switch (page.kind) {
    case 'workspace':
      return 'workspace'
    case 'changes':
      return 'changes'
    case 'compaction':
      return 'compaction'
    case 'git':
      return 'git'
    case 'terminal':
      return `terminal:${page.terminal.id}`
    case 'browser':
      return browserTabId(page.id)
    case 'file':
      return `file:${page.ssh ? serverViewKey(page.ssh) + ':' : ''}${filePathKey(page.path)}`
    case 'subagent-overview':
    case 'subagent-transcript':
      return 'subagents'
    default:
      return assertNever(page)
  }
}

function browserStorage(): KeyValueStorage | null {
  try {
    return globalThis.localStorage
  } catch {
    return null
  }
}

function parseStoredState(value: unknown): StoredRightPanelState | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (
    (record.inspectorView !== 'plan' && record.inspectorView !== 'skills')
    || typeof record.key !== 'string'
    || typeof record.open !== 'boolean'
    || !Array.isArray(record.tabs)
  ) return null

  const tabs: RightPanelTab[] = []
  for (const value of record.tabs.slice(-MAX_RIGHT_PANEL_TABS)) {
    const page = parseTabPage(value)
    if (!page) continue
    const id = rightPanelTabId(page)
    const duplicate = tabs.findIndex((tab) => tab.id === id)
    if (duplicate >= 0) tabs.splice(duplicate, 1)
    tabs.push({ id, page })
  }
  const requestedActiveId = typeof record.activeTabId === 'string'
    ? record.activeTabId
    : null
  const activeTabId = tabs.some((tab) => tab.id === requestedActiveId)
    ? requestedActiveId
    : (tabs.at(-1)?.id ?? null)
  const serverKey = typeof record.serverKey === 'string' && /^(?:initial|[a-f0-9-]{36})$/u.test(record.serverKey)
    ? record.serverKey : undefined
  return { key: record.key, open: record.open, tabs, activeTabId, inspectorView: record.inspectorView, serverKey }
}

function parseTabPage(value: unknown): RightPanelPage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const tab = value as Record<string, unknown>
  return parsePage(tab.page)
}

function parsePage(value: unknown): RightPanelPage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const page = value as Record<string, unknown>
  if (page.kind === 'browser' && typeof page.id === 'string' && typeof page.url === 'string' && typeof page.title === 'string') {
    const ssh = sshServerViewSchema.optional().safeParse(page.ssh)
    if (!ssh.success) return null
    return { kind: page.kind, id: page.id, url: page.url, title: page.title, ...(ssh.data && { ssh: ssh.data }),
      ...(page.workspaceFile === true ? { workspaceFile: true } : {}) }
  }
  if (page.kind === 'workspace' && Array.isArray(page.expanded) && page.expanded.every(path => typeof path === 'string')) {
    if (page.directory !== undefined && typeof page.directory !== 'string') return null
    return {
      kind: page.kind, ...(page.directory && { directory: page.directory }),
      expanded: page.expanded.slice(0, MAX_EXPANDED_WORKSPACE_DIRECTORIES),
    }
  }
  if (page.kind === 'changes') {
    const stringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string')
    return stringList(page.checkpointIds) && page.checkpointIds.length > 0
      && stringList(page.expandedPaths)
      && (page.selectedPath === null || typeof page.selectedPath === 'string')
      ? { kind: page.kind, checkpointIds: page.checkpointIds,
        expandedPaths: page.expandedPaths, selectedPath: page.selectedPath } : null
  }
  if (page.kind === 'git' && ['branch', 'uncommitted', 'unstaged', 'staged', 'commit'].includes(String(page.mode))
    && (page.baseRef === null || typeof page.baseRef === 'string' && page.baseRef.length <= 1024)
    && (page.commit === null || typeof page.commit === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(page.commit))
    && Array.isArray(page.expandedPaths) && page.expandedPaths.every(path => typeof path === 'string')
    && (page.selectedPath === null || typeof page.selectedPath === 'string')) {
    const result: GitPage = { kind: 'git', mode: page.mode as GitPage['mode'], baseRef: page.baseRef, commit: page.commit,
      expandedPaths: page.expandedPaths.slice(0, 20) as string[], selectedPath: page.selectedPath }
    return result.mode === 'commit' && result.commit === null || gitComparisonSchema.safeParse(gitPageComparison(result)).success ? result : null
  }
  if (page.kind === 'subagent-overview') return { kind: page.kind }
  if (page.kind === 'compaction' && typeof page.index === 'number'
    && Number.isSafeInteger(page.index) && page.index > 0) {
    return { kind: page.kind, index: page.index }
  }
  if (page.kind === 'subagent-transcript' && typeof page.subagentId === 'string') {
    return { kind: page.kind, subagentId: page.subagentId }
  }
  if (
    page.kind === 'file'
    && typeof page.path === 'string'
    && typeof page.name === 'string'
  ) {
    const source = parseFileSource(page.source)
    const ssh = sshServerViewSchema.optional().safeParse(page.ssh)
    if (!ssh.success) return null
    if (page.wrap !== undefined && typeof page.wrap !== 'boolean') return null
    if (page.previewMode !== undefined && page.previewMode !== 'preview' && page.previewMode !== 'code') return null
    return source ? { kind: page.kind, path: page.path, name: page.name, source, ...(ssh.data && { ssh: ssh.data }), ...(page.wrap === undefined ? {} : { wrap: page.wrap }), ...(page.previewMode === undefined ? {} : { previewMode: page.previewMode }) } : null
  }
  return null
}

function parseFileSource(value: unknown): RightPanelFileSource | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  if (source.kind === 'current') return { kind: source.kind }
  if (
    source.kind === 'snapshot'
    && typeof source.toolUseId === 'string'
    && isFilePreviewToolName(source.toolName)
  ) {
    return {
      kind: source.kind,
      toolUseId: source.toolUseId,
      toolName: source.toolName,
    }
  }
  return null
}

function stateValue(state: StoredRightPanelState): RightPanelSessionState {
  return {
    ...(state.serverKey ? { serverKey: state.serverKey } : {}),
    open: state.open,
    inspectorView: state.inspectorView,
    tabs: state.tabs,
    activeTabId: state.activeTabId,
  }
}

function assertNever(value: never): never {
  throw new Error(`未知的右侧栏页面：${JSON.stringify(value)}`)
}

export function isFilePreviewToolName(value: unknown): value is FilePreviewToolName {
  return value === 'WriteFile'
    || value === 'EditFile'
}
