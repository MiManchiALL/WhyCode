import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { access, mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import type { SFTPWrapper } from 'ssh2'
import { scratchSelectionSchema, type SshScratchListing } from '../../shared/ssh.ts'
import { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { DesktopWorkspaces } from '../desktop-workspaces.ts'
import { ProjectStore } from '../project-store.ts'
import { RemoteHosts } from '../remote-host/hosts.ts'
import { sshFixture } from './ssh-test-fixture.ts'
import { SshScratch, type ScratchReferences } from './scratch.ts'
import { SshWorkspaces } from './workspaces.ts'

async function fixture(t: TestContext) {
  const env = await sshFixture(t, 'protocol')
  const refs: ScratchReferences = { sessions: [], runtimes: [], draft: null, projects: [] }
  const scratch = new SshScratch(env.connections, async () => refs)
  await assert.rejects(scratch.list(env.id), /确认服务器指纹/)
  await env.store.trust(env.id, env.fingerprint)
  const target = await env.connections.verifiedTarget(env.id)
  const workspace = { mode: 'ssh' as const, target, workingDirectory: env.project, label: '项目' }
  return { ...env, scratch, refs, workspace, parent: join(env.root, '.cache/whycode-scratch') }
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
  const { connections, id, root, scratch, refs, workspace, parent } = await fixture(t)
  const projects = new ProjectStore(join(root, 'projects.json'))
  await projects.initialize()
  const name = randomUUID()
  await mkdir(join(parent, name, 'Main'), { recursive: true })
  const list = await scratch.list(id)
  await connections.connect(id)
  const workspaces = new SshWorkspaces(connections, directory => projects.hasSshDirectory(directory))
  const binding = await workspaces.select(workspace.target, list.directory)
  await projects.addRemote(binding)
  refs.projects = projects.list()
  await scratch.remove(id, selection(list, name))
  await assert.rejects(access(join(parent, name)), { code: 'ENOENT' })
  await workspaces.connect(binding)
  assert.deepEqual(await scratch.list(id), { directory: list.directory, entries: [] })
  const sessionId = randomUUID()
  await mkdir(join(parent, sessionId, 'Main'), { recursive: true })
  await workspaces.removeScratch(sessionId, workspace)
  await assert.rejects(access(join(parent, sessionId)), { code: 'ENOENT' })
  await workspaces.connect(binding)

  const hosts = new RemoteHosts(join(root, 'hosts'), root, { isAvailable: () => false, encrypt: () => '', decrypt: () => '' })
  t.after(() => hosts.close())
  const desktop = new DesktopWorkspaces(workspaces, hosts)
  const draft = new DesktopSessionRuntime({ workspace: binding, modelId: null, emit: () => {} })
  await desktop.prepare(draft)
  await desktop.discardEmptyDraftDirectories(draft)
  await assert.rejects(access(join(parent, draft.runtimeId)), { code: 'ENOENT' })
  await desktop.connect(binding)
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
