import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import path from 'node:path'
import { access, readFile, writeFile } from 'node:fs/promises'
import { app, BrowserWindow, ipcMain } from 'electron'
import { registerSshIpc } from '../ssh/ipc.ts'
import { sshFixture } from '../ssh/ssh-test-fixture.ts'
import { SshWorkspaces } from '../ssh/workspaces.ts'
import { IPC } from '../../shared/ipc.ts'
import { checkSessionServers } from './ssh-session-servers.mjs'
import { checkSshBackgroundActions } from './ssh-background-actions.mjs'

const directory = process.env.WHYCODE_SESSION_VIEWS_DIR
app.setPath('userData', path.join(directory, 'profile'))

async function exerciseStorage() {
  const request = value => new Promise((resolve, reject) => {
    value.onsuccess = () => resolve(value.result)
    value.onerror = () => reject(value.error)
  })
  const state = { open: true, inspectorView: 'skills', tabs: [], activeTabId: null }
  const seed = async keys => {
    const views = new Views.SessionViews()
    for (const key of keys) {
      const file = new File([key], 'test.png', { type: 'image/png' })
      await views.drafts.save(key, { text: key.repeat(24), images: [{ kind: 'memory', id: 'image', name: file.name, file }],
        pdfs: [], skills: [], restoredInputIds: [], btwMode: null })
      views.panels.set(key.replace('draft:', 'runtime:'), state)
    }
    views.drafts.dispose()
  }
  await seed(['draft:current', 'draft:abandoned', 'unavailable', 'deleted', 'draft:registered', 'draft:unavailable', 'draft:early'])
  const db = await request(indexedDB.open('whycode-composer'))
  const images = () => db.transaction('images', 'readwrite').objectStore('images')
  await request(images().put(new File(['lost'], 'lost'), ['no-draft', 'orphan']))
  const snapshot = async () => ({
    drafts: await request(db.transaction('drafts').objectStore('drafts').getAllKeys()),
    images: await request(images().getAllKeys()),
    panels: JSON.parse(localStorage.getItem('whycode:right-panel-sessions:v1')).map(item => item.key).sort(),
  })
  const views = new Views.SessionViews()
  await views.loadDraft('resumed', 'early')
  const early = views.drafts.get('early')
  const beforeSidebar = [early?.text, await early?.images[0].file.text(), views.panels.get('early').open]
  await views.delete({ sessionId: 'early' })
  const sessions = ['unavailable', 'no-draft', 'registered'].map(sessionId => ({ sessionId }))
  await Promise.all([views.pruneOnStartup({ sessions, draftRuntimeId: 'current' }), views.loadDraft('resumed', 'registered')])
  const startup = await snapshot()
  const restoredInputs = []
  await views.loadDraft('unavailable', 'unavailable')
  for (const key of ['registered', 'unavailable']) {
    const input = views.drafts.get(key)
    restoredInputs.push([input?.text, await input?.images[0].file.text()])
  }
  await views.delete({ sessionId: 'registered' })
  await views.drafts.move('draft:current', 'draft:next')
  await views.delete({ runtimeId: 'current' })
  const replaced = await snapshot()
  views.panels.set('runtime:next', state)
  views.presentations.saveScroll('runtime:next', { scrollTop: 20, atBottom: false })
  await views.register('next', 'next')
  await views.pruneOnStartup({ sessions: [], draftRuntimeId: null })
  const registered = await snapshot()
  await views.drafts.load('next')
  const restored = views.drafts.get('next')
  const text = await restored.images[0].file.text()
  const scroll = views.presentations.get('next').scroll.scrollTop
  await request(images().put(new File(['extra'], 'extra'), ['next', 'orphan']))
  await views.delete({ sessionId: 'next' })
  const deleted = await snapshot()
  const dropped = !views.drafts.get('next') && !views.presentations.size && !views.panels.get('next').open
  views.drafts.dispose()
  await seed(['draft:late', 'draft:both', 'both'])
  const reloaded = new Views.SessionViews()
  const restoredInput = async id => {
    await reloaded.loadDraft('resumed-' + id, id)
    const input = reloaded.drafts.get(id)
    return [input?.text, await input?.images[0].file.text(), reloaded.panels.get(id).open]
  }
  const winner = await restoredInput('both')
  const beforeClear = await snapshot()
  await reloaded.drafts.delete('both')
  await reloaded.pruneOnStartup({ sessions: [{ sessionId: 'both' }], draftRuntimeId: 'late' })
  const late = await restoredInput('late')
  const reconciled = await snapshot()
  reloaded.drafts.dispose()
  await seed(['draft:in-flight'])
  const overlap = new Views.SessionViews()
  // 侧栏读取开始时仍是草稿，在活动快照确认登记之后才返回。
  await Promise.all([
    overlap.loadDraft('resumed', 'in-flight'),
    overlap.pruneOnStartup({ sessions: [], draftRuntimeId: 'in-flight' }),
  ])
  const concurrent = await snapshot()
  overlap.drafts.dispose()
  await seed(['draft:background'])
  const background = new Views.SessionViews()
  await background.pruneOnStartup({ sessions: [], draftRuntimeId: 'background' })
  // 后台首次发送完成后直接从侧栏删除，中间没有活动快照。
  await background.pruneOnStartup({ sessions: [{ sessionId: 'background' }], draftRuntimeId: null })
  const promoted = await snapshot()
  await background.delete({ sessionId: 'background' })
  const removed = await snapshot()
  background.drafts.dispose()
  db.close()
  return { beforeSidebar, startup, restoredInputs, replaced, registered, deleted, text, scroll, dropped,
    recovery: { winner, beforeClear, late, reconciled, concurrent, promoted, removed } }
}

async function checkSettings(win) {
  const run = (fn, ...args) => win.webContents.executeJavaScript(`(${fn})(${args.map(arg => JSON.stringify(arg)).join(',')})`)
  const setup = await run(async () => {
    const connection = { id: crypto.randomUUID(), name: '测试', username: 'fixture', host: 'example.test', port: 22,
      authentication: 'password', fingerprint: 'verified', status: 'connected' }
    const started = Promise.withResolvers()
    const firstList = Promise.withResolvers()
    let list = firstList.promise
    const name = crypto.randomUUID() + 'abc'
    const entries = [
      { name: crypto.randomUUID(), status: 'referenced', reason: '项目会话', files: 3, bytes: 9000 },
      { name: 'other', status: 'protected', reason: '无法识别目录名' },
      { name: crypto.randomUUID(), status: 'unreferenced', files: 0, bytes: 0, revision: 'b'.repeat(64) },
      { name, status: 'irregular', files: 42, bytes: 12 * 1024 ** 2, revision: 'a'.repeat(64) },
    ]
    window.requests = []
    window.empty = true
    window.whycode = {
      onSshChanged: () => () => {},
      onSshSkillsChanged: () => () => {},
      previewSessionDeletion: async () => ({ ok: true, value: { disposition: 'remote', directory: null, warning: null } }),
      deleteSession: async (sessionId, options) => { window.requests.push({ sessionId, options }); return { ok: true } },
      ssh: async request => {
        if (request.action === 'list') { started.resolve(); return list }
        if (request.action === 'groups') return { ok: true, groups: [] }
        window.requests.push(request)
        if (request.action === 'scratch-list' && window.hold) return new Promise(resolve => { window.release = resolve })
        if (request.action === 'scratch-cancel') window.release({ ok: false, error: '已取消' })
        if (request.action === 'scratch-list') return { ok: true, scratch: { directory: '/home/fixture/.cache/whycode-scratch', entries: window.empty ? [] : entries } }
        if (request.action === 'mcp-list' && window.mcpList) return window.mcpList
        if (request.action === 'mcp-remove') return window.mcpRemove
        if (request.action === 'skills-list') return { ok: true, skills: { directory: '/home/fixture/.whycode/skills', rows: [
          { id: 'local', name: '本地示例', local: true, managed: false, modified: false, status: 'missing' },
          { id: 'remote', name: '已同步示例', local: true, managed: true, modified: false, status: 'same' },
        ] } }
        if (request.action === 'scratch-remove' && request.selection.revision === 'a'.repeat(64)) {
          return { ok: false, credentialsRequired: true, error: '连接已断开，请补充密码' }
        }
        if (request.action === 'save') {
          entries.at(-1).revision = 'c'.repeat(64)
          return { ok: true, connection: { ...connection, hasSecret: true } }
        }
        if (request.action === 'remove') return window.removeResult
        return { ok: true }
      },
    }
    Views.showSettings()
    await started.promise
    const pending = document.body.innerText
    list = { ok: true, connections: [connection] }
    window.offline = () => {
      list = { ok: true, connections: [{ ...connection, status: 'disconnected', hasSecret: false }] }
      window.hold = false
      window.dispatchEvent(new Event('focus'))
    }
    firstList.resolve({ ok: false, error: '无法读取连接配置' })
    return { name, id: connection.id, sessionId: entries[0].name, pending }
  })
  const find = (label, action = 'click', selector = 'button,[role="menuitem"]') => run(async (name, action, selector) => {
    const deadline = performance.now() + 5000
    while (performance.now() < deadline) {
      // 离屏点击可能在上次菜单的退出动画内重新触发同一入口，等旧菜单卸载后再打开。
      const closingMenu = action === 'menu' && document.querySelector('[role="menu"][data-state="closed"]')
      const element = !closingMenu && [...document.querySelectorAll(selector)].find(el =>
        (action !== 'focused' || el === document.activeElement)
        && (el.ariaLabel ?? el.textContent.trim()) === name && !el.closest('[data-state="closed"]:is([role$="dialog"],[role="menu"])'))
      if (action === 'gone' ? !element : element && (!element.disabled || action === 'visible')) {
        if (action === 'menu') element.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
        if (action === 'click') element.click()
        return
      }
      await new Promise(resolve => requestAnimationFrame(resolve))
    }
    throw new Error(`找不到 ${name}（${action}, ${selector}）\n${document.body.innerText}`)
  }, label, action, selector)
  const capture = async name => {
    if (!process.env.WHYCODE_SESSION_VIEW_SCREENSHOTS) return
    await run(async () => {
      await Promise.allSettled(document.getAnimations().map(animation => animation.finished))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    await writeFile(path.join(process.env.WHYCODE_SESSION_VIEW_SCREENSHOTS, name + '.png'), (await win.webContents.capturePage()).toPNG())
  }
  const button = '删除 ' + setup.name
  assert.doesNotMatch(setup.pending, /通过 SSH 连接你的服务器|添加连接/)
  await find('重试', 'wait')
  assert.doesNotMatch(await run(() => document.body.innerText), /通过 SSH 连接你的服务器|添加连接/)
  await find('重试')
  await find('测试 的更多选项', 'menu')
  await find('管理会话临时文件', 'wait')
  const items = await run(() => [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent.trim()))
  assert.deepEqual(items, ['编辑连接', '管理 Skill', '管理远端 MCP 配置', '管理会话临时文件', '断开连接', '删除连接'])
  await capture('ssh-menu')
  await find('管理会话临时文件')
  await find('刷新', 'wait')
  assert.match(await run(() => document.querySelector('[role="dialog"]').textContent), /没有会话临时文件/)
  assert.equal(await run(() => document.querySelector('[role="alert"]') !== null), false)
  await capture('scratch-empty')
  await run(() => { window.empty = false; window.requests = [] })
  await find('刷新')
  await find(button, 'wait')
  assert.equal(await run(() => document.querySelectorAll('[role="dialog"] button[aria-label^="删除 "]').length), 2)
  assert.ok(await run(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const list = dialog.querySelector('[aria-busy]')
    return dialog.offsetHeight < innerHeight * 0.7 && list.scrollHeight > list.clientHeight && list.clientHeight > 0
  }))
  await capture('scratch')
  const fill = (selector, value) => run(async (selector, value) => {
    const input = document.querySelector(selector)
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise(resolve => requestAnimationFrame(resolve))
  }, selector, value)
  const search = async query => {
    await fill('input[aria-label="查找临时目录"]', query)
    return run(() => [...document.querySelectorAll('[role="dialog"] button[aria-label^="删除 "]')].map(element => element.ariaLabel))
  }
  assert.deepEqual(await search('项目会话'), [])
  assert.deepEqual(await search(setup.name), [button])
  await find(button)
  await find('取消', 'wait')
  const confirmation = await run(() => document.querySelector('[role="alertdialog"]').textContent)
  assert.match(confirmation, /目录名异常/)
  assert.ok(confirmation.includes('/home/fixture/.cache/whycode-scratch/' + setup.name))
  await capture('confirm')
  await find('取消')
  assert.deepEqual(await run(() => window.requests.map(r => r.action)), ['scratch-list'])
  await find(button)
  await find('确认删除')
  assert.deepEqual(await run(() => window.requests.slice(1)), [
    { action: 'scratch-remove', id: setup.id, selection: { name: setup.name, revision: 'a'.repeat(64) } },
  ])
  await find('继续管理会话临时文件', 'wait')
  assert.equal(await run(() => document.querySelectorAll('[role$="dialog"][data-state="open"]').length), 1)
  await fill('input[type="password"]', 'fixture')
  await find('继续管理会话临时文件')
  await find(button, 'wait')
  assert.deepEqual(await run(() => window.requests.map(r => r.action)), ['scratch-list', 'scratch-remove', 'save', 'scratch-list'])
  await find(button)
  await find('确认删除')
  assert.deepEqual(await run(() => window.requests.at(-1)), {
    action: 'scratch-remove', id: setup.id, selection: { name: setup.name, revision: 'c'.repeat(64) },
  })
  assert.equal(await run(() => document.querySelector('[role="dialog"]').textContent.includes('没有匹配的目录')), true)
  await run(() => { window.hold = true })
  await find('刷新')
  await find('关闭临时文件管理')
  assert.deepEqual(await run(() => window.requests.slice(-2).map(item => item.action)), ['scratch-list', 'scratch-cancel'])

  await find('测试 的更多选项', 'menu')
  await find('管理 Skill')
  await find('同步已选项', 'wait')
  await capture('ssh-skills')
  await find('同步已选项')
  await find('清理远端 Skill')
  await find('清理已选项', 'wait')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[role="dialog"] button')].map(b => b.textContent).filter(s => s.startsWith('清理'))), ['清理远端 Skill', '清理已选项'])
  await find('全选 · 已选 1/1', 'click', '[role="dialog"] label')
  await find('全选 · 已选 0/1', 'click', '[role="dialog"] label')
  await find('清理已选项')
  await find('清理 1 项', 'wait')
  assert.equal(await run(() => window.requests.some(r => r.action === 'skills-clean')), false)
  await find('清理 1 项')
  assert.deepEqual(await run(() => window.requests.filter(r => ['skills-sync', 'skills-clean'].includes(r.action))), [
    { action: 'skills-sync', id: setup.id, skills: ['local'] },
    { action: 'skills-clean', id: setup.id, skills: ['remote'], allowModified: [] },
  ])
  await find('关闭 Skill 管理')
  await checkSshDialogs(run, find, fill, capture, setup.id)
  await checkSshBackgroundActions(run, find, fill, capture)

  await run(id => Views.showFailedDeletion(id), setup.sessionId)
  await find('重试', 'wait')
  const failure = await run(() => document.querySelector('[role="alertdialog"][data-state="open"]').textContent)
  assert.ok(failure.includes(setup.sessionId) && failure.includes('管理会话临时文件') && failure.includes('不会自动重试'))
  await capture('remote-failure')
  await find('仅删除本地会话')
  assert.deepEqual(await run(() => window.requests.at(-1)), {
    sessionId: setup.sessionId, options: { deleteDirectory: false, remoteCleanup: 'skip' },
  })

  await checkSessionServers(run, find, fill, capture)
  await checkSshConnection(win, run, find, capture)
}

async function checkMcpClose(run, find, open) {
  const escape = () => run(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  const closeDisabled = () => run(() => document.querySelector('[aria-label="关闭 MCP 管理"]').disabled)
  const listRequests = () => run(() => window.requests.filter(request => request.action === 'mcp-list').length)
  const before = await listRequests()
  await run(() => { window.mcpList = new Promise(resolve => { window.finishRead = resolve }) })
  await open('管理远端 MCP 配置')
  await find('读取中…', 'wait', '[role="dialog"] div')
  assert.equal(await listRequests(), before + 1)
  assert.equal(await closeDisabled(), false)
  await find('关闭 MCP 管理')
  await find('关闭 MCP 管理', 'gone')

  await run(() => {
    window.mcpList = { ok: true, mcpProjects: [{ directory: '/project', digest: 'a'.repeat(64) }] }
    window.mcpRemove = new Promise(resolve => { window.finishRemove = resolve })
  })
  await open('管理远端 MCP 配置')
  await find('删除 /project 的 MCP 配置', 'wait')
  await run(() => window.finishRead({ ok: false, credentialsRequired: true, error: '已关闭的读取请求' }))
  await find('删除 /project 的 MCP 配置')
  await find('确认删除')
  assert.equal(await closeDisabled(), true)
  await escape()
  assert.equal(await closeDisabled(), true)
  await run(() => {
    window.mcpList = new Promise(resolve => { window.finishRead = resolve })
    window.finishRemove({ ok: true })
  })
  await find('关闭 MCP 管理', 'wait')
  assert.equal(await run(() => window.requests.at(-1).action), 'mcp-list')
  await escape()
  await find('关闭 MCP 管理', 'gone')
  await run(() => { window.finishRead({ ok: true, mcpProjects: [] }); window.mcpList = null })
}

async function checkSshDialogs(run, find, fill, capture, id) {
  const buttons = () => run(() => [...document.querySelectorAll('[role$="dialog"][data-state="open"] button:not([role="switch"])')].map(b => b.textContent))
  const open = async label => {
    await find('测试 的更多选项', 'menu')
    await find(label)
  }
  await checkMcpClose(run, find, open)
  await run(() => window.offline())
  await find('连接', 'wait')
  for (const [menu, submit, action, close] of [
    ['管理 Skill', '继续管理 Skill', 'skills-list', '关闭 Skill 管理'],
    ['管理远端 MCP 配置', '继续管理 MCP 配置', 'mcp-list', '关闭 MCP 管理'],
    ['管理会话临时文件', '继续管理会话临时文件', 'scratch-list', '关闭临时文件管理'],
  ]) {
    await run(() => { window.requests = [] })
    await open(menu)
    await find(submit, 'wait')
    assert.deepEqual(await buttons(), ['取消', submit])
    assert.equal(await run(() => document.querySelectorAll('[role="dialog"]').length), 1)
    if (action === 'skills-list') await capture('ssh-skills-password')
    await find('取消')
    await find(submit, 'gone')
    assert.equal(await run(() => document.querySelector('[role="dialog"]')), null)
    await open(menu)
    await find(submit, 'wait')
    await fill('input[type="password"]', 'fixture')
    await find(submit)
    await find(close, 'wait')
    assert.deepEqual(await run(() => window.requests.filter(r => r.action !== 'skills-status').map(r => r.action)), ['save', action])
    await find(close)
    await find(close, 'gone')
  }
  const confirm = async failure => {
    await run(result => { window.requests = []; window.removeResult = result }, { ok: false, ...failure })
    await open('删除连接')
    await find('删除连接', 'wait', '[role="alertdialog"] button')
    assert.deepEqual(await buttons(), ['取消', '删除连接'])
    assert.equal(await run(() => document.querySelector('[role="alertdialog"] input')), null)
    await find('删除连接', 'click', '[role="alertdialog"] button')
  }
  await confirm({ credentialsRequired: true, error: '请输入 SSH 密码' })
  await find('继续删除连接', 'wait')
  assert.deepEqual(await buttons(), ['取消', '仅删除本地配置', '继续删除连接'])
  await capture('ssh-remove-password')
  await find('仅删除本地配置')
  assert.deepEqual(await run(() => window.requests.map(r => r.action)), ['remove', 'remove-local'])
  await confirm({ error: '服务器未响应' })
  await find('重试', 'wait')
  assert.deepEqual(await buttons(), ['取消', '仅删除本地配置', '重试'])
  await capture('ssh-remove-failed')
  await find('仅删除本地配置')
  assert.deepEqual(await run(() => window.requests.at(-1)), { action: 'remove-local', id })
  await confirm({ error: '远端有修改', modifiedSkills: ['alpha', 'beta'] })
  await find('继续删除', 'wait')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[role="alertdialog"] input')].map(input => input.checked)), [false, false])
  await run(() => document.querySelector('[role="alertdialog"] input[type="checkbox"]').click())
  await capture('ssh-modified-skills')
  await run(() => { window.removeResult = { ok: false, credentialsRequired: true, error: '请补充密码' } })
  await find('继续删除')
  await find('继续删除连接', 'wait')
  await fill('input[type="password"]', 'fixture')
  await run(() => { window.removeResult = { ok: true } })
  await find('继续删除连接')
  await find('继续删除连接', 'gone')
  assert.deepEqual(await run(() => window.requests.map(r => r.action)), ['remove', 'remove', 'save', 'remove'])
  assert.deepEqual(await run(() => window.requests.at(-1)), { action: 'remove', id, allowModified: ['alpha'], keepModified: ['beta'] })
}

async function checkSshConnection(win, run, find, capture) {
  const cleanup = []
  const env = await sshFixture({ after: fn => cleanup.push(fn) }, 'protocol')
  try {
    // 只测试连接和组件，不从测试机的用户目录同步 Skill。
    await env.store.takeSkillInitialization(env.id)
    await env.connections.connect(env.id, env.fingerprint)
    const { executable, target } = env.connections.host(env.id)
    const file = path.join(env.root, '.cache/whycode-remote', path.basename(executable))
    const binary = await readFile(file)
    registerSshIpc(new SshWorkspaces(env.connections))
    env.connections.on('changed', () => win.webContents.send(IPC.sshChanged))
    await run(() => { window.whycode = window.sshBridge })
    assert.equal((await run(id => window.whycode.ssh({ action: 'cleanup', id }), env.id)).ok, false)
    for (const header of [false, true]) {
      env.connections.disconnect(env.id)
      await writeFile(file, 'damaged')
      await run(target => Views.showSettings(target), header ? target : null)
      await find(header ? '连接 SSH' : '连接')
      await find(header ? 'SSH 已连接' : '已连接', 'visible')
      assert.equal(env.connections.host(env.id).target, target)
      assert.deepEqual(await readFile(file), binary)
    }
    await run(() => Views.showSettings())
    await find('隔离测试 的更多选项', 'menu')
    await find('删除连接')
    await find('删除连接', 'wait', '[role="alertdialog"] button')
    assert.equal(await run(() => document.querySelector('[role="alertdialog"] input')), null)
    await capture('ssh-remove')
    await find('删除连接', 'click', '[role="alertdialog"] button')
    await find('隔离测试 的更多选项', 'gone')
    await find('添加连接', 'wait')
    assert.match(await run(() => document.body.innerText), /通过 SSH 连接你的服务器/)
    assert.deepEqual(await env.store.list(), [])
    await assert.rejects(access(path.dirname(file)), { code: 'ENOENT' })

    const commands = env.commands.length
    await env.connections.save({
      name: '未验证', host: '127.0.0.1', port: await env.addEndpoint(), username: 'fixture', authentication: 'password', rememberSecret: false,
    })
    await find('未验证 的更多选项', 'menu')
    await find('删除连接')
    await find('确认', 'wait')
    assert.match(await run(() => document.querySelector('[role="alertdialog"]').textContent), /仅删除本机配置/)
    assert.equal(await run(() => document.querySelector('[role="alertdialog"] input[type="checkbox"]')), null)
    await find('确认')
    await find('未验证 的更多选项', 'gone')
    assert.deepEqual(await env.store.list(), [])
    assert.equal(env.commands.length, commands)
  } finally {
    ipcMain.removeHandler(IPC.ssh)
    for (const release of cleanup) await release()
  }
}

async function checkScanLifecycle(owner) {
  const connections = Object.assign(new EventEmitter(), {
    resources: directory,
    verifiedTarget: async () => 'fixture',
    async withFiles(_id, _read, _target, { signal }) {
      this.emit('scan', signal)
      await once(signal, 'abort')
      signal.throwIfAborted()
    },
  })
  registerSshIpc(new SshWorkspaces(connections))
  const start = async () => {
    const started = once(connections, 'scan')
    await owner.executeJavaScript("void window.sshBridge.ssh({ action: 'scratch-list', id: crypto.randomUUID() })")
    const [signal] = await started
    return signal
  }
  const listeners = () => ['did-start-navigation', 'render-process-gone', 'destroyed'].map(event => owner.listenerCount(event))
  const initial = listeners()
  const scan = await start()
  await owner.executeJavaScript('location.hash = "same-page"')
  assert.equal(scan.aborted, false)
  const loaded = once(owner, 'did-finish-load')
  owner.reload()
  await loaded
  assert.ok(scan.aborted)
  assert.deepEqual(listeners(), initial)
  const next = await start()
  owner.emit('render-process-gone', {}, { reason: 'crashed' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(next.aborted)
  assert.deepEqual(listeners(), initial)
}

app.whenReady().then(async () => {
  const preload = path.join(directory, 'preload.cjs')
  await writeFile(preload, `const { contextBridge, ipcRenderer } = require('electron')
    contextBridge.exposeInMainWorld('sshBridge', {
      ssh: request => ipcRenderer.invoke('${IPC.ssh}', request),
      onSshChanged: listener => {
        const changed = () => listener()
        ipcRenderer.on('${IPC.sshChanged}', changed)
        return () => ipcRenderer.removeListener('${IPC.sshChanged}', changed)
      },
    })`)
  // 隐藏窗口在 Windows 上可能每秒才收到一帧，离屏绘制让弹窗和按帧等待的交互正常推进。
  const win = new BrowserWindow({ show: false, width: 800, height: 650,
    webPreferences: { preload, offscreen: true, backgroundThrottling: false } })
  try {
    await win.loadFile(path.join(directory, 'index.html'))
    const result = await win.webContents.executeJavaScript('(' + exerciseStorage.toString() + ')()')
    const expected = (drafts, panels) => ({ drafts, images: drafts.map(key => [key, 'image']), panels })
    assert.deepEqual(result.beforeSidebar, ['draft:early'.repeat(24), 'draft:early', true])
    assert.deepEqual(result.startup, expected(['draft:current', 'registered', 'unavailable'], ['registered', 'runtime:current', 'unavailable']))
    assert.deepEqual(result.restoredInputs, [['draft:registered'.repeat(24), 'draft:registered'], ['unavailable'.repeat(24), 'unavailable']])
    assert.deepEqual(result.replaced, expected(['draft:next', 'unavailable'], ['unavailable']))
    assert.deepEqual(result.registered, expected(['next', 'unavailable'], ['next', 'unavailable']))
    assert.equal(result.text, 'draft:current')
    assert.equal(result.scroll, 20)
    assert.ok(result.dropped)
    assert.deepEqual(result.deleted, expected(['unavailable'], ['unavailable']))
    assert.deepEqual(result.recovery, {
      winner: ['both'.repeat(24), 'both', true],
      beforeClear: expected(['both', 'draft:late', 'unavailable'], ['both', 'runtime:late', 'unavailable']),
      late: ['draft:late'.repeat(24), 'draft:late', true],
      reconciled: expected(['late'], ['both', 'late']),
      concurrent: expected(['in-flight'], ['in-flight']),
      promoted: expected(['background'], ['background']),
      removed: expected([], []),
    })
    await checkSettings(win)
    await checkScanLifecycle(win.webContents)
    console.log('session views passed')
  } finally { win.destroy() }
  app.quit()
}).catch(error => { console.error(error); app.exit(1) })
