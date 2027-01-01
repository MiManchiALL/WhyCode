import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { cp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { it, type TestContext } from 'node:test'
import { CommandSessionManager, uploadFileAttachments } from '@whycode/core'
import { sshServers, type SshWorkspace } from '@whycode/core/ssh'
import { workspaceViewId } from '../../shared/workspace.ts'
import { type DesktopSessionRuntime, resolveWorkspaceView } from '../desktop-session-runtime.ts'
import { NewSessionStateStore } from '../new-session-state.ts'
import { prepareRuntimeWorkspace } from '../runtime-workspace.ts'
import { finalStream, type languageModel, toolCallsStream } from '../subagent-test-fixture.ts'
import { TerminalSessions } from '../terminal-sessions.ts'
import { WorktreeManager } from '../worktree-manager.ts'
import { SshGroups } from './groups.ts'
import { scratchParent, sshScratchPaths } from './scratch.ts'
import { manageSessionServers } from './session-members.ts'
import { sessionServers } from './session-test-fixture.ts'
import { sshBinding } from './workspaces.ts'

it('工作区浏览请求按成员寻址，移除及再次加入均不把旧请求转交另一台服务器', async t => {
  const f = await sessionServers(t)
  const { runtime, change } = f.start(async () => finalStream('结束'))
  await change(f.multi)
  const id = workspaceViewId(runtime.runtimeId, f.other)
  const resolve = () => resolveWorkspaceView(id, key => { assert.equal(key, runtime.runtimeId); return runtime })
  assert.equal(f.ssh.io(resolve().workspace).identity, f.other.target)
  assert.equal(runtime.workspaceIO?.identity, f.first.target)
  await change(f.first)
  assert.throws(resolve, /移除/)
  await change({ ...f.first, additional: [{ ...f.other, scratchId: randomUUID() }] })
  assert.throws(resolve, /移除/)
})

it('分支只复制仍在会话中的服务器，独立重定位两处临时文件及检查点，部分失败收回已完成副本', async t => {
  const f = await sessionServers(t)
  const original = sshServers(f.multi)
  const sourceFiles = original.map(server =>
    sshScratchPaths(server.home, server.scratchId ?? f.journal.sessionId).mainDirectory + '/test.txt')
  let steps = 0
  const { session, change } = f.start(async () => steps++ ? finalStream('完成') : toolCallsStream(
    sourceFiles.map((path, i) => ({
      input: { path, content: 'updated-' + i, server: 'rank' + i }, toolName: 'WriteFile', toolCallId: 'fork-' + i,
    }))))
  await change(f.multi)
  assert.equal(await session.handleUserMessage('分别写入临时目录'), 'completed')
  const start = f.events.find(event => event.type === 'turn-start')
  assert.ok(start)
  await f.journal.recordViewEvents([{ type: 'core-event', event: {
    type: 'work-finished', durationMs: 1, outcome: 'completed', forkTurnId: start.turnId,
  } }])
  const fork = await f.store.fork(f.journal, start.turnId, scratchParent)
  const workspace = fork.metadataSnapshot.workspace
  assert.ok(workspace.mode === 'ssh')
  const copies = sshServers(workspace)
  assert.deepEqual(fork.sshBaseline, copies)
  const forkFiles = copies.map(server =>
    sshScratchPaths(server.home, server.scratchId ?? fork.sessionId).mainDirectory + '/test.txt')
  // 协议夹具只替代 Linux 二进制的目录复制，工作区调度、读写、清理均走实际 SSH。
  const destinations: string[] = []
  t.mock.method(f.ssh, 'snapshot', async (host: { target: string }, from: string, to: string) => {
    destinations.push(to)
    if (destinations.length === 2) throw new Error('第二台复制中断')
    const root = host.target === f.first.target ? f.a.root : f.b.root
    const parent = join(root, '.cache/whycode-scratch')
    await cp(join(parent, from), join(parent, to), { recursive: true, force: false, errorOnExist: true })
  })
  const fileSystems = original.map(server => f.a.connections.targetHost(server.target).io.fs)
  await assert.rejects(f.ssh.snapshotServers(f.journal, fork), /第二台复制中断/)
  await assert.rejects(fileSystems[0]!.stat(forkFiles[0]!), { code: 'ENOENT' })
  await f.ssh.snapshotServers(f.journal, fork)
  for (const [i, fs] of fileSystems.entries()) {
    assert.notEqual(forkFiles[i], sourceFiles[i])
    assert.ok(JSON.stringify(fork.initialMessages).includes(forkFiles[i]!))
    assert.equal(await fs.readFile(forkFiles[i]!, 'utf8'), 'updated-' + i)
  }
  const branch = f.start(async () => finalStream('完成'), fork)
  await branch.session.restoreCheckpoint('fork-0', 'files')
  assert.ok(f.events.some(event => event.type === 'checkpoint-restored' && event.ok))
  for (const [i, fs] of fileSystems.entries()) {
    await assert.rejects(fs.stat(forkFiles[i]!), { code: 'ENOENT' })
    assert.equal(await fs.readFile(sourceFiles[i]!, 'utf8'), 'updated-' + i)
  }
  await change(sshBinding([f.other], [{ ...f.first, scratchId: f.journal.sessionId }]))
  const promoted = await f.store.fork(f.journal, start.turnId, scratchParent)
  const current = promoted.metadataSnapshot.workspace
  assert.ok(current.mode === 'ssh')
  assert.equal(current.target, f.other.target)
  assert.notEqual(current.scratchId, f.other.scratchId)
  assert.equal(current.pendingCleanup, undefined)
  assert.deepEqual(promoted.sshBaseline, sshServers(current))
})

async function managed(t: TestContext, prepare = true) {
  const f = await sessionServers(t)
  const { runtime, change } = f.start(async () => finalStream('结束'))
  const commands = new CommandSessionManager(join(f.a.root, 'commands'))
  const terminals = new TerminalSessions()
  const { sessionId } = f.journal
  const { runtimeId } = runtime
  t.after(async () => {
    terminals.closeOwner({ runtimeId })
    await commands.shutdown()
  })
  const services = {
    workspaces: f.ssh, commands, terminals, runtime: () => runtime, closing: () => false, idle: () => {},
    releaseView: async () => {}, changePrimary: async () => {}, attachSession: async () => {},
    save: async (_runtime: DesktopSessionRuntime, workspace: SshWorkspace) => {
      await change(workspace)
      f.ssh.describe(runtime)
    },
  }
  const remove = (target: string, keepFiles = false) =>
    manageSessionServers({ action: 'session-remove', runtimeId, target, keepFiles }, services)
  const add = () => manageSessionServers({ action: 'session-add', runtimeId, members: [
    { target: f.other.target, selectedDirectory: f.other.workingDirectory },
  ] }, services)
  await add()
  const members = sshServers(runtime.ssh!.current())
  if (prepare) for (const member of members) {
    await runtime.ssh!.agent().prepare(member, new AbortController().signal)
    const file = runtime.ssh!.paths(member).mainDirectory + '/keep.txt'
    await f.a.connections.targetHost(member.target).io.fs.writeFile(file, member.label)
  }
  return { ...f, runtime, members, runtimeId, sessionId, commands, terminals, services, remove, add }
}

it('旧项目 MCP 关闭失败仍返回已提交的成员并执行项目归组', async t => {
  const { members, services, remove, sessionId, store } = await managed(t, false)
  const attach = t.mock.method(services, 'attachSession')
  services.changePrimary = async () => { throw new Error('MCP 关闭失败') }
  const result = await remove(members[0]!.target)
  assert.ok(result.ok)
  assert.match(result.warning!, /已移除.*MCP 关闭失败/)
  assert.equal(result.workspace!.target, members[1]!.target)
  assert.deepEqual(result.workspace, (await store.open(sessionId)).workspace)
  assert.deepEqual(attach.mock.calls[0]!.arguments, [sessionId, result.workspace])
})

it('移除没有临时目录的离线成员不请求清理，重新从组加入也不连接', async t => {
  const { a, ssh, second, other, runtime, remove, add } = await managed(t, false)
  a.connections.disconnect(second.id)
  const files = t.mock.method(a.connections, 'withFiles')
  const connect = t.mock.method(a.connections, 'connect')
  const clear = t.mock.method(ssh.scratch, 'removeSession')
  assert.equal((await remove(other.target)).ok, true)
  assert.equal((await add()).ok, true)
  assert.equal((await remove(other.target, true)).ok, true)
  assert.equal(runtime.ssh!.current().pendingCleanup, undefined)
  assert.equal(connect.mock.callCount(), 0)
  assert.equal(files.mock.callCount(), 0)
  assert.equal(clear.mock.callCount(), 0)
})

it('移除前按会话和服务器统计后台任务和终端，确认后只停止和清理目标成员', async t => {
  const { a, ssh, sessionId, runtimeId, runtime, commands, terminals, members, services, remove, store } = await managed(t)
  for (const server of members) {
    const workspace = { mode: 'ssh' as const, ...server }
    const workspaceIO = ssh.io(workspace)
    const cwd = server.workingDirectory
    await commands.start({ command: 'sleep 60', sessionId, cwd, workspaceIO, server })
    await terminals.create({ windowId: 1, sessionId, runtimeId, target: server.target },
      async () => cwd, () => {}, () => {}, () => ssh.terminal({ workspace }, cwd))
  }
  const [primary, retained] = members
  const target = primary!.target
  const stats = await manageSessionServers({ action: 'session-usage', runtimeId, target }, services)
  assert.deepEqual(stats, { ok: true, usage: { tasks: 1, terminals: 1 } })
  assert.equal((await remove(target)).ok, true)
  assert.equal(terminals.activeCount({ sessionId }), 1)
  assert.equal(terminals.activeCount({ sessionId, target }), 0)
  const tasks = await commands.list(sessionId)
  assert.equal(tasks.find(task => task.server?.target === target)?.status, 'stopped')
  assert.equal(tasks.find(task => task.server?.target === retained!.target)?.status, 'running')
  assert.equal(a.connections.isTargetConnected(target), true)
  await assert.rejects(a.connections.targetHost(target).io.fs.stat(runtime.ssh!.paths(primary!).rootDirectory), { code: 'ENOENT' })
  const current = runtime.ssh!.current()
  assert.equal(current.target, retained!.target)
  assert.equal(await runtime.workspaceIO!.fs.readFile(runtime.workspaceScratch!.mainDirectory + '/keep.txt', 'utf8'), 'rank1')
  assert.deepEqual((await store.open(sessionId)).metadataSnapshot.workspace, current)
  await assert.rejects(remove(current.target), /至少需要保留一台/)
})

it('失败可仅移除，重新加入获得新目录，整会话清理失败后只重试失败项', async t => {
  const { a, other, members, sessionId, runtime, remove, add, ssh, store } = await managed(t)
  const { target } = other
  const old = runtime.ssh!.paths(members[1]!)
  const failure = t.mock.method(ssh.scratch, 'removeSession', async () => { throw new Error('离线') })
  assert.deepEqual(await remove(target), { ok: false, cleanupFailed: true, error: '离线' })
  assert.equal(sshServers(runtime.ssh!.current()).length, 2)
  assert.equal((await remove(target, true)).ok, true)
  assert.equal(failure.mock.callCount(), 1)
  failure.mock.restore()
  await add()
  const next = runtime.ssh!.current().additional![0]!
  await runtime.ssh!.agent().prepare(next, new AbortController().signal)
  const current = runtime.ssh!.current()
  assert.equal(current.pendingCleanup?.[0]?.scratchId, members[1]!.scratchId)
  const fs = a.connections.targetHost(target).io.fs
  await assert.rejects(fs.stat(runtime.ssh!.paths(next).mainDirectory + '/keep.txt'), { code: 'ENOENT' })
  assert.equal(await fs.readFile(old.mainDirectory + '/keep.txt', 'utf8'), 'rank1')
  assert.deepEqual((await store.open(sessionId)).metadataSnapshot.workspace, current)
  const original = ssh.scratch.removeSession.bind(ssh.scratch)
  const removal = t.mock.method(ssh.scratch, 'removeSession', async (id: string, server: string, home?: string) => {
    if (id === members[1]!.scratchId) throw new Error('连接中断')
    return original(id, server, home)
  })
  const result = await ssh.removeScratch(sessionId, current).then(() => assert.fail(), (error: unknown) => error)
  assert.ok(result instanceof Error && 'cleaned' in result && Array.isArray(result.cleaned))
  assert.deepEqual(result.cleaned, [sessionId, next.scratchId])
  removal.mock.restore()
  await runtime.journal!.releaseSshScratch(result.cleaned)
  runtime.ssh!.invalidateScratch()
  const released = (await store.open(sessionId)).workspace
  assert.ok(released.mode === 'ssh')
  assert.equal(released.scratchKeys, undefined)
  assert.deepEqual(released.pendingCleanup, current.pendingCleanup)
  await runtime.ssh!.agent().prepare(members[0]!, new AbortController().signal)
  const recreated = runtime.ssh!.paths(members[0]!).mainDirectory
  assert.ok((await runtime.workspaceIO!.fs.stat(recreated)).isDirectory())
  const retries = t.mock.method(ssh.scratch, 'removeSession')
  await ssh.removeScratch(sessionId, (await store.open(sessionId)).workspace)
  assert.deepEqual(retries.mock.calls.map(call => call.arguments[0]), [sessionId, members[1]!.scratchId])
  await assert.rejects(runtime.workspaceIO!.fs.stat(recreated), { code: 'ENOENT' })
  await assert.rejects(fs.stat(old.rootDirectory), { code: 'ENOENT' })
})

it('上传文件归属当前成员，分支按新目录投影，重新加入不回填旧文件', async t => {
  const f = await managed(t)
  const { runtime, journal, store, a, sessionId } = f
  const server = f.members[1]!
  const path = join(a.root, 'rank1-only.txt')
  await writeFile(path, '只给 rank1')
  const fs = a.connections.targetHost(server.target).io.fs
  const { files } = await uploadFileAttachments([{ kind: 'path', path }], {
    scratch: runtime.ssh!.paths(server).mainDirectory, directory: journal.attachmentDirectory,
    io: a.connections.io(server.target), serverKey: server.scratchId,
  }, new AbortController().signal)
  const inputId = randomUUID()
  const prompts: string[] = []
  await journal.recordUserInputWithId(inputId, '读取文件', true, [], [], [], [], undefined, undefined, undefined, files)
  const reply: Parameters<typeof languageModel>[0] = async ({ prompt }) => {
    prompts.push(JSON.stringify(prompt))
    return finalStream('收到')
  }
  const { session } = f.start(reply)
  assert.equal(await session.handleUserMessage('读取文件', false, [], inputId, [], [], 'native', undefined, files), 'completed')
  const start = f.events.find(event => event.type === 'turn-start')
  assert.ok(start)
  await journal.recordViewEvents([{ type: 'core-event', event: {
    type: 'work-finished', durationMs: 1, outcome: 'completed', forkTurnId: start.turnId,
  } }])
  const fork = await store.fork(journal, start.turnId, scratchParent)
  const copy = f.start(reply, await store.open(fork.sessionId))
  const copied = copy.runtime.ssh!.current().additional![0]!
  assert.notEqual(copied.scratchId, server.scratchId)
  await copy.runtime.ssh!.agent().prepare(copied, new AbortController().signal)
  const relative = '/Main/attachments/' + files[0]!.id + '/rank1-only.txt'
  assert.equal(await fs.readFile(copy.runtime.ssh!.paths(copied).rootDirectory + relative, 'utf8'), '只给 rank1')
  assert.equal(await copy.session.handleUserMessage('分支'), 'completed')
  assert.ok(prompts[0]!.includes(server.scratchId + relative))
  assert.ok(prompts[1]!.includes(copied.scratchId + relative))
  assert.equal((await f.remove(server.target)).ok, true)
  await f.add()
  const next = runtime.ssh!.current().additional![0]!
  await runtime.ssh!.agent().prepare(next, new AbortController().signal)
  await assert.rejects(fs.stat(runtime.ssh!.paths(next).rootDirectory + relative), { code: 'ENOENT' })
  const resumed = f.start(reply, await store.open(sessionId))
  assert.equal(await resumed.session.handleUserMessage('重连'), 'completed')
  assert.match(prompts[2]!, /所属服务器已移除/)
  assert.ok(!prompts[2]!.includes(next.scratchId + relative))
})

it('离线打开服务器组时保留主服务器和目录，编辑或删除组不改变已有会话', async t => {
  const { a, first, other, ssh, journal } = await sessionServers(t)
  const path = join(a.root, 'groups.json')
  const groups = new SshGroups(path, a.connections)
  const members = [first, other].map(({ target, workingDirectory, label }) => ({ target, selectedDirectory: workingDirectory, label }))
  const [saved] = await groups.save({ name: '训练集群', members })
  const raw = await readFile(path, 'utf8')
  assert.doesNotMatch(raw, /secret|privateKey|scratchId|password/)
  assert.deepEqual(await new SshGroups(path, a.connections).list(), [saved])
  await assert.rejects(groups.save({ name: '重复目标', members: [members[0]!, members[0]!] }), /只能加入一次/)
  await assert.rejects(groups.save({ name: '重复标签', members: members.map(item => ({ ...item, label: '同名' })) }), /不能重复/)
  await assert.rejects(groups.save({ name: '未知', members: [...members, { target: 'invalid', selectedDirectory: '' }] }), /确认/)
  const missing = await ssh.selectServers(members.map(item => ({ ...item, selectedDirectory: `${a.project}/missing` })))
  await assert.rejects(ssh.connect(missing), { code: 'ENOENT' })
  for (const { id } of await a.store.list()) a.connections.disconnect(id)
  const worktrees = new WorktreeManager(join(a.root, 'worktrees'))
  const selected = await prepareRuntimeWorkspace({ mode: 'ssh', members: saved!.members }, worktrees, ssh)
  assert.ok(selected.mode === 'ssh')
  assert.deepEqual(sshServers(selected).map(item => item.label), ['rank0', 'rank1'])
  const draft = join(a.root, 'draft.json')
  const runtimeId = randomUUID()
  await new NewSessionStateStore(draft).set({ runtimeId, workspace: selected })
  const reopened = new NewSessionStateStore(draft)
  await reopened.initialize()
  assert.deepEqual(reopened.value?.workspace, selected)
  await journal.updateSshWorkspace(selected)
  await groups.save({ ...saved!, name: '已改名', members: members.toReversed() })
  const [edited] = await new SshGroups(path, a.connections).list()
  assert.equal(edited?.name, '已改名')
  const next = await prepareRuntimeWorkspace({ mode: 'ssh', members: edited!.members }, worktrees, ssh)
  assert.ok(next.mode === 'ssh')
  assert.equal(next.target, other.target)
  assert.equal(next.workingDirectory, other.workingDirectory)
  assert.deepEqual(journal.metadataSnapshot.workspace, selected)
  assert.deepEqual(await groups.remove(saved!.id), [])
  assert.deepEqual(journal.metadataSnapshot.workspace, selected)
})
