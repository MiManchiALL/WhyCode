import assert from 'node:assert/strict'
import { once } from 'node:events'
import { access, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { it } from 'node:test'
import { uploadFileAttachments } from '@whycode/core'
import { claimSshScratch, serverViewKey, sshServers } from '@whycode/core/ssh'
import { DesktopSessionRuntime } from '../desktop-session-runtime.ts'
import { prepareRuntimeWorkspace } from '../runtime-workspace.ts'
import { DesktopSessionRepository } from '../session-repository.ts'
import { SessionScratchManager } from '../session-scratch.ts'
import { stageSessionDeletion } from '../session-deletion.ts'
import { finalStream, toolStream } from '../subagent-test-fixture.ts'
import { WorktreeManager } from '../worktree-manager.ts'
import { SshConnections } from './connections.ts'
import { scratchParent } from './scratch.ts'
import { sessionServers } from './session-test-fixture.ts'
import { sshFixture } from './ssh-test-fixture.ts'
import { SshConnectionStore } from './store.ts'
import { SshWorkspaces } from './workspaces.ts'

it('意外断线后并发工作区访问共用一次恢复，同一成员只准备一次目录', async t => {
  const f = await sessionServers(t)
  const { runtime } = f.start(async () => finalStream('完成'))
  const { connections, id } = f.a
  const host = connections.host(id)
  const closed = once(host.client, 'close')
  host.client.end()
  await closed
  const agent = runtime.ssh!.agent()
  const opened: string[] = []
  connections.on('connected', id => opened.push(id))
  const scratch = t.mock.method(f.ssh, 'ensureScratch')
  const prepare = () => agent.prepare(f.first, new AbortController().signal)
  await Promise.all([prepare(), prepare()])
  assert.deepEqual(opened, [id])
  assert.equal(scratch.mock.callCount(), 1)
})

it('新建 SSH 会话从本地读取已核验的账号和目录，不等待连接、不触发重连或解密密码', async t => {
  const env = await sshFixture(t, 'protocol')
  const { connections, id, project, root } = env
  const worktrees = new WorktreeManager(join(root, 'worktrees'))
  const ssh = new SshWorkspaces(connections)
  await env.store.trust(id, env.fingerprint)
  const target = await connections.verifiedTarget(id)
  const request = { mode: 'ssh', target, selectedDirectory: project }
  const select = () => prepareRuntimeWorkspace(request, worktrees, ssh)
  await assert.rejects(select(), /请先连接一次服务器/)
  await connections.connect(id)
  const host = connections.host(id)
  const expected = await ssh.select(target, project)
  assert.notEqual(expected.home, expected.workingDirectory)
  const stat = t.mock.method(host.io.fs, 'stat')
  assert.deepEqual(await select(), expected)
  assert.equal(stat.mock.callCount(), 0)
  const closed = once(host.client, 'close')
  host.client.end()
  await closed
  assert.equal(connections.status(id), 'interrupted')
  const resume = t.mock.method(connections, 'resume')
  assert.deepEqual(await select(), expected)
  assert.equal(connections.status(id), 'interrupted')
  connections.disconnect(id)
  const connecting = connections.connect(id)
  assert.equal(connections.status(id), 'connecting')
  assert.deepEqual(await select(), expected)
  await connecting
  connections.disconnect(id)
  assert.deepEqual(await select(), expected)
  assert.equal(resume.mock.callCount(), 0)
  assert.equal(connections.status(id), 'disconnected')

  const saved = await env.store.get(id)
  await connections.save({ ...saved.connection, secret: saved.secret, rememberSecret: true })
  const locked = new SshConnectionStore(join(root, 'connections.json'), {
    isAvailable: () => false, encrypt: () => assert.fail(), decrypt: () => assert.fail(),
  })
  const offline = new SshWorkspaces(new SshConnections(locked, connections.resources))
  assert.deepEqual(await prepareRuntimeWorkspace(request, worktrees, offline), expected)
  await assert.rejects(prepareRuntimeWorkspace({ ...request, target: 'unknown' }, worktrees, offline), /连接不存在/)
  for (const selectedDirectory of ['', 'relative', '/x/../y', '/data\0file']) {
    await assert.rejects(prepareRuntimeWorkspace({ ...request, selectedDirectory }, worktrees, offline))
  }
})

it('离线单机纯对话和失败的工具调用在重启后只删除本地，不打开 SFTP', async t => {
  const f = await sessionServers(t)
  const { a, first, journal } = f
  a.connections.disconnect(a.id)
  const channels = t.mock.fn()
  a.sftp.on('open', channels)
  let step = 0
  const { session } = f.start(async () => ++step === 2
    ? toolStream('ReadFile', { path: 'no-access' }) : finalStream('继续分析'))
  assert.equal(await session.handleUserMessage('你好'), 'completed')
  assert.equal(await session.handleUserMessage('读文件'), 'completed')
  assert.match(String(f.events.find(event => event.type === 'tool-end')?.result), /当前未连接/)
  await session.dispose()
  const { sessionId } = journal
  const sessions = new DesktopSessionRepository(join(a.root, 'sessions'))
  const [summary] = await sessions.list()
  assert.ok(summary?.workspace?.mode === 'ssh')
  const { workspace } = summary
  assert.deepEqual(workspace, first)
  const deletion = await stageSessionDeletion({
    sessionId, sessions, commandSessions: { removeSession: async () => {} },
    scratch: new SessionScratchManager(join(a.root, 'scratch')),
    onBeforeMarkDeleting: () => f.ssh.removeScratch(sessionId, workspace),
  })
  assert.deepEqual(await deletion.finish(), { deleted: true })
  assert.equal(channels.mock.callCount(), 0)
  assert.equal((await sessions.list()).length, 0)
  await assert.rejects(access(join(a.root, 'sessions', sessionId)), { code: 'ENOENT' })
})

it('首条附件随准备记录发布临时目录归属，建立会话日志后仍能清理远端文件', async t => {
  const { a, ssh, multi } = await sessionServers(t)
  const runtime = new DesktopSessionRuntime({ workspace: multi, modelId: null, emit: () => {} })
  const sessionId = runtime.runtimeId
  const root = join(a.root, 'uploads')
  const sessions = new DesktopSessionRepository(root)
  const path = join(a.root, 'input.txt')
  await writeFile(path, '测试文件')
  const workspace = claimSshScratch(multi, serverViewKey(multi))
  await sessions.preparations.register({
    sessionId, workspace, modelId: 'test:ssh', reasoningEffort: 'default', lastUserText: '上传',
  }, async directory => {
    const remote = await ssh.prepare(runtime)
    assert.ok(remote)
    await uploadFileAttachments([{ kind: 'path', path }], {
      directory, scratch: remote.scratch.mainDirectory, io: runtime.workspaceIO!, serverKey: serverViewKey(multi),
    }, new AbortController().signal)
  })
  const [ready] = await new DesktopSessionRepository(root).list()
  assert.ok(ready && 'preparing' in ready && ready.preparing && ready.workspace.mode === 'ssh')
  assert.deepEqual(ready.workspace.scratchKeys, ['initial'])
  const journal = await sessions.create(ready.workspace, 'test:ssh', { sessionId })
  await sessions.preparations.finish(sessionId)
  const cold = await new DesktopSessionRepository(root).prepareResume(sessionId)
  const scratch = join(a.root, '.cache/whycode-scratch', sessionId)
  await access(join(scratch, 'Main/attachments'))
  a.connections.disconnect(a.id)
  await ssh.removeScratch(journal.sessionId, cold.workspace)
  await assert.rejects(access(scratch), { code: 'ENOENT' })
  await access(path)
})

it('服务器组只访问第二台，分支和冷删除都跳过从未使用的离线首台', async t => {
  const f = await sessionServers(t)
  const { a, b, journal, other } = f
  a.connections.disconnect(a.id)
  let step = 0
  const { session, change } = f.start(async () => step++ === 0
    ? toolStream('ListDir', { path: '.', server: 'rank1' }) : finalStream('完成'))
  await change(f.multi)
  assert.equal(await session.handleUserMessage('只看第二台'), 'completed')
  const start = f.events.find(event => event.type === 'turn-start')
  assert.ok(start)
  await journal.recordViewEvents([{ type: 'core-event', event: {
    type: 'work-finished', durationMs: 1, outcome: 'completed', forkTurnId: start.turnId,
  } }])
  const fork = await f.store.fork(journal, start.turnId, scratchParent)
  const snapshot = t.mock.method(f.ssh, 'snapshot', async () => {})
  await f.ssh.snapshotServers(journal, fork)
  assert.equal(snapshot.mock.callCount(), 1)
  assert.equal(snapshot.mock.calls[0]!.arguments[1], other.scratchId)
  const branch = (await f.store.open(fork.sessionId)).workspace
  assert.ok(branch.mode === 'ssh')
  assert.deepEqual(branch.scratchKeys, [branch.additional![0]!.scratchId])
  assert.notEqual(branch.additional![0]!.scratchId, other.scratchId)

  await session.dispose()
  a.connections.disconnect(f.second.id)
  await a.connections.removeLocal(a.id)
  const cold = new DesktopSessionRepository(join(a.root, 'sessions'))
  const summary = (await cold.list()).find(item => item.sessionId === journal.sessionId)
  assert.ok(summary?.workspace?.mode === 'ssh')
  const { workspace } = summary
  assert.deepEqual(workspace.scratchKeys, [other.scratchId])
  const path = join(b.root, '.cache/whycode-scratch', other.scratchId)
  await access(path)
  const deleted = await stageSessionDeletion({
    sessionId: journal.sessionId, sessions: cold, commandSessions: { removeSession: async () => {} },
    scratch: new SessionScratchManager(join(a.root, 'scratch')),
    onBeforeMarkDeleting: () => f.ssh.removeScratch(journal.sessionId, workspace),
  })
  assert.deepEqual(await deleted.finish(), { deleted: true })
  await assert.rejects(access(path), { code: 'ENOENT' })
  await assert.rejects(access(join(a.root, 'sessions', journal.sessionId)), { code: 'ENOENT' })
})

it('首次访问先检查远端目录，创建中断仍有清理记录，并发准备和再次访问不重复登记', async t => {
  const f = await sessionServers(t)
  const { a, first, journal } = f
  const { runtime, change } = f.start(async () => finalStream('完成'))
  const signal = new AbortController().signal
  const agent = runtime.ssh!.agent()
  await change({ ...first, home: '/different' })
  await assert.rejects(agent.prepare(agent.current(), signal), /用户主目录已变化/)
  await writeFile(join(a.root, 'project/file'), '普通文件')
  await change({ ...first, workingDirectory: a.project + '/file' })
  await assert.rejects(agent.prepare(agent.current(), signal), /请选择远端文件夹/)
  assert.equal(agent.current().scratchKeys, undefined)

  await change(f.multi)
  const members = sshServers(agent.current())
  const fs = a.connections.host(a.id).io.fs
  const fail = t.mock.method(fs, 'mkdir', async () => { throw new Error('中断') })
  await assert.rejects(agent.prepare(first, signal), /中断/)
  fail.mock.restore()
  const cold = await f.store.open(journal.sessionId)
  assert.ok(cold.workspace.mode === 'ssh')
  assert.deepEqual(cold.workspace.scratchKeys, ['initial'])
  await Promise.all(members.map(member => agent.prepare(member, signal)))
  runtime.ssh!.invalidateScratch()
  await Promise.all(members.map(member => agent.prepare(member, signal)))
  const claims = (await journal.readEntriesSnapshot()).filter(entry => entry.type === 'ssh-scratch')
  assert.deepEqual(claims.map(entry => entry.serverKey), ['initial', f.other.scratchId])
  assert.deepEqual((await f.store.open(journal.sessionId)).workspace, agent.current())
})
