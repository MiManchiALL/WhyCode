import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { it } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { CommandSessionManager, type CoreEvent } from '@whycode/core'
import {
  createFixture as createSubagentFixture, finalStream, type languageModel, toolCallsStream, toolStream,
} from '../subagent-test-fixture.ts'
import { sessionServers } from './session-test-fixture.ts'

it('两台独立 SSH 服务器使用同一路径，文件、审批、检查点、回滚和临时目录分别归属正确成员', async t => {
  const f = await sessionServers(t)
  const files = [f.a, f.b].map(env => join(env.root, 'project', 'test.txt'))
  await Promise.all(files.map((file, i) => writeFile(file, 'initial-' + i)))
  let steps = 0
  const { session, change } = f.start(async ({ prompt, tools }) => {
    if (steps++ === 0) {
      const tool = tools?.find(tool => tool.name === 'WriteFile')
      assert.ok(tool?.type === 'function' && tool.inputSchema.required?.includes('server'))
      const system = String(prompt[0]?.content)
      assert.match(system, /"server":"rank1"/)
      assert.doesNotMatch(system, /SHA256:|未连接|已连接/)
      return toolCallsStream([0, 1].map(i => ({
        input: { path: 'test.txt', content: 'updated-' + i, server: 'rank' + i },
        toolName: 'WriteFile', toolCallId: 'write-' + i,
      })))
    }
    return finalStream('完成')
  })
  await change(f.multi)
  assert.equal(await session.handleUserMessage('分别更新两台机器上的文件'), 'completed', JSON.stringify(f.events.filter(event => event.type === 'error')))
  assert.deepEqual(await Promise.all(files.map(file => readFile(file, 'utf8'))), ['updated-0', 'updated-1'])
  const approvals = f.approvals.flatMap(request => request.items?.map(item => item.input) ?? [request.input])
  assert.equal(approvals.length, 2)
  assert.match(JSON.stringify(approvals[0]), /rank[01]/)
  assert.match(JSON.stringify(approvals[1]), /rank[01]/)
  const stats = f.events.findLast(event => event.type === 'turn-file-changes')
  assert.ok(stats?.type === 'turn-file-changes')
  assert.deepEqual(stats.changes.map(change => change.ssh?.label), ['rank0', 'rank1'])
  await writeFile(files[1]!, 'conflict')
  assert.equal((await session.checkCheckpointRestore('write-0', 'files')).ok, false)
  assert.equal(await readFile(files[0]!, 'utf8'), 'updated-0')
  await writeFile(files[1]!, 'updated-1')
  await session.restoreCheckpoint('write-0', 'files')
  assert.ok(f.events.some(event => event.type === 'checkpoint-restored' && event.ok))
  assert.deepEqual(await Promise.all(files.map(file => readFile(file, 'utf8'))), ['initial-0', 'initial-1'])
})

it('拒绝缺失、未知的目标，首台断开时命令只在指定的成员启动，ManageCommand 通过任务 ID 管理', async t => {
  const f = await sessionServers(t)
  const commands = new CommandSessionManager(join(f.a.root, 'tasks'))
  t.after(() => commands.shutdown())
  let step = 0
  const { session, change } = f.start(async ({ tools }) => {
    if (step++ === 0) {
      for (const name of ['ReadFile', 'ListDir', 'Glob', 'Grep', 'WriteFile', 'EditFile', 'RunCommand', 'Present']) {
        const tool = tools?.find(item => item.name === name)
        assert.ok(tool?.type === 'function' && tool.inputSchema.required?.includes('server'), name)
      }
      return toolCallsStream([
        { toolName: 'RunCommand', toolCallId: 'missing', input: { command: 'false' } },
        { toolName: 'RunCommand', toolCallId: 'unknown', input: { command: 'false', server: 'outside' } },
        { toolName: 'RunCommand', toolCallId: 'start', input: { command: 'sleep 60', runInBackground: true, server: 'rank1' } },
      ])
    }
    if (step === 2) {
      const tasks = await commands.list(f.journal.sessionId)
      assert.equal(tasks.length, 1)
      assert.equal(tasks[0]?.server?.target, f.other.target)
      return toolStream('ManageCommand', { action: 'stop', taskId: tasks[0]!.id }, 'stop')
    }
    return finalStream('结束')
  }, f.journal, commands)
  await change(f.multi)
  f.a.connections.disconnect(f.a.id)
  const spawn = t.mock.method(f.a.connections.host(f.second.id).processes, 'spawn')
  const result = await session.handleUserMessage('只在 rank1 上执行')
  assert.equal(result, 'completed', JSON.stringify(f.events.filter(event => event.type === 'error' || event.type === 'tool-end')))
  const ends = f.events.filter(event => event.type === 'tool-end')
  assert.equal(spawn.mock.callCount(), 1)
  assert.equal(spawn.mock.calls[0]!.arguments[1], f.b.project)
  assert.deepEqual(ends.map(item => item.isError), [true, true, false, false])
  assert.match(String(ends[0]!.result), /server/)
  assert.match(String(ends[1]!.result), /server/)
  assert.equal((await commands.list(f.journal.sessionId))[0]!.status, 'stopped')
})

it('已连接时对话和 ListServers 不创建临时目录，首次访问各自工作区时才分别创建', async t => {
  const f = await sessionServers(t)
  await f.journal.updateSshWorkspace(f.multi)
  const replies = [
    finalStream('你好'),
    toolStream('ListServers', {}, 'status'), finalStream('两台已连接'),
    toolStream('ListDir', { server: 'rank1', path: '.' }, 'list-1'), finalStream('已查看 rank1'),
    toolStream('ListDir', { server: 'rank0', path: '.' }, 'list-0'), finalStream('已查看 rank0'),
  ]
  const { runtime, session } = f.start(async () => replies.shift())
  const [first, second] = [f.first, f.other].map(member => ({
    fs: f.a.connections.targetHost(member.target).io.fs,
    paths: runtime.ssh!.paths(member),
  }))
  assert.ok(first && second)
  assert.notEqual(first.paths.rootDirectory, second.paths.rootDirectory)
  assert.equal(await session.handleUserMessage('你好'), 'completed')
  assert.equal(await session.handleUserMessage('查看服务器状态'), 'completed')
  await assert.rejects(first.fs.stat(first.paths.rootDirectory), { code: 'ENOENT' })
  await assert.rejects(second.fs.stat(second.paths.rootDirectory), { code: 'ENOENT' })

  assert.equal(await session.handleUserMessage('列出 rank1 的文件'), 'completed')
  assert.ok((await second.fs.stat(second.paths.mainDirectory)).isDirectory())
  await assert.rejects(first.fs.stat(first.paths.rootDirectory), { code: 'ENOENT' })
  assert.equal(await session.handleUserMessage('列出 rank0 的文件'), 'completed')
  assert.ok((await first.fs.stat(first.paths.mainDirectory)).isDirectory())
  assert.deepEqual(f.events.filter(event => event.type === 'tool-end').map(event => event.isError), [false, false, false])
})

it('全部服务器离线时仍能讨论、查询状态，不建立连接也不创建远端目录', async t => {
  const f = await sessionServers(t)
  await f.journal.updateSshWorkspace(f.multi)
  f.a.connections.disconnect(f.a.id)
  f.a.connections.disconnect(f.second.id)
  const connect = t.mock.method(f.a.connections, 'connect')
  const prepare = t.mock.method(f.ssh, 'ensureScratch')
  const steps: string[] = []
  const { session } = f.start(async ({ prompt }) => {
    steps.push(JSON.stringify(prompt))
    if (steps.length === 1 || steps.length === 4) return toolStream('ListServers', {}, 'members-' + steps.length)
    if (steps.length === 2) return toolStream('ReadFile', { server: 'rank1', path: 'test.txt' }, 'offline')
    return finalStream('依据已有的实验数据继续分析')
  }, await f.store.open(f.journal.sessionId))
  assert.equal(await session.handleUserMessage('查看连接状态，并讨论已有结果'), 'completed')
  assert.equal(steps.length, 3)
  assert.doesNotMatch(steps[0]!, /未连接|whycode-ssh-servers-delta version=/)
  assert.match(steps[0]!, /BTW 是临时问答。.*工具仅限 [^。]*ListServers。/)
  const results = f.events.filter(event => event.type === 'tool-end')
  assert.deepEqual(JSON.parse(String(results[0]!.result)), [
    { server: 'rank0', projectDir: f.a.project, status: '未连接' },
    { server: 'rank1', projectDir: f.b.project, status: '未连接' },
  ])
  assert.equal(results[1]!.result, '服务器 rank1 当前未连接，本次操作未执行。请等待用户重新连接。')
  const before = session.captureMessageSnapshot()
  const side: CoreEvent[] = []
  assert.equal(await session.handleBtwMessage({
    mode: 'btw', conversationId: randomUUID(), inputId: randomUUID(), turnIndex: 1, text: '查询服务器', history: [], attachments: [],
  }, { emit: event => side.push(event), onSettled: async () => {} }), 'completed')
  assert.equal(side.find(event => event.type === 'tool-end')?.result, results[0]!.result)
  assert.deepEqual(session.captureMessageSnapshot(), before)
  assert.equal(connect.mock.callCount(), 0)
  assert.equal(prepare.mock.callCount(), 0)
  const cleanup = t.mock.method(f.a.connections, 'withFiles')
  const cold = await f.store.open(f.journal.sessionId)
  await f.ssh.removeScratch(cold.sessionId, cold.workspace)
  assert.equal(cleanup.mock.callCount(), 0)
})

it('子代理沿用父会话的服务器选择，在目标成员上准备自己的目录并读取项目', { timeout: 60_000 }, async t => {
  const f = await sessionServers(t)
  await writeFile(join(f.b.root, 'project/only-rank1.txt'), 'b')
  const { runtime, session, change } = f.start(async () => finalStream('结束'))
  await change(f.multi)
  runtime.session = session
  runtime.modelId = 'test:subagent'
  const child = await createSubagentFixture([], async index => index === 0
    ? toolStream('ListDir', { server: 'rank1', path: '.' }) : finalStream('查询完成'))
  const tools = child.service.createTools(runtime, f.journal, f.first.workingDirectory)
  const launched = await tools[0]!.execute({
    action: 'spawn', name: 'explore', description: '检查训练目录', prompt: '列出 rank1 的文件',
  }, child.toolContext('turn-1', 'tool-1'))
  assert.equal(launched.isError, false, launched.data)
  await child.waitForSettlements(1)
  const settled = child.settlements[0]!
  assert.equal(settled.outcome, 'completed', settled.resultText)
  const directory = runtime.ssh!.paths(f.other).subagentsDirectory + '/' + settled.childSessionId
  assert.ok(String(child.modelCalls[0]!.prompt[0]!.content).includes(directory))
  assert.match(JSON.stringify(child.modelCalls[1]!.prompt), /only-rank1.txt/)
  assert.ok((await f.a.connections.targetHost(f.other.target).io.fs.stat(directory)).isDirectory())
  assert.deepEqual(runtime.ssh!.current().scratchKeys, [f.other.scratchId])
  await assert.rejects(runtime.workspaceIO!.fs.stat(runtime.workspaceScratch!.rootDirectory), { code: 'ENOENT' })
  await change(f.first)
  const resumed = await tools[0]!.execute({
    action: 'send', subagent_id: settled.subagentId, prompt: '确认还可用的服务器',
  }, child.toolContext('turn-2', 'tool-2'))
  assert.equal(resumed.isError, false, resumed.data)
  await child.waitForSettlements(2)
  assert.equal(child.settlements[1]!.outcome, 'completed')
  const request = child.modelCalls.at(-1)!
  assert.deepEqual(request.tools, child.modelCalls[0]!.tools)
  assert.match(JSON.stringify(request.prompt), /whycode-ssh-servers-delta version=.*removed.*rank1/)
})

it('成员在模型步骤间生效，首次升级后固定工具，断连不注入变更，冷恢复和回滚不撤销成员选择', async t => {
  const f = await sessionServers(t)
  const calls: Parameters<Parameters<typeof languageModel>[0]>[0][] = []
  const third = { ...f.other, target: 'not-configured', label: '临时节点', scratchId: randomUUID() }
  const stream: Parameters<typeof languageModel>[0] = async call => {
    calls.push(call)
    if (calls.length === 1) {
      await change(f.multi)
      return toolStream('ListDir', { path: '.' }, 'single')
    }
    if (calls.length === 2) {
      await change({ ...f.first, additional: [f.other, third] })
      return toolStream('ListServers', {}, 'members')
    }
    if (calls.length === 3) {
      f.a.connections.disconnect(f.second.id)
      return toolStream('ReadFile', { path: 'file', server: 'rank1' }, 'offline')
    }
    if (calls.length === 4) {
      await change(f.first)
      return toolStream('WriteFile', { path: 'test', content: 'bad', server: 'rank1' }, 'removed')
    }
    return finalStream('结束')
  }
  const { session, change } = f.start(stream)
  await change(f.multi)
  await change(f.first)
  assert.equal(await session.handleUserMessage('继续'), 'completed', JSON.stringify(f.events.filter(event => event.type === 'error')))
  assert.equal(calls.length, 5)
  const system = calls[1]!.prompt[0]
  assert.doesNotMatch(JSON.stringify(calls[0]!.tools), /ListServers|"server"/)
  assert.match(JSON.stringify(calls[1]!.tools), /ListServers/)
  assert.match(String(system!.content), /rank1/)
  for (const call of calls.slice(2)) {
    assert.deepEqual(call.tools, calls[1]!.tools)
    assert.deepEqual(call.prompt[0], system)
  }
  const updates = calls.map(call => JSON.stringify(call.prompt).match(/whycode-ssh-servers-delta version=/gu)?.length ?? 0)
  assert.deepEqual(updates, [0, 0, 1, 1, 2])
  assert.match(JSON.stringify(calls[2]!.prompt), /临时节点/)
  const results = f.events.filter(event => event.type === 'tool-end')
  assert.doesNotMatch(String(results[1]!.result), /scratch|homeDir|SHA256:/)
  assert.match(String(results[2]!.result), /服务器 rank1 当前未连接/)
  assert.match(String(results[3]!.result), /已移除/)
  assert.equal(f.approvals.length, 0)

  await f.journal.recordSnapshot('rollback', [])
  const cold = await f.store.open(f.journal.sessionId)
  assert.deepEqual(cold.metadataSnapshot.workspace, { ...f.first, scratchKeys: ['initial'] })
  const resumed = f.start(stream, cold)
  assert.equal(await resumed.session.handleUserMessage('恢复'), 'completed')
  assert.deepEqual(calls.at(-1)!.tools, calls[1]!.tools)
  assert.match(JSON.stringify(calls.at(-1)!.prompt), /removed.*rank1/)
})

it('新成员的项目指令随增量出现，首段不改写，离线时不误用同名旧成员的规则', async t => {
  const f = await sessionServers(t)
  await writeFile(join(f.a.root, 'project/AGENTS.md'), 'RULE_FOR_A')
  await writeFile(join(f.b.root, 'project/AGENTS.md'), 'RULE_FOR_B')
  const prompts: Parameters<Parameters<typeof languageModel>[0]>[0]['prompt'][] = []
  const { change, session } = f.start(async ({ prompt }) => {
    prompts.push(prompt)
    return finalStream('收到')
  })
  const temporary = { ...f.other, target: 'unused', scratchId: randomUUID(), label: '占位' }
  await change({ ...f.first, additional: [temporary] })
  assert.equal(await session.handleUserMessage('初始'), 'completed')
  await change(f.multi)
  assert.equal(await session.handleUserMessage('增加'), 'completed')
  assert.deepEqual(prompts[1]!.slice(0, prompts[0]!.length), prompts[0])
  const text = JSON.stringify(prompts[1])
  assert.match(text, /RULE_FOR_A.*whycode-ssh-servers-delta.*RULE_FOR_B/)
  const files = f.a.connections.host(f.second.id).io.fs
  const interrupted = t.mock.method(files, 'stat', async () => {
    // 等本批 SFTP 请求全部发出，在首个目录查询返回前断开连接。
    await setImmediate()
    f.a.connections.disconnect(f.second.id)
    throw new Error('读取指令时断线')
  })
  assert.equal(await session.handleUserMessage('离线'), 'completed')
  assert.ok(interrupted.mock.callCount() > 0)
  assert.equal(f.a.connections.isTargetConnected(f.other.target), false)
  assert.match(JSON.stringify(prompts[2]), /RULE_FOR_B/)
  assert.equal(JSON.stringify(prompts[2]).match(/whycode-ssh-servers-delta version/g)?.length, 1)
  await change({ ...f.first, additional: [{ ...f.other, scratchId: randomUUID() }] })
  assert.equal(await session.handleUserMessage('重新加入'), 'completed')
  const last = JSON.stringify(prompts.at(-1))
  assert.doesNotMatch(last.slice(last.lastIndexOf('whycode-ssh-servers-delta version')), /RULE_FOR_B/)
})
