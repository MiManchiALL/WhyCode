import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  activeRightPanelPage,
  defaultGitPage,
  browserReferencePage,
  closeRightPanelTab,
  closeBrowserTabs,
  canAddRightPanelTab,
  MAX_RIGHT_PANEL_TABS,
  openRightPanelPage,
  registerBrowserPage,
  moveRightPanelTab,
  RightPanelSessionStore,
  rightPanelSessionKey,
  rightPanelTabId,
  selectRightPanelTab,
  updateRightPanelPage,
  type RightPanelPage,
  type RightPanelSessionState,
} from './right-panel-state.ts'

class MemoryStorage {
  readonly values = new Map<string, string>()
  getItem(key: string): string | null {
    return this.values.get(key) ?? null
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value)
  }
}

const emptyState = (): RightPanelSessionState => ({
  open: false,
  tabs: [],
  activeTabId: null,
  inspectorView: 'plan',
})

function snapshotPage(
  path: string,
  toolUseId: string,
  toolName: 'WriteFile' | 'EditFile' = 'EditFile',
): Extract<RightPanelPage, { kind: 'file' }> {
  return {
    kind: 'file',
    path,
    name: path.replaceAll('\\', '/').split('/').at(-1) ?? path,
    source: { kind: 'snapshot', toolUseId, toolName },
  }
}

describe('右侧栏会话配置', () => {
  it('从 A 打开 B 的交付文件和链接，回到 A 保留文件树，移除后不跳转到同名新成员', () => {
    const store = new RightPanelSessionStore(null)
    const first = { mode: 'ssh' as const, label: 'a', target: 'host-a', home: '/home/test', workingDirectory: '/project' }
    const ssh = { label: 'b', target: 'host-b', home: '/home/test', workingDirectory: '/project', scratchId: crypto.randomUUID() }
    const workspace = { ...first, additional: [ssh] }
    const tree = { kind: 'workspace' as const, expanded: ['src'] }
    const file = { kind: 'file' as const, path: '/project/README.md', name: 'README.md', source: { kind: 'current' as const } }
    let state = openRightPanelPage(emptyState(), tree)
    state = store.selectServer('a', state, workspace, { ssh, page: file })
    assert.equal(state.serverKey, ssh.scratchId)
    assert.deepEqual(activeRightPanelPage(state), { ...file, ssh })
    assert.equal(store.hasWorkspaceTab('a'), true)
    assert.equal(store.hasWorkspaceTab('a', ssh.scratchId), false)
    const linked = { ...file, name: 'notes.md', path: '/project/notes.md' }
    state = store.selectServer('a', state, workspace, { ssh, page: linked })
    assert.deepEqual(activeRightPanelPage(state), { ...linked, ssh })
    const directory = { ...tree, directory: 'docs', expanded: [] }
    state = store.selectServer('a', state, workspace, { ssh, page: directory })
    assert.equal(state.serverKey, ssh.scratchId)
    assert.deepEqual(activeRightPanelPage(state), directory)
    state = store.selectServer('a', state, workspace, 'initial')
    assert.deepEqual(activeRightPanelPage(state), tree)
    const changed = { ...first, additional: [{ ...ssh, scratchId: crypto.randomUUID() }] }
    state = store.selectServer('a', state, changed)
    assert.throws(() => store.selectServer('a', state, changed, { ssh, page: file }), /已从会话移除/)
    assert.deepEqual(store.get('a'), state)
  })

  it('切换前为后台终端留位，达到上限先释放可关闭的标签，不会丢失终端或网页', () => {
    const store = new RightPanelSessionStore(null)
    const first = { mode: 'ssh' as const, label: 'a', target: 'host-a', home: '/home/test', workingDirectory: '/project' }
    const second = { label: 'b', target: 'host-b', home: '/home/test', workingDirectory: '/project', scratchId: crypto.randomUUID() }
    const workspace = { ...first, additional: [second] }
    const terminal = { kind: 'terminal' as const, terminal: { id: 'a', title: '终端', cwd: '/project' } }
    let state = store.selectServer('a', openRightPanelPage(emptyState(), terminal), workspace, second.scratchId)
    assert.equal(store.reservedServerTabs('a'), 1)
    for (let i = 0; i < MAX_RIGHT_PANEL_TABS; i++) {
      state = openRightPanelPage(state, { kind: 'browser', id: String(i), url: 'about:blank', title: '' })
    }
    store.set('a', state)
    assert.throws(() => store.selectServer('a', state, workspace, 'initial'), /标签页已满/)
    assert.deepEqual(store.get('a'), state)
    state = openRightPanelPage(closeRightPanelTab(state, 'browser:0'), { kind: 'compaction', index: 0 })
    state = store.selectServer('a', state, workspace, 'initial')
    assert.equal(state.tabs.length, MAX_RIGHT_PANEL_TABS)
    assert.deepEqual(activeRightPanelPage(state), terminal)
    assert.equal(state.tabs.filter(tab => tab.page.kind === 'browser').length, MAX_RIGHT_PANEL_TABS - 1)
  })

  it('远端文件导航到普通网站后，更新标签时清除成员归属，保留待处理引用', () => {
    const ssh = { label: 'b', workingDirectory: '/project', scratchId: crypto.randomUUID() }
    const page = { kind: 'browser' as const, id: 'x', url: 'file:///project/x', title: '', ssh, workspaceFile: true,
      referenceRequest: { kind: 'new' as const } }
    const web = { kind: 'browser' as const, id: 'x', url: 'https://example.com/', title: 'Example' }
    const state = registerBrowserPage(openRightPanelPage(emptyState(), page), web)
    assert.deepEqual(activeRightPanelPage(state), { ...web, referenceRequest: page.referenceRequest })
  })

  it('服务器分别保留文件树、Git、同名文件和终端，普通网页与计划视图跨服务器共享', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    const first = { mode: 'ssh' as const, label: 'a', target: 'host-a', home: '/home/test', workingDirectory: '/project' }
    const second = { label: 'b', target: 'host-b', home: '/home/test', workingDirectory: '/project', scratchId: crypto.randomUUID() }
    const workspace = { ...first, additional: [second] }
    const page = { kind: 'browser' as const, id: 'shared', url: 'https://example.com/', title: 'Example' }
    let state = openRightPanelPage(emptyState(), page)
    state = openRightPanelPage(state, { kind: 'workspace', expanded: ['src'] })
    state = openRightPanelPage(state, { kind: 'terminal', terminal: { id: 'server-a', title: '终端', cwd: '/project' } })
    state = openRightPanelPage(state, snapshotPage('/project/index.ts', 'write-a'))
    state = store.selectServer('runtime:a', { ...state, open: false, inspectorView: 'skills' }, workspace, second.scratchId)
    assert.equal(state.open, false)
    assert.equal(state.inspectorView, 'skills')
    assert.deepEqual(state.tabs.map(tab => tab.page), [page])
    state = openRightPanelPage(state, { ...defaultGitPage(), baseRef: 'origin/main' })
    state = openRightPanelPage(state, snapshotPage('/project/index.ts', 'write-b'))
    store.set('runtime:a', state)
    store.move('runtime:a', 'a')
    store.removeTerminal('server-a')
    const restored = new RightPanelSessionStore(storage)
    restored.prune(new Set(['a']))
    state = restored.get('a')
    assert.equal(state.serverKey, second.scratchId)
    assert.deepEqual(activeRightPanelPage(state), snapshotPage('/project/index.ts', 'write-b'))
    state = restored.selectServer('a', state, workspace, 'initial')
    assert.deepEqual(state.tabs.map(tab => tab.page), [page, { kind: 'workspace', expanded: ['src'] }, snapshotPage('/project/index.ts', 'write-a')])
    assert.deepEqual(activeRightPanelPage(state), snapshotPage('/project/index.ts', 'write-a'))
    state = restored.selectServer('a', state, { mode: 'ssh', ...second })
    assert.deepEqual(state.tabs.map(tab => tab.page), [page, { ...defaultGitPage(), baseRef: 'origin/main' }, snapshotPage('/project/index.ts', 'write-b')])
    assert.throws(() => restored.selectServer('a', state, { mode: 'ssh', ...second }, 'initial'), /移除/)
    restored.delete('a')
    assert.equal([...storage.values.values()].join(), '[]')
  })

  it('移除服务器时关闭从其它视图打开的实时文件和网页，保留历史快照与普通网页', () => {
    const store = new RightPanelSessionStore(null)
    const first = { mode: 'ssh' as const, label: 'a', target: 'host-a', home: '/home/test', workingDirectory: '/project' }
    const ssh = { label: 'b', workingDirectory: '/project', scratchId: crypto.randomUUID() }
    const web = { kind: 'browser' as const, id: 'web', url: 'https://example.com/', title: 'Example' }
    const snapshot = { ...snapshotPage('/project/a', 'previous'), ssh }
    let state = openRightPanelPage(emptyState(), web)
    state = openRightPanelPage(state, snapshot)
    state = openRightPanelPage(state, { ...web, id: 'preview', url: 'file:///project/a.html', workspaceFile: true, ssh })
    state = openRightPanelPage(state, { ...snapshot, path: '/project/b', source: { kind: 'current' } })
    state = store.selectServer('a', state, first)
    assert.deepEqual(state.tabs.map(tab => tab.page), [web, snapshot])
    assert.deepEqual(activeRightPanelPage(store.get('a')), snapshot)
  })

  it('切入会话刷新淘汰顺序，预览不影响顺序，两者都不写盘', (t) => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    const state = { ...emptyState(), open: true }
    for (let i = 0; i < 200; i++) store.set(String(i), state)
    const writes = t.mock.method(storage, 'setItem')
    assert.ok(store.activate('0').open)
    assert.ok(store.get('1').open)
    assert.equal(writes.mock.callCount(), 0)
    store.set('200', state)
    const restored = new RightPanelSessionStore(storage)
    assert.ok(restored.get('0').open)
    assert.equal(restored.get('1').open, false)
    assert.ok(restored.get('200').open)
  })

  it('后台弹窗自行关闭后只从所属会话移除该标签', () => {
    const storage = new MemoryStorage(), store = new RightPanelSessionStore(storage)
    const parent = { kind: 'browser' as const, id: 'main', url: 'https://example.test/', title: '' }
    const state = registerBrowserPage(emptyState(), parent)
    store.set('background', registerBrowserPage(state, { ...parent, id: 'popup' }))
    store.set('other', registerBrowserPage(emptyState(), { ...parent, id: 'different' }))
    store.removeBrowserTab('browser:popup')
    const restored = new RightPanelSessionStore(storage)
    assert.equal(restored.get('background').activeTabId, 'browser:main')
    assert.equal(restored.get('background').tabs.length, 1)
    assert.equal(restored.get('other').activeTabId, 'browser:different')
  })

  it('未查看的网页仍保存到会话，新页独立选择，标题更新不改变选择', () => {
    const storage = new MemoryStorage(), store = new RightPanelSessionStore(storage)
    const first = { kind: 'browser' as const, id: 'first', url: 'https://example.test/', title: 'First' }
    let state = registerBrowserPage(emptyState(), first)
    state = registerBrowserPage(state, { ...first, id: 'second', title: 'Second' })
    const selected = state.activeTabId
    assert.equal(state.open, false)
    assert.equal(selected, 'browser:second')
    state = updateRightPanelPage(state, { ...first, referenceRequest: { kind: 'new' } })
    state = registerBrowserPage(state, { ...first, title: 'Updated' })
    assert.equal(state.activeTabId, selected)
    assert.equal(state.tabs[0]?.page.kind === 'browser' && state.tabs[0].page.referenceRequest?.kind, 'new')
    assert.equal(registerBrowserPage(state, { ...first, title: 'Updated' }), state, '相同投影不反复保存')
    store.set('unviewed', state)
    const restored = new RightPanelSessionStore(storage).get('unviewed')
    assert.equal(restored.tabs.length, 2)
    assert.equal(restored.open, false)
    assert.equal(restored.activeTabId, selected)
    assert.equal(restored.tabs[0]?.page.kind === 'browser' && restored.tabs[0].page.title, 'Updated')
  })
  it('同一会话的多次压缩复用摘要标签，不同会话独立保存选择', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    let state = openRightPanelPage(emptyState(), { kind: 'compaction', index: 1 })
    state = openRightPanelPage(state, { kind: 'compaction', index: 3 })
    assert.equal(state.tabs.length, 1)
    assert.deepEqual(activeRightPanelPage(state), { kind: 'compaction', index: 3 })
    store.set('session-a', state)
    store.set('session-b', openRightPanelPage(emptyState(), { kind: 'compaction', index: 2 }))
    const restored = new RightPanelSessionStore(storage)
    assert.deepEqual(activeRightPanelPage(restored.get('session-a')), { kind: 'compaction', index: 3 })
    assert.deepEqual(activeRightPanelPage(restored.get('session-b')), { kind: 'compaction', index: 2 })
  })
  it('Git 比较和文件选择随会话保存，独立于本轮改动且不持久化正文', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    const git: RightPanelPage = { ...defaultGitPage(), baseRef: 'refs/remotes/origin/main', mode: 'commit',
      commit: 'a'.repeat(40), selectedPath: 'src/中文.ts', expandedPaths: ['src/中文.ts'] }
    let state = openRightPanelPage(emptyState(), git)
    state = openRightPanelPage(state, { kind: 'changes', checkpointIds: ['checkpoint'], expandedPaths: [], selectedPath: null })
    store.set('session-a', state)
    store.set('session-b', openRightPanelPage(emptyState(), defaultGitPage()))
    const restored = new RightPanelSessionStore(storage)
    assert.deepEqual(restored.get('session-a').tabs.find(tab => tab.id === 'git')?.page, git)
    assert.equal(restored.get('session-a').tabs.length, 2)
    assert.equal(restored.get('session-b').tabs.length, 1)
    assert.deepEqual(restored.get('session-b').tabs[0]?.page, defaultGitPage())
    restored.delete('session-a')
    assert.equal(new RightPanelSessionStore(storage).get('session-a').tabs.length, 0)
  })
  it('同一路径再次引用复用已打开的浏览器及其位置，满标签时也不新建', () => {
    const file = { kind: 'browser' as const, id: 'svg', url: 'file:///C:/Project/sample%20one.svg#detail', title: 'Sample' }
    let state = openRightPanelPage(emptyState(), file)
    for (let i = 1; i < MAX_RIGHT_PANEL_TABS; i++) state = openRightPanelPage(state, { kind: 'browser', id: String(i), url: 'about:blank', title: '' })
    const selected = browserReferencePage(state, 'file:///c:/project/SAMPLE%20ONE.svg', true, { kind: 'new' })
    assert.deepEqual(selected, { ...file, referenceRequest: { kind: 'new' } })
    state = openRightPanelPage(state, selected)
    assert.equal(state.activeTabId, 'browser:svg')
    assert.equal(state.tabs.length, MAX_RIGHT_PANEL_TABS)
  })
  it('SSH 会话引用文件时不会复用同名本机网页，远端路径仍区分大小写', () => {
    const local = { kind: 'browser' as const, id: 'local', url: 'file:///home/project/index.html', title: '' }
    const remote = { ...local, id: 'remote', workspaceFile: true }
    const state = openRightPanelPage(openRightPanelPage(emptyState(), local), remote)
    const request = { kind: 'new' as const }
    assert.equal(browserReferencePage(state, local.url, false, request, undefined, true).id, 'local')
    assert.equal(browserReferencePage(state, local.url, true, request, undefined, true).id, 'remote')
    const first = { label: 'rank0', workingDirectory: '/home/project' }
    const second = { ...first, label: 'rank1', scratchId: crypto.randomUUID() }
    const firstPage = browserReferencePage(state, local.url, true, request, undefined, true, first)
    const withFirst = openRightPanelPage(state, firstPage)
    const other = browserReferencePage(withFirst, local.url, true, request, firstPage.id, true, second)
    assert.deepEqual(other.ssh, second)
    assert.notEqual(other.id, firstPage.id)
    assert.equal(browserReferencePage(withFirst, local.url, true, request, undefined, true, first).id, firstPage.id)
    assert.notEqual(browserReferencePage(state, 'file:///home/Project/index.html', true, request, undefined, true).id, 'remote')
  })
  it('重新编辑优先原浏览器，页面关闭后按网址重开，临时页面不从省略正文重建', () => {
    const first = { kind: 'browser' as const, id: 'first', url: 'https://example.test/', title: '' }
    const second = { ...first, id: 'second' }
    let state = openRightPanelPage(openRightPanelPage(emptyState(), first), second)
    const request = { kind: 'edit' as const, draftId: 'draft' }
    assert.equal(browserReferencePage(state, first.url, false, request, second.id).id, second.id)
    state = closeRightPanelTab(closeRightPanelTab(state, 'browser:first'), 'browser:second')
    const reopened = browserReferencePage(state, first.url, false, request, second.id)
    assert.equal(reopened.url, first.url)
    assert.deepEqual(reopened.referenceRequest, request)
    assert.notEqual(reopened.id, second.id)
    assert.throws(() => browserReferencePage(state, 'data:text/html,[页面内容省略]', false, request, 'data'), /临时页面已关闭/u)
    state = openRightPanelPage(state, { ...first, id: 'data', url: 'data:text/html,<p>test</p>' })
    assert.equal(browserReferencePage(state, 'data:text/html,[页面内容省略]', false, request, 'data').url, 'data:text/html,<p>test</p>')
  })
  it('重新编辑弹出页引用只回到原标签，关闭后不误选另一个 about:blank', () => {
    const page = { kind: 'browser' as const, id: 'preview', url: 'about:blank', title: 'Inline' }
    const request = { kind: 'edit' as const, draftId: 'draft' }
    const state = openRightPanelPage(openRightPanelPage(emptyState(), { ...page, id: 'other' }), page)
    assert.equal(browserReferencePage(state, page.url, false, request, page.id).id, page.id)
    const closed = closeRightPanelTab(state, 'browser:preview')
    assert.throws(() => browserReferencePage(closed, page.url, false, request, page.id), /临时页面已关闭/u)
    assert.throws(() => browserReferencePage(state, page.url, false, request), /临时页面已关闭/u)
  })
  it('工作区网页保留远端文件作用域，重启不重新开启一次性的引用模式', () => {
    const storage = new MemoryStorage()
    const page = { kind: 'browser' as const, id: 'remote', url: 'file:///home/project/index.html', title: 'Remote',
      workspaceFile: true, referenceRequest: { kind: 'new' as const } }
    const store = new RightPanelSessionStore(storage)
    store.set('conversation', openRightPanelPage(emptyState(), page))
    assert.deepEqual((store.get('conversation').tabs[0]?.page as typeof page).referenceRequest, { kind: 'new' })
    const restored = new RightPanelSessionStore(storage).get('conversation').tabs[0]!.page
    assert.ok(restored.kind === 'browser')
    assert.equal(restored.workspaceFile, true)
    assert.equal(restored.referenceRequest, undefined)
  })
  it('全部清理关闭当前与后台会话的浏览器标签，保留其它面板与阅读位置', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    const file = snapshotPage('E:/index.html', 'tool')
    let state = openRightPanelPage(emptyState(), file)
    for (const id of ['a', 'b']) state = openRightPanelPage(state, { kind: 'browser', id, url: `https://${id}.test/`, title: id })
    state = selectRightPanelTab(state, rightPanelTabId(file))
    store.set('current', state)
    store.set('background', selectRightPanelTab(state, 'browser:b'))
    store.set('only-browser', openRightPanelPage(emptyState(), { kind: 'browser', id: 'c', url: 'data:text/html,private', title: '' }))
    const closed = closeBrowserTabs(state)
    assert.deepEqual(closed.tabs, [{ id: rightPanelTabId(file), page: file }])
    assert.equal(closed.activeTabId, state.activeTabId)
    assert.equal(updateRightPanelPage(closed, state.tabs[1]!.page), closed)
    store.removeBrowserTabs()
    const restored = new RightPanelSessionStore(storage)
    for (const key of ['current', 'background']) assert.deepEqual(restored.get(key), closed)
    assert.deepEqual(restored.get('only-browser').tabs, [])
    assert.equal(restored.get('only-browser').activeTabId, null)
    assert.equal([...storage.values.values()].some(value => value.includes('https://')), false)
  })
  it('浏览器标签独立保存网址，后台标题变化不抢焦点，已关闭标签不会被迟到更新恢复', () => {
    const first = { kind: 'browser' as const, id: 'a', url: 'https://example.com/', title: 'Example' }
    const second = { kind: 'browser' as const, id: 'b', url: 'http://localhost:3000/', title: 'Game' }
    let state = openRightPanelPage(openRightPanelPage(emptyState(), first), second)
    state = updateRightPanelPage(state, { ...first, title: 'Updated' })
    assert.equal(state.activeTabId, 'browser:b')
    const storage = new MemoryStorage()
    new RightPanelSessionStore(storage).set('conversation', state)
    assert.deepEqual(new RightPanelSessionStore(storage).get('conversation'), state)
    state = closeRightPanelTab(state, 'browser:a')
    assert.equal(updateRightPanelPage(state, first), state)
  })
  it('网址和标题投影保留待处理引用，消费后不会被迟到投影重新写回', () => {
    const page = { kind: 'browser' as const, id: 'reference', url: 'https://example.com/', title: '' }
    const request = { kind: 'new' as const }
    let state = openRightPanelPage(emptyState(), { ...page, referenceRequest: request, workspaceFile: true })
    state = updateRightPanelPage(state, { ...page, title: 'Ready', workspaceFile: undefined })
    assert.deepEqual(state.tabs[0]!.page, { ...page, title: 'Ready', referenceRequest: request, workspaceFile: undefined })
    state = updateRightPanelPage(state, { ...page, referenceRequest: undefined })
    state = updateRightPanelPage(state, { ...page, title: 'Later title' })
    assert.deepEqual(state.tabs[0]!.page, { ...page, title: 'Later title', referenceRequest: undefined })
  })
  it('标签上限不会自动淘汰仍有网页状态的浏览器，关闭后可继续新建', () => {
    let state = emptyState()
    for (let i = 0; i < MAX_RIGHT_PANEL_TABS; i++) state = openRightPanelPage(state, { kind: 'browser', id: String(i), url: 'about:blank', title: '' })
    assert.equal(canAddRightPanelTab(state), false)
    const file = { kind: 'file' as const, path: '/note.txt', name: 'note.txt', source: { kind: 'current' as const } }
    assert.equal(openRightPanelPage(state, file), state)
    state = closeRightPanelTab(state, 'browser:0')
    assert.equal(canAddRightPanelTab(state), true)
    assert.equal(openRightPanelPage(state, file).tabs.length, MAX_RIGHT_PANEL_TABS)
  })
  it('data 临时页保留进程内切换状态，磁盘只恢复普通网址与本机文件', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    const local = { kind: 'browser' as const, id: 'file', url: 'file:///C:/demo/index.html', title: 'Local' }
    const inline = { kind: 'browser' as const, id: 'data', url: 'data:text/html,<h1>Temporary</h1>', title: 'Inline' }
    const state = openRightPanelPage(openRightPanelPage(emptyState(), local), inline)
    store.set('conversation', state)
    assert.deepEqual(store.get('conversation'), state)
    assert.equal([...storage.values.values()].some(value => value.includes('Temporary')), false)
    const restored = new RightPanelSessionStore(storage).get('conversation')
    assert.deepEqual(restored.tabs.map(tab => tab.page), [local])
    assert.equal(restored.activeTabId, 'browser:file')
  })
  it('改动卡片与逐文件入口复用一个标签，打开当前文件后能保留并返回原差异列表', () => {
    const overview: Extract<RightPanelPage, { kind: 'changes' }> = {
      kind: 'changes', checkpointIds: ['checkpoint-a', 'checkpoint-b'],
      expandedPaths: [], selectedPath: null,
    }
    let state = openRightPanelPage(emptyState(), overview)
    const changesId = state.activeTabId
    const selected = { ...overview, expandedPaths: ['C:/repo/app.ts'], selectedPath: 'C:/repo/app.ts' }
    state = openRightPanelPage(state, selected)
    assert.equal(state.tabs.length, 1)
    assert.equal(state.activeTabId, changesId)
    for (const path of ['C:/repo/app.ts', 'c:\\REPO\\APP.ts']) {
      state = openRightPanelPage(state, { kind: 'file', path, name: 'app.ts', source: { kind: 'current' }, previewMode: 'code' })
    }
    assert.equal(state.tabs.length, 2)
    state = selectRightPanelTab(state, changesId!)
    assert.deepEqual(activeRightPanelPage(state), selected)
    const storage = new MemoryStorage()
    new RightPanelSessionStore(storage).set('session-a', state)
    assert.deepEqual(new RightPanelSessionStore(storage).get('session-a'), state)
    state = openRightPanelPage(state, overview)
    assert.deepEqual(activeRightPanelPage(state), overview)
    state = openRightPanelPage(state, { ...overview, checkpointIds: ['next-turn'] })
    assert.equal(state.tabs.length, 2)
    assert.equal(state.activeTabId, changesId)
  })

  it('排序只改变目标会话的顺序，保持活动内容与页面设置，关闭时按新顺序选择邻居', () => {
    let state = emptyState()
    for (const name of ['a.md', 'b.html', 'c.ts']) {
      state = openRightPanelPage(state, { kind: 'file', path: `E:/${name}`, name, source: { kind: 'current' }, wrap: true, previewMode: 'code' })
    }
    const [first, second, third] = state.tabs
    const reordered = moveRightPanelTab(state, third!.id, first!.id)
    assert.deepEqual(reordered.tabs, [third, first, second])
    assert.equal(activeRightPanelPage(reordered), activeRightPanelPage(state))
    assert.equal(moveRightPanelTab(reordered, 'missing', first!.id), reordered)
    assert.equal(moveRightPanelTab(reordered, first!.id, first!.id), reordered)
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    store.set('session-a', reordered)
    store.set('session-b', state)
    const restored = new RightPanelSessionStore(storage)
    assert.deepEqual(restored.get('session-a'), reordered)
    assert.deepEqual(restored.get('session-b'), state)
    assert.equal(closeRightPanelTab(reordered, third!.id).activeTabId, first!.id)
  })
  it('独立保存每个会话的任务面板选择，空侧栏也保留；删除会话时清理', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    store.set('runtime:draft', { ...emptyState(), inspectorView: 'skills' })
    store.move('runtime:draft', 'session-a')
    store.set('session-b', emptyState())
    const restored = new RightPanelSessionStore(storage)
    assert.equal(restored.get('session-a').inspectorView, 'skills')
    assert.equal(restored.get('session-b').inspectorView, 'plan')
    const withTab = openRightPanelPage(restored.get('session-a'), { kind: 'subagent-overview' })
    assert.equal(closeRightPanelTab(withTab, withTab.activeTabId!).inspectorView, 'skills')
    restored.delete('session-a')
    assert.deepEqual(new RightPanelSessionStore(storage).get('session-a'), emptyState())
  })

  it('按会话保存通用多标签描述并在重建后恢复', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    let fileState = openRightPanelPage(emptyState(), snapshotPage(
      'C:\\repo\\src\\app.ts',
      'tool-1',
    ))
    fileState = openRightPanelPage(fileState, snapshotPage(
      'C:\\repo\\src\\other.ts',
      'tool-2',
      'WriteFile',
    ))
    store.set('session-a', fileState)
    store.set('session-b', openRightPanelPage(emptyState(), {
      kind: 'subagent-transcript',
      subagentId: 'agent-1',
    }))

    const restored = new RightPanelSessionStore(storage)
    assert.equal(restored.get('session-a').tabs.length, 2)
    assert.deepEqual(activeRightPanelPage(restored.get('session-a')), snapshotPage(
      'C:\\repo\\src\\other.ts',
      'tool-2',
      'WriteFile',
    ))
    assert.deepEqual(activeRightPanelPage(restored.get('session-b')), {
      kind: 'subagent-transcript',
      subagentId: 'agent-1',
    })
  })

  it('同一路径的历史版本与当前文件共享标签，不同路径并列', () => {
    let state = openRightPanelPage(emptyState(), snapshotPage(
      'C:\\Repo\\app.ts',
      'tool-1',
      'WriteFile',
    ))
    state = openRightPanelPage(state, snapshotPage('c:\\repo\\APP.ts', 'tool-2'))
    assert.equal(state.tabs.length, 1)
    assert.deepEqual(activeRightPanelPage(state), snapshotPage('c:\\repo\\APP.ts', 'tool-2'))

    state = openRightPanelPage(state, {
      kind: 'file',
      path: 'C:\\Repo\\app.ts',
      name: 'app.ts',
      source: { kind: 'current' },
    })
    assert.equal(state.tabs.length, 1)
    assert.equal((activeRightPanelPage(state) as { source: { kind: string } }).source.kind, 'current')

    state = openRightPanelPage(state, snapshotPage('C:\\Repo\\other.ts', 'tool-3'))
    assert.equal(state.tabs.length, 2)
  })

  it('子代理总览和详情共用一个可扩展页面标签', () => {
    let state = openRightPanelPage(emptyState(), { kind: 'subagent-overview' })
    state = openRightPanelPage(state, {
      kind: 'subagent-transcript',
      subagentId: 'agent-1',
    })
    assert.equal(state.tabs.length, 1)
    assert.deepEqual(activeRightPanelPage(state), {
      kind: 'subagent-transcript',
      subagentId: 'agent-1',
    })
  })

  it('切换与关闭标签不会丢失其它页面', () => {
    let state = openRightPanelPage(emptyState(), snapshotPage('C:\\repo\\a.ts', 'tool-a'))
    state = openRightPanelPage(state, snapshotPage('C:\\repo\\b.ts', 'tool-b'))
    const firstId = rightPanelTabId(snapshotPage('C:\\repo\\a.ts', 'ignored'))
    state = selectRightPanelTab(state, firstId)
    assert.equal((activeRightPanelPage(state) as { name: string }).name, 'a.ts')
    state = closeRightPanelTab(state, firstId)
    assert.equal(state.tabs.length, 1)
    assert.equal((activeRightPanelPage(state) as { name: string }).name, 'b.ts')
  })

  it('标签达到上限时只淘汰一个非当前轻量描述符', () => {
    let state = emptyState()
    for (let index = 0; index < MAX_RIGHT_PANEL_TABS; index++) {
      state = openRightPanelPage(state, snapshotPage(`C:\\repo\\${index}.ts`, `tool-${index}`))
    }
    const activeBefore = state.activeTabId
    state = openRightPanelPage(state, snapshotPage('C:\\repo\\next.ts', 'tool-next'))
    assert.equal(state.tabs.length, MAX_RIGHT_PANEL_TABS)
    assert.ok(state.tabs.some((tab) => tab.id === activeBefore))
    assert.equal((activeRightPanelPage(state) as { name: string }).name, 'next.ts')
  })

  it('草稿运行时物化为会话时转移配置且删除后回到默认值', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    const state = openRightPanelPage(emptyState(), { kind: 'subagent-overview' })
    store.set('runtime:draft', state)

    store.move('runtime:draft', 'session-a')
    assert.deepEqual(new RightPanelSessionStore(storage).get('session-a'), state)
    assert.deepEqual(store.get('runtime:draft'), emptyState())
    store.delete('session-a')
    assert.deepEqual(store.get('session-a'), emptyState())
  })

  it('侧栏收起后仍保留标签，下一次展开与重启不会丢失页面类型', () => {
    const storage = new MemoryStorage()
    const opened = openRightPanelPage(emptyState(), { kind: 'subagent-overview' })
    const state = { ...opened, open: false }
    new RightPanelSessionStore(storage).set('session-a', state)
    assert.deepEqual(new RightPanelSessionStore(storage).get('session-a'), state)
  })

  it('会话键在会话落盘前使用运行时身份', () => {
    assert.equal(rightPanelSessionKey('runtime-a', null), 'runtime:runtime-a')
    assert.equal(rightPanelSessionKey('runtime-a', 'session-a'), 'session-a')
  })

  it('终端并列保留但不持久化；描述符淘汰与会话切换不能关闭终端', () => {
    const storage = new MemoryStorage()
    const store = new RightPanelSessionStore(storage)
    let state = emptyState()
    for (const id of ['a', 'b']) state = openRightPanelPage(state, {
      kind: 'terminal', terminal: { id, title: `终端 ${id}`, cwd: 'E:\\project' },
    })
    for (let index = 0; index < MAX_RIGHT_PANEL_TABS; index++) {
      state = openRightPanelPage(state, snapshotPage(`E:\\${index}.ts`, `tool-${index}`))
    }
    assert.equal(state.tabs.length, MAX_RIGHT_PANEL_TABS)
    assert.deepEqual(state.tabs.filter((tab) => tab.page.kind === 'terminal').map((tab) => tab.id), ['terminal:a', 'terminal:b'])
    state = selectRightPanelTab(state, 'terminal:b')
    store.set('session-a', state)
    assert.deepEqual(store.get('session-a'), state)
    const disk = new RightPanelSessionStore(storage).get('session-a')
    assert.equal(disk.tabs.some((tab) => tab.page.kind === 'terminal'), false)
    assert.equal(activeRightPanelPage(disk)?.kind, 'file')
    assert.equal([...storage.values.values()].some((value) => value.includes('terminal')), false)
    for (let index = 0; index < 205; index++) {
      store.set(`other-${index}`, openRightPanelPage(emptyState(), { kind: 'subagent-overview' }))
    }
    assert.equal(store.get('session-a').tabs.filter((tab) => tab.page.kind === 'terminal').length, 2)
    store.removeTerminal('b')
    assert.equal(store.get('session-a').tabs.some((tab) => tab.id === 'terminal:b'), false)
    assert.equal(store.get('session-a').tabs.some((tab) => tab.id === 'terminal:a'), true)
  })
})

it('目录展开与文件显示偏好按会话保存，打开同一文件保留偏好', () => {
  const storage = new MemoryStorage()
  const store = new RightPanelSessionStore(storage)
  let state = openRightPanelPage(emptyState(), { kind: 'workspace', expanded: ['src', 'src/main'] })
  const page = { kind: 'file', path: 'C:/repo/index.html', name: 'index.html', source: { kind: 'current' } } as const
  state = openRightPanelPage(state, { ...page, wrap: false, previewMode: 'code' })
  state = openRightPanelPage(state, page)
  assert.deepEqual(activeRightPanelPage(state), { ...page, wrap: false, previewMode: 'code' })
  store.set('a', state)
  const restored = new RightPanelSessionStore(storage)
  assert.deepEqual(restored.get('a'), state)
  assert.deepEqual(restored.get('b'), emptyState())
  assert.deepEqual(restored.get('a').tabs[0]?.page, { kind: 'workspace', expanded: ['src', 'src/main'] })
})

it('目录链接复用目录标签，重开同一目录保留展开项，也能从当前工作路径返回根目录', () => {
  const folder = { kind: 'workspace' as const, directory: 'src/ui', expanded: [] }
  let state = openRightPanelPage(emptyState(), folder)
  const expanded = { ...folder, expanded: ['src/ui/components'] }
  state = updateRightPanelPage(state, expanded)
  state = openRightPanelPage(state, folder)
  const storage = new MemoryStorage()
  new RightPanelSessionStore(storage).set('session', state)
  assert.deepEqual(activeRightPanelPage(new RightPanelSessionStore(storage).get('session')), expanded)
  state = openRightPanelPage(state, { kind: 'workspace', expanded: [] })
  assert.equal(state.tabs.length, 1)
  assert.deepEqual(activeRightPanelPage(state), { kind: 'workspace', expanded: [] })
})

it('工具与交付入口显式选择代码和预览，仍复用同一文件标签及换行偏好', () => {
  const page = { kind: 'file', path: 'C:/repo/index.html', name: 'index.html', source: { kind: 'current' } } as const
  let state = openRightPanelPage(emptyState(), { ...page, wrap: true, previewMode: 'preview' })
  state = openRightPanelPage(state, { ...page, previewMode: 'code', source: { kind: 'snapshot', toolUseId: 't', toolName: 'WriteFile' } })
  assert.equal(state.tabs.length, 1)
  const current = activeRightPanelPage(state)
  assert.ok(current?.kind === 'file')
  assert.equal(current.previewMode, 'code')
  state = openRightPanelPage(state, { ...page, previewMode: 'preview' })
  assert.deepEqual(activeRightPanelPage(state), { ...page, previewMode: 'preview', wrap: true })
  const target = { ...page, source: { kind: 'current' as const, location: { line: 24, endLine: 30 } }, previewMode: 'code' as const }
  state = openRightPanelPage(state, target)
  const storage = new MemoryStorage()
  new RightPanelSessionStore(storage).set('test', state)
  assert.deepEqual(activeRightPanelPage(state), { ...target, wrap: true })
  assert.deepEqual(activeRightPanelPage(new RightPanelSessionStore(storage).get('test')), { ...page, previewMode: 'code', wrap: true })
})

it('同一 Markdown 文件复用标签和换行偏好，重启不再执行章节跳转', () => {
  const page = { kind: 'file', path: '/guide.md', name: 'guide.md', source: { kind: 'current' } } as const
  let state = openRightPanelPage(emptyState(), { ...page, wrap: true, previewMode: 'code' })
  const target = { ...page, source: { kind: 'current', location: { anchor: '章节' } }, previewMode: 'preview' } as const
  state = openRightPanelPage(state, target)
  assert.equal(state.tabs.length, 1)
  assert.deepEqual(activeRightPanelPage(state), { ...target, wrap: true })
  const storage = new MemoryStorage()
  new RightPanelSessionStore(storage).set('test', state)
  assert.equal([...storage.values.values()].some(value => value.includes('章节')), false)
  assert.deepEqual(activeRightPanelPage(new RightPanelSessionStore(storage).get('test')), { ...page, previewMode: 'preview', wrap: true })
})
