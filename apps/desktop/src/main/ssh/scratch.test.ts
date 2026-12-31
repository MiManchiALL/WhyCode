import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import type { AcceptSftpConnection, ClientCallback, SFTPWrapper } from 'ssh2'
import { scratchSelectionSchema, type SshScratchListing } from '../../shared/ssh.ts'
import { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { DesktopWorkspaces } from '../desktop-workspaces.ts'
import { NewSessionStateStore } from '../new-session-state.ts'
import { ProjectStore } from '../project-store.ts'
import { RemoteHosts } from '../remote-host/hosts.ts'
import { DesktopSessionRepository } from '../session-repository.ts'
import { SshCredentialsRequiredError } from './connections.ts'
import { sshFixture } from './ssh-test-fixture.ts'
import { SshScratch, type ScratchReferences } from './scratch.ts'
import { SshWorkspaces } from './workspaces.ts'

async function fixture(t: TestContext) {
  const env = await sshFixture(t, 'protocol')
  const refs: ScratchReferences = { sessions: [], runtimes: [], draft: null, projects: [] }
  const workspaces = new SshWorkspaces(env.connections, async () => refs)
  const { scratch } = workspaces
  await assert.rejects(scratch.list(env.id), /确认服务器指纹/)
  await env.store.trust(env.id, env.fingerprint)
  const target = await env.connections.verifiedTarget(env.id)
  const workspace = { mode: 'ssh' as const, target, home: env.remoteRoot, workingDirectory: env.project, label: '项目' }
  return { ...env, workspaces, scratch, refs, workspace, parent: join(env.root, '.cache/whycode-scratch') }
}

function desktopWorkspaces(t: TestContext, root: string, ssh: SshWorkspaces) {
  const hosts = new RemoteHosts(join(root, 'hosts'), root, { isAvailable: () => false, encrypt: () => '', decrypt: () => '' })
  t.after(() => hosts.close())
  return new DesktopWorkspaces(ssh, hosts)
}

function selection(list: SshScratchListing, name: string) {
  return scratchSelectionSchema.parse(list.entries.find(row => row.name === name))
}

it('已连接时即使 REALPATH 返回尚不存在的临时路径，首次查看和刷新也显示空列表', async t => {
  const { connections, scratch, id, parent, remoteRoot, commands, sftp } = await fixture(t)
  await connections.connect(id)
  const directory = remoteRoot + '/.cache/whycode-scratch'
  // OpenSSH 接受缺少最后一级的 REALPATH，直到 OPENDIR 才报告不存在。
  sftp.on('open', channel => {
    channel.removeAllListeners('REALPATH').on('REALPATH', (request, path) => {
      channel.name(request, [{ filename: path, longname: '', attrs: { mode: 0o40700, size: 0, uid: 0, gid: 0, atime: 0, mtime: 0 } }])
    })
  })
  const initial = commands.length
  assert.deepEqual(await scratch.list(id), { directory, entries: [] })
  await assert.rejects(access(parent), { code: 'ENOENT' })
  const name = randomUUID()
  await mkdir(join(parent, name, 'Main'), { recursive: true })
  const picked = selection(await scratch.list(id), name)
  assert.equal(commands.length, initial)
  await scratch.remove(id, picked)
  await assert.rejects(access(parent), { code: 'ENOENT' })
  assert.deepEqual(await scratch.list(id), { directory, entries: [] })
  await assert.rejects(scratch.remove(id, picked), /不存在/)
  assert.equal(commands.length, initial + 1)
  assert.equal(connections.status(id), 'connected')
})

it('临时根目录无权读取时仍报告错误，不显示为空目录', async t => {
  const { connections, scratch, id, parent, sftp } = await fixture(t)
  await connections.connect(id)
  await mkdir(parent)
  sftp.on('open', channel => {
    channel.removeAllListeners('OPENDIR').on('OPENDIR', request => channel.status(request, 3, 'Permission denied'))
  })
  await assert.rejects(scratch.list(id), { code: 'EACCES' })
})

it('多批临时目录盘点只使用一个独立 SFTP 通道，不读取附件正文', async t => {
  const { scratch, connections, id, parent, commands, sftp } = await fixture(t)
  await connections.connect(id)
  const names = Array.from({ length: 21 }, () => randomUUID())
  for (const name of names) {
    await mkdir(join(parent, name, 'Main'), { recursive: true })
    await writeFile(join(parent, name, 'Main/item'), '123')
  }
  const before = commands.length
  let channels = 0, opened = 0
  sftp.on('open', channel => {
    channels++
    channel.on('OPEN', () => { opened++ })
  })
  const { entries } = await scratch.list(id, new AbortController().signal)
  assert.deepEqual(entries.map(item => item.name), names.sort())
  assert.ok(entries.every(item => item.status === 'unreferenced' && item.files === 1 && item.bytes === 3))
  assert.equal(channels, 1)
  assert.equal(opened, 0)
  assert.equal(commands.length, before)
})

it('只用临时 SFTP 盘点本机归属，统计嵌套文件，按确认单独清理未关联和异常目录', async t => {
  const { scratch, id, parent, remoteRoot, refs, workspace, connections, commands } = await fixture(t)
  const directory = remoteRoot + '/.cache/whycode-scratch'
  assert.deepEqual(await scratch.list(id), { directory, entries: [] })
  await assert.rejects(access(parent), { code: 'ENOENT' })
  const saved = randomUUID(), draft = randomUUID(), live = randomUUID(), unavailable = randomUUID()
  const empty = randomUUID(), orphan = randomUUID(), typo = randomUUID() + 'abc', nested = randomUUID()
  for (const name of [saved, draft, live, unavailable, empty, orphan, typo, nested]) {
    await mkdir(join(parent, name, 'Main'), { recursive: true })
  }
  await mkdir(join(parent, orphan, 'subagents', 'agent'), { recursive: true })
  await writeFile(join(parent, orphan, 'Main/data.txt'), '123')
  await writeFile(join(parent, orphan, 'subagents/agent/tool'), '12345')
  await writeFile(join(parent, typo, 'Main/notes.txt'), 'keep until confirmed')
  refs.sessions = [{ sessionId: saved, title: '保留会话', workspace }, { sessionId: unavailable, title: '无法读取' }]
  refs.draft = { runtimeId: draft, workspace }
  refs.runtimes = [{ runtimeId: randomUUID(), sessionId: live, workspace }]
  refs.projects = [{ directory: directory + '/' + nested + '/Main', remote: { target: workspace.target, label: '项目' } }]
  const list = await scratch.list(id)
  assert.deepEqual(list.entries.slice(0, 3).map(row => row.name), [typo, orphan, empty])
  const row = (name: string) => list.entries.find(entry => entry.name === name)!
  assert.deepEqual(row(saved), { status: 'referenced', name: saved, files: 0, bytes: 0, reason: '保留会话' })
  for (const name of [draft, live, unavailable, nested]) {
    assert.equal(row(name).status, 'referenced')
    assert.equal('revision' in row(name), false)
  }
  assert.equal(row(orphan).status, 'unreferenced')
  assert.equal(row(orphan).files, 2)
  assert.equal(row(orphan).bytes, 8)
  assert.equal(row(empty).files, 0)
  assert.equal(row(typo).status, 'irregular')
  assert.deepEqual(commands, [])
  await scratch.remove(id, selection(list, orphan))
  await assert.rejects(access(join(parent, orphan)), { code: 'ENOENT' })
  assert.equal(await readFile(join(parent, typo, 'Main/notes.txt'), 'utf8'), 'keep until confirmed')
  await scratch.remove(id, selection(list, typo))
  await assert.rejects(access(join(parent, typo)), { code: 'ENOENT' })
  for (const name of [saved, draft, live, unavailable, nested, empty]) await access(join(parent, name))
  assert.equal(connections.status(id), 'disconnected')
  assert.equal(commands.length, 2)
  await assert.rejects(access(join(parent, '../whycode-remote')), { code: 'ENOENT' })
})

it('删除重新检查本机归属、目录变化、账号与选择，最后一项删除后只回收空父目录', async t => {
  const { scratch, id, parent, workspace, refs, commands, connections, store, addEndpoint } = await fixture(t)
  const name = randomUUID()
  await mkdir(join(parent, name, 'Main'), { recursive: true })
  const picked = selection(await scratch.list(id), name)
  refs.draft = { runtimeId: name, workspace }
  await assert.rejects(scratch.remove(id, picked), /仍在使用/)
  refs.draft = null
  refs.runtimes = [{ runtimeId: name, sessionId: null, workspace }]
  await assert.rejects(scratch.remove(id, picked), /仍在使用/)
  refs.runtimes = []
  refs.sessions = [{ sessionId: name, workspace, title: '已登记' }]
  await assert.rejects(scratch.remove(id, picked), /仍在使用/)
  refs.sessions = []
  const original = await store.get(id)
  const other = await store.save({ ...original.connection, id: undefined, port: await addEndpoint(), secret: original.secret })
  await store.trust(other.id, original.connection.fingerprint!)
  await assert.rejects(scratch.remove(other.id, picked), /重新确认/)
  await writeFile(join(parent, name, 'Main/changed'), 'new')
  await assert.rejects(scratch.remove(id, picked), /重新确认/)
  const inaccessible = new SshScratch(connections, async () => { throw new Error('读取会话列表失败') })
  const current = selection(await scratch.list(id), name)
  await assert.rejects(inaccessible.remove(id, current), /读取会话列表失败/)
  for (const invalid of ['..', '../project', name + '/Main', '', 'project', name + ';']) {
    assert.equal(scratchSelectionSchema.safeParse({ ...picked, name: invalid }).success, false)
    await assert.rejects(scratch.remove(id, { ...picked, name: invalid }), /重新确认/)
  }
  assert.deepEqual(commands, [])
  await scratch.remove(id, current)
  await assert.rejects(access(parent), { code: 'ENOENT' })
  await access(join(parent, '..'))
  await assert.rejects(scratch.remove(id, current), /不存在/)
})

it('单项清理、会话删除和草稿回收都保留已登记为项目的临时根目录', async t => {
  const { connections, id, root, scratch, refs, workspace, workspaces, parent } = await fixture(t)
  const projects = new ProjectStore(join(root, 'projects.json'))
  await projects.initialize()
  const name = randomUUID()
  await mkdir(join(parent, name, 'Main'), { recursive: true })
  const list = await scratch.list(id)
  await connections.connect(id)
  const binding = await workspaces.select(workspace.target, list.directory)
  await projects.addRemote(binding)
  refs.projects = projects.list()
  await scratch.remove(id, selection(list, name))
  await assert.rejects(access(join(parent, name)), { code: 'ENOENT' })
  await workspaces.connect(binding)
  assert.deepEqual(await scratch.list(id), { directory: list.directory, entries: [] })
  const sessionId = randomUUID()
  await mkdir(join(parent, sessionId, 'Main'), { recursive: true })
  await workspaces.removeScratch(sessionId, { ...workspace, scratchKeys: ['initial'] })
  await assert.rejects(access(join(parent, sessionId)), { code: 'ENOENT' })
  await workspaces.connect(binding)

  const desktop = desktopWorkspaces(t, root, workspaces)
  const draft = new DesktopSessionRuntime({ workspace: binding, modelId: null, emit: () => {} })
  await desktop.prepare(draft)
  await desktop.discardEmptyDraftDirectories(draft)
  await assert.rejects(access(join(parent, draft.runtimeId)), { code: 'ENOENT' })
  await desktop.connect(binding)
})

it('单项删除已开始时登记临时根目录，删除完成后按最新引用保留根目录', { timeout: 8000 }, async t => {
  const { connections, id, root, scratch, refs, workspace, workspaces, parent } = await fixture(t)
  const projects = new ProjectStore(join(root, 'projects.json'))
  await projects.initialize()
  await connections.connect(id)
  const name = randomUUID()
  await mkdir(join(parent, name, 'Main'), { recursive: true })
  const list = await scratch.list(id)
  const binding = await workspaces.select(workspace.target, list.directory)
  const { client } = connections.host(id)
  const execute = client.exec.bind(client)
  const started = new Promise<() => void>(resolve => {
    t.mock.method(client, 'exec', (command: string, done: ClientCallback) => {
      resolve(() => execute(command, done))
      return client
    })
  })
  const removal = scratch.remove(id, selection(list, name))
  const resume = await started
  try {
    await projects.addRemote(binding)
    refs.projects = projects.list()
  } finally { resume() }
  await removal
  await assert.rejects(access(join(parent, name)), { code: 'ENOENT' })
  await workspaces.connect(binding)
})

for (const owner of ['已保存会话', '运行时', '未发送草稿']) {
  it(`移除项目分组后，${owner}仍然保护工作目录`, async t => {
    const { connections, id, root, parent, remoteRoot, workspace, workspaces, refs } = await fixture(t)
    const projects = new ProjectStore(join(root, 'projects.json'))
    await projects.initialize()
    await connections.connect(id)
    await mkdir(parent)
    const binding = await workspaces.select(workspace.target, remoteRoot + '/.cache/whycode-scratch')
    const project = await projects.addRemote(binding)
    const draft = new DesktopSessionRuntime({ workspace: binding, modelId: null, emit: () => {} })
    if (owner === '已保存会话') {
      const sessions = new DesktopSessionRepository(join(root, 'sessions'))
      const journal = await sessions.create(binding, 'test:model')
      await projects.attachSession(journal.sessionId, binding)
      sessions.release(journal)
      refs.sessions = await sessions.list()
    } else if (owner === '运行时') refs.runtimes = [draft]
    else {
      const state = new NewSessionStateStore(join(root, 'new-session.json'))
      await state.set({ runtimeId: draft.runtimeId, workspace: binding })
      refs.draft = state.value
    }
    await projects.remove(project.id)
    refs.projects = projects.list()
    if (owner === '未发送草稿') {
      const desktop = desktopWorkspaces(t, root, workspaces)
      await desktop.prepare(draft)
      await desktop.discardEmptyDraftDirectories(draft)
      await assert.rejects(access(join(parent, draft.runtimeId)), { code: 'ENOENT' })
    } else {
      const sessionId = randomUUID()
      await mkdir(join(parent, sessionId, 'Main'), { recursive: true })
      await workspaces.removeScratch(sessionId, { ...workspace, scratchKeys: ['initial'] })
      await assert.rejects(access(join(parent, sessionId)), { code: 'ENOENT' })
    }
    await workspaces.connect(binding)
  })
}

it('只在回收空父目录时读取引用，读取失败保留父目录并允许重试', async t => {
  const { connections, id, parent, scratch, workspace } = await fixture(t)
  await connections.connect(id)
  const first = randomUUID(), last = randomUUID()
  for (const name of [first, last]) await mkdir(join(parent, name, 'Main'), { recursive: true })
  const unavailable = new SshScratch(connections, async () => { throw new Error('读取会话列表失败') })
  await unavailable.removeSession(first, workspace.target)
  await assert.rejects(access(join(parent, first)), { code: 'ENOENT' })
  await assert.rejects(unavailable.removeSession(last, workspace.target), /读取会话列表失败/)
  await assert.rejects(access(join(parent, last)), { code: 'ENOENT' })
  await access(parent)
  await scratch.removeSession(last, workspace.target)
  await assert.rejects(access(parent), { code: 'ENOENT' })
})

it('带 Main 的陌生目录不能用错误的 UUID 版本位和变体位取得清理资格', async t => {
  const { scratch, id, parent, commands } = await fixture(t)
  const uuid = randomUUID()
  const version = uuid.slice(0, 14) + 'f' + uuid.slice(15)
  const variant = uuid.slice(0, 19) + '0' + uuid.slice(20)
  const names = [version, variant, version + 'abc', variant.slice(0, -1)]
  for (const name of names) await mkdir(join(parent, name, 'Main'), { recursive: true })
  const { entries } = await scratch.list(id)
  assert.equal(entries.length, names.length)
  for (const row of entries) {
    assert.equal(row.status, 'protected')
    assert.equal('revision' in row, false)
    const selected = { name: row.name, revision: 'a'.repeat(64) }
    assert.equal(scratchSelectionSchema.safeParse(selected).success, false)
    await assert.rejects(scratch.remove(id, selected), /重新确认/)
  }
  assert.deepEqual(commands, [])
})

it('不跟随目录内外的链接，不允许删除陌生文件、任意目录和无法识别的树', async t => {
  const { scratch, id, parent, root, commands } = await fixture(t)
  const project = join(root, 'project')
  await writeFile(join(project, 'keep'), 'project')
  const malformed = randomUUID() + 'fff', linked = randomUUID(), inside = randomUUID()
  await mkdir(join(parent, malformed, 'my-project'), { recursive: true })
  await mkdir(join(parent, 'unknown', 'Main'), { recursive: true })
  await writeFile(join(parent, 'note'), 'keep')
  await mkdir(join(parent, inside, 'Main'), { recursive: true })
  const link = (path: string) => symlink(project, path, process.platform === 'win32' ? 'junction' : 'dir')
  await link(join(parent, linked))
  await link(join(parent, inside, 'Main', 'link'))
  const { entries } = await scratch.list(id)
  assert.equal(entries.length, 5)
  for (const entry of entries) {
    assert.equal(entry.status, 'protected')
    assert.equal('revision' in entry, false)
    await assert.rejects(scratch.remove(id, { name: entry.name, revision: 'a'.repeat(64) }), /重新确认/)
  }
  assert.equal(await readFile(join(project, 'keep'), 'utf8'), 'project')
  assert.deepEqual(commands, [])
})

it('关闭盘点窗口能取消未完成的临时握手，不等待连接超时', { timeout: 8000 }, async t => {
  const { connections, scratch, store, id, fingerprint } = await fixture(t)
  const silent = createServer()
  t.after(() => silent.close())
  silent.listen(0, '127.0.0.1')
  await once(silent, 'listening')
  const address = silent.address()
  assert.ok(address && typeof address !== 'string')
  const original = await store.get(id)
  const other = await store.save({ ...original.connection, id: undefined, port: address.port, secret: original.secret })
  await store.trust(other.id, fingerprint)
  const controller = new AbortController()
  const accepted = once(silent, 'connection')
  const pending = assert.rejects(scratch.list(other.id, controller.signal), { name: 'AbortError' })
  const [peer] = await accepted
  t.after(() => peer.destroy())
  const closed = once(peer, 'close')
  peer.resume()
  controller.abort()
  await Promise.all([pending, closed])
  assert.equal(connections.status(other.id), 'disconnected')
})

for (const cancel of [true, false]) {
  it(`等待盘点 SFTP 子系统确认时${cancel ? '取消' : '超时'}，迟到的通道直接关闭`, { timeout: 8000 }, async t => {
    const { connections, id, scratch, clients } = await fixture(t)
    await connections.connect(id)
    const [peer] = clients
    assert.ok(peer)
    const requested = new Promise<AcceptSftpConnection>(resolve => {
      peer.removeAllListeners('session').once('session', accept => accept().once('sftp', resolve))
    })
    const controller = new AbortController()
    if (!cancel) t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = scratch.list(id, controller.signal)
    const failed = cancel ? assert.rejects(pending, { name: 'AbortError' }) : assert.rejects(pending, /SFTP.*超时/)
    const accept = await requested
    if (cancel) controller.abort()
    else t.mock.timers.tick(30_000)
    await failed
    if (!cancel) t.mock.timers.reset()
    const late = accept()
    late.on('REALPATH', () => assert.fail('迟到的盘点通道不能发起读取'))
    await once(late, 'close')
    late.end()
    const host = connections.host(id)
    await host.processes.request({ method: 'ping' })
    assert.ok((await host.io.fs.stat(host.home)).isDirectory())
  })
}

it('常驻 SFTP 和进程占满配额后，用临时连接盘点并释放，原会话保持在线', { timeout: 8000 }, async t => {
  const { connections, id, scratch, parent, clients, sftp, commands } = await fixture(t)
  await connections.connect(id)
  const [peer] = clients
  assert.ok(peer)
  const initial = commands.length
  const name = randomUUID()
  await mkdir(join(parent, name, 'Main'), { recursive: true })
  peer.removeAllListeners('session').on('session', (_accept, reject) => reject())
  const released = new Promise<void>(resolve => sftp.once('open', () => {
    const temporary = [...clients].find(client => client !== peer)
    assert.ok(temporary)
    temporary.once('close', resolve)
  }))
  assert.equal(selection(await scratch.list(id), name).name, name)
  await released
  assert.equal(commands.length, initial)
  assert.equal(clients.size, 1)
  const host = connections.host(id)
  await host.processes.request({ method: 'ping' })
  assert.ok((await host.io.fs.stat(host.home)).isDirectory())
})

it('已允许打开通道但 SFTP 子系统被拒时，直接报告错误，不切换连接', async t => {
  const { connections, id, scratch, clients } = await fixture(t)
  await connections.connect(id)
  const [peer] = clients
  assert.ok(peer)
  peer.removeAllListeners('session').once('session', accept => {
    accept().once('sftp', (_open, reject) => reject())
  })
  await assert.rejects(scratch.list(id), /subsystem/i)
  await connections.host(id).processes.request({ method: 'ping' })
})

it('低配额下临时连接缺少凭据时保留原会话，不借用原文件通道', async t => {
  const { connections, id, scratch, clients, store } = await fixture(t)
  await connections.connect(id)
  const [peer] = clients
  assert.ok(peer)
  peer.removeAllListeners('session').on('session', (_accept, reject) => reject())
  const { connection } = await store.get(id)
  const credentials = t.mock.method(store, 'get', async () => ({ connection }))
  await assert.rejects(scratch.list(id), SshCredentialsRequiredError)
  assert.equal(credentials.mock.callCount(), 1)
  await connections.host(id).processes.request({ method: 'ping' })
})

it('读完远端目录即释放盘点通道，等待本机引用期间仍能取消', { timeout: 8000 }, async t => {
  const { connections, id, parent, sftp, refs } = await fixture(t)
  await connections.connect(id)
  await mkdir(join(parent, randomUUID(), 'Main'), { recursive: true })
  const controller = new AbortController()
  const closed = new Promise<void>(resolve => {
    sftp.once('open', channel => channel.once('close', () => { channel.end(); resolve() }))
  })
  const scratch = new SshScratch(connections, async () => {
    await closed
    controller.abort()
    return refs
  })
  await assert.rejects(scratch.list(id, controller.signal), { name: 'AbortError' })
  assert.equal(connections.status(id), 'connected')
})

for (const cancel of [true, false]) {
  it(`已连接服务器上的目录读取挂起后${cancel ? '取消' : '超时'}，会话文件与进程通道仍可用`, { timeout: 8000 }, async t => {
    const { connections, scratch, parent, id, sftp, clients } = await fixture(t)
    await connections.connect(id)
    const host = connections.host(id)
    await mkdir(parent)
    const controller = new AbortController()
    const reading = new Promise<SFTPWrapper>(resolve => {
      sftp.once('open', channel => {
        channel.removeAllListeners('OPENDIR').on('OPENDIR', () => resolve(channel))
      })
    })
    if (!cancel) t.mock.timers.enable({ apis: ['setTimeout'] })
    const pending = scratch.list(id, controller.signal)
    const failed = cancel ? assert.rejects(pending, { name: 'AbortError' }) : assert.rejects(pending, /SSH 文件请求超时/)
    const channel = await reading
    const closed = once(channel, 'close')
    // 取消不能等服务器回包。超时用例则模拟对端确认关闭，验证它不会连带断开 SSH。
    if (!cancel) channel.once('close', () => channel.end())
    assert.equal(clients.size, 1)
    if (cancel) controller.abort()
    else t.mock.timers.tick(30_000)
    await Promise.all([failed, closed])
    if (!cancel) t.mock.timers.reset()
    await host.processes.request({ method: 'ping' })
    assert.ok((await host.io.fs.stat(host.home)).isDirectory())
    assert.equal(connections.status(id), 'connected')
  })
}
