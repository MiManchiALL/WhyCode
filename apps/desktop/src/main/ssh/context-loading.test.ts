import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { it, type TestContext } from 'node:test'
import {
  AgentSession, SkillCatalogService, SubagentDefinitionCatalogService, type WorkspaceIO,
} from '@whycode/core'
import { sshFixture } from './ssh-test-fixture.ts'
import { RemoteProcess } from './process.ts'
import { deferred, languageModel, modelEntry, finalStream } from '../subagent-test-fixture.ts'

it('SSH 连续对话按当前文件生成请求，正文读取失败释放句柄，后续轮次可恢复', async t => {
  const env = await sshFixture(t)
  await env.store.trust(env.id, env.fingerprint)
  await writeFile(join(env.root, 'project/.git'), 'fixture')
  const skillRoot = join(env.root, '.whycode/skills/.system')
  for (let index = 0; index < 10; index++) {
    const name = `skill-${index}`
    await mkdir(join(skillRoot, name, 'scripts/resources'), { recursive: true })
    await writeFile(join(skillRoot, name, 'SKILL.md'), document(name, 'First instruction'))
  }
  const firstFile = join(skillRoot, 'skill-0/SKILL.md')
  const firstStat = await stat(firstFile)

  await env.connections.withFiles(env.id, async fs => {
    let skillReads = 0
    let openFiles = 0
    let peakOpenFiles = 0
    let failRead = false
    const io: WorkspaceIO = {
      identity: 'fixture-ssh', path: posix, platform: 'linux',
      fs: {
        ...fs,
        open: async (path, flags) => {
          const file = await fs.open(path, flags)
          if (path.endsWith('/SKILL.md')) skillReads++
          peakOpenFiles = Math.max(peakOpenFiles, ++openFiles)
          return {
            stat: () => file.stat(),
            read: (...args) => {
              if (failRead && path.endsWith('/skill-2/SKILL.md')) return Promise.reject(new Error('fixture read failed'))
              return file.read(...args)
            },
            close: async () => { await file.close(); openFiles-- },
          }
        },
      },
    }
    const requests: string[] = []
    const errors: string[] = []
    const progress: string[] = []
    const catalog = new SkillCatalogService({ homeDir: env.remoteRoot, workspaceIO: io })
    const definitions = new SubagentDefinitionCatalogService()
    const model = modelEntry(languageModel(async request => {
      assert.equal(openFiles, 0, '请求模型前所有预读句柄已关闭')
      const catalogText = request.prompt.flatMap(message => typeof message.content === 'string'
        ? [] : message.content.flatMap(part => part.type === 'text' ? [part.text] : []))
        .find(text => text.includes('<whycode-skill-catalog '))
      assert.ok(catalogText)
      requests.push(catalogText)
      return finalStream('你好')
    }))
    const providerConfig = { apiKey: 'fixture' }
    const session = new AgentSession({
      model, providerConfig, workspaceIO: io,
      onModelProgress: (stage, turnId) => { assert.ok(turnId); progress.push(stage) },
      promptContext: { projectDir: env.project, homeDir: env.remoteRoot, osPlatform: 'linux' },
      skillCatalog: catalog, loadSubagentCatalog: signal => definitions.snapshot(env.project, io, signal),
      emit: event => { if (event.type === 'error') errors.push(event.message) },
      requestApproval: async () => ({ approved: false }),
    })
    try {
      await session.setModelSelection(model, providerConfig, { reasoningEffort: 'default' }, 'upcoming-request')
      assert.equal(skillReads, 0)
      assert.equal(await session.handleUserMessage('你好'), 'completed')
      assert.deepEqual(progress, ['model-request-start', 'model-first-output'])
      assert.equal(skillReads, 10)
      assert.match(requests[0]!, /First instruction/)
      assert.match(requests[0]!, /- skill-1 \|/)

      // SFTP v3 只能看到秒级时间；等长且时间不变也不能沿用旧内容。
      await writeFile(firstFile, document('skill-0', 'Other instruction'))
      await utimes(firstFile, firstStat.atime, firstStat.mtime)
      await rm(join(skillRoot, 'skill-1'), { recursive: true })
      await mkdir(join(skillRoot, 'added'))
      await writeFile(join(skillRoot, 'added/SKILL.md'), document('added', 'New instruction'))
      failRead = true
      assert.equal(await session.handleUserMessage('再问一次'), 'completed')
      assert.match(requests[1]!, /Other instruction/)
      assert.match(requests[1]!, /- added \|/)
      assert.doesNotMatch(requests[1]!, /- skill-[12] \|/)
      assert.equal(openFiles, 0)

      failRead = false
      assert.equal(await session.handleUserMessage('继续'), 'completed')
      assert.match(requests[2]!, /- skill-2 \|/)
      assert.deepEqual(errors, [])
      assert.ok(peakOpenFiles > 1 && peakOpenFiles <= 8)
    } finally {
      await session.dispose()
      assert.equal(openFiles, 0)
    }
  })
})

function document(name: string, description: string): string {
  return `---\nname: ${name}\ndescription: ${description}\n---\nInstructions.`
}

it('停止后等已派发的目录和覆盖规则查询结束，不再读取定义或普通规则', { timeout: 10_000 }, async t => {
  const env = await sshFixture(t)
  await env.store.trust(env.id, env.fingerprint)
  const folder = join(env.root, 'project/.whycode/agents')
  await mkdir(folder, { recursive: true })
  await writeFile(join(env.root, 'project/AGENTS.md'), '项目指令')
  await Promise.all(Array.from({ length: 32 }, (_, i) =>
    writeFile(join(folder, `agent-${i}.md`), document(`agent-${i}`, '测试定义'))))
  await env.connections.withFiles(env.id, async fs => {
    const listing = deferred<void>(), override = deferred<void>(), release = deferred<void>()
    const opened: string[] = []
    const io: WorkspaceIO = {
      identity: 'fixture-ssh', path: posix, platform: 'linux',
      fs: {
        ...fs,
        readdir: async (path, options) => {
          const entries = await fs.readdir(path, options)
          listing.resolve()
          await release.promise
          return entries
        },
        open: async (path, flags) => {
          opened.push(path)
          override.resolve()
          await release.promise
          return fs.open(path, flags)
        },
      },
    }
    const stats = t.mock.method(io.fs, 'lstat')
    const definitions = new SubagentDefinitionCatalogService()
    const session = new AgentSession({
      workspaceIO: io, promptContext: { projectDir: env.project, osPlatform: 'linux' },
      providerConfig: { apiKey: 'fixture' }, emit: () => {}, requestApproval: async () => ({ approved: false }),
      model: modelEntry(languageModel(async () => assert.fail('取消后不能请求模型'))),
      loadSubagentCatalog: signal => definitions.snapshot(env.project, io, signal),
    })
    try {
      const pending = session.handleUserMessage('准备时停止')
      await Promise.all([listing.promise, override.promise])
      session.abort()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(session.isBusy, true)
      release.resolve()
      assert.equal(await pending, 'aborted')
      assert.deepEqual(stats.mock.calls.map(call => call.arguments[0]), [posix.join(env.project, '.whycode/agents')])
      assert.deepEqual(opened, [posix.join(env.project, 'AGENTS.override.md')])
    } finally {
      release.resolve()
      await session.dispose()
    }
  })
})

it('SSH 只复用本次摘要相同的正文，缓存淘汰和索引不完整时仍从磁盘读取', async t => {
  const env = await sshFixture(t, 'protocol')
  await env.connections.connect(env.id, env.fingerprint)
  const host = env.connections.host(env.id)
  const io = env.connections.io(host.target)
  const root = join(env.root, 'project/.agents/skills')
  await writeFile(join(env.root, 'project/.git'), 'fixture')
  const path = join(root, 'demo/SKILL.md')
  const original = document('demo', 'First')
  await mkdir(join(root, 'demo'), { recursive: true })
  await writeFile(path, original)
  const signature = createHash('sha256').update(original).digest('hex')
  let reply: unknown = [[{ directory: 'demo', document: Buffer.from(original).toString('base64') }]]
  t.mock.method(host.processes, 'spawn', () => {
    const child = new RemoteProcess(host.processes)
    queueMicrotask(() => {
      child.stdout.write(JSON.stringify(reply))
      child.finish(0)
    })
    return child
  })
  const open = t.mock.method(host.io.fs, 'open')
  const catalog = new SkillCatalogService({ workspaceIO: io })
  const snapshot = () => catalog.snapshot(env.project)
  const first = await snapshot()
  assert.equal(first.entries[0]?.content, original)
  reply = [[{ directory: 'demo', signature }]]
  assert.deepEqual(await snapshot(), first)
  assert.equal(open.mock.callCount(), 0)
  catalog.invalidate()
  assert.deepEqual(await snapshot(), first)
  assert.equal(open.mock.callCount(), 1)

  const changed = document('demo', 'Other')
  await writeFile(path, changed)
  reply = [null]
  assert.equal((await snapshot()).entries[0]?.content, changed)
  assert.equal(open.mock.callCount(), 2)
  assert.equal(first.entries[0]?.content, original)
  reply = [[]]
  assert.deepEqual((await snapshot()).entries, [])
  for (const invalid of [
    [[{ directory: '../escape', signature }]], [[{ directory: '/absolute', signature }]],
    [[{ directory: '.hidden/demo', signature }]], [[{ directory: 'demo', signature: 'abc' }]],
    [[{ directory: 'demo', document: 'QQ==' }]], [],
  ]) {
    reply = invalid
    await assert.rejects(snapshot())
  }
  assert.equal(open.mock.callCount(), 2)
})

it('Linux 组件的 Skill 摘要与逐项发现一致，新增、删除和等长改写在下一次快照生效', {
  skip: process.env.WHYCODE_SSH_INTEGRATION !== '1', timeout: 90_000,
}, async t => {
  const env = await sshFixture(t, true)
  await env.connections.connect(env.id, env.fingerprint)
  const host = env.connections.host(env.id)
  const io = env.connections.io(host.target)
  const options = { homeDir: env.remoteRoot, workspaceIO: io }
  const catalog = new SkillCatalogService(options)
  const reference = new SkillCatalogService({ ...options, workspaceIO: { ...io, indexSkillFiles: undefined } })
  await writeFile(join(env.root, 'project/.git'), 'fixture')
  const add = async (directory: string, name: string) => {
    const folder = join(env.root, directory, name)
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'SKILL.md'), document(name, 'First'))
  }
  const root = 'project/.agents/skills'
  for (const [dir, name] of [
    [root, 'z-last'], [root, 'a-first'], [root + '/a-first/nested', 'inner'],
    [root + '/.hidden', 'hidden'], [root + '/a/b/c/d/e/f', 'deep'],
    ['.whycode/skills', 'user'], ['.whycode/skills/.system', 'builtin'], ['.agents/skills', 'other'],
  ] as const) await add(dir, name)
  const path = join(env.root, root, 'a-first/SKILL.md')
  const saved = await stat(path)
  const expected = await reference.snapshot(env.project)
  const open = t.mock.method(host.io.fs, 'open')
  const directories = t.mock.method(host.io.fs, 'readdir')
  const first = await catalog.snapshot(env.project)
  assert.deepEqual(first, expected)
  assert.deepEqual(first.entries.map(entry => entry.name), ['a-first', 'z-last', 'inner', 'user', 'builtin', 'other'])
  const skillRoot = posix.join(env.project, '.agents/skills')
  assert.deepEqual(await once(host.processes.spawn('ln -s a-first linked', skillRoot), 'close'), [0])
  try {
    assert.deepEqual(await catalog.snapshot(env.project), first)
  } finally {
    assert.deepEqual(await once(host.processes.spawn('unlink linked', skillRoot), 'close'), [0])
  }
  assert.equal(open.mock.callCount(), 0)
  assert.equal(directories.mock.callCount(), 0)

  await writeFile(path, document('a-first', 'Other'))
  await utimes(path, saved.atime, saved.mtime)
  await rm(join(env.root, root, 'z-last'), { recursive: true })
  await add(root, 'added')
  const second = await catalog.snapshot(env.project)
  assert.equal(open.mock.callCount(), 2)
  assert.equal(directories.mock.callCount(), 0)
  assert.deepEqual(second, await reference.snapshot(env.project))
  assert.equal(second.entries[0]?.description, 'Other')
  assert.equal(first.entries[0]?.description, 'First')

  const small = { ...options, maxSnapshotBytes: Buffer.byteLength(first.entries[0]!.content) }
  const limited = await new SkillCatalogService(small).snapshot(env.project)
  assert.deepEqual(limited, await new SkillCatalogService({ ...small, workspaceIO: { ...io, indexSkillFiles: undefined } }).snapshot(env.project))
  assert.equal(limited.entries.length, 1)
  assert.match(limited.diagnostics[0]!.message, /总预算/)

  const large = document('a-first', 'Large') + 'x'.repeat(64 * 1024)
  await writeFile(path, large)
  open.mock.resetCalls()
  const cold = new SkillCatalogService(options)
  assert.equal((await cold.snapshot(env.project)).entries[0]?.content, large)
  assert.equal((await cold.snapshot(env.project)).entries[0]?.content, large)
  assert.equal(open.mock.callCount(), 1)

  // 两个父目录在 Linux 上路径不同，但英语排序权重相同。
  for (const name of ['b', 'y']) await add(root + '/e\u0301', name)
  for (const name of ['a', 'z']) await add(root + '/\u00e9', name)
  const grouped = await catalog.snapshot(env.project)
  assert.deepEqual(grouped.entries.filter(entry => entry.name.length === 1).map(entry => entry.name), ['b', 'y', 'a', 'z'])
  assert.deepEqual(grouped, await reference.snapshot(env.project))
})

async function unconfirmedStop(t: TestContext) {
  const env = await sshFixture(t, 'protocol')
  await env.connections.connect(env.id, env.fingerprint)
  await writeFile(join(env.root, 'project/.git'), 'fixture')
  const host = env.connections.host(env.id)
  const io = env.connections.io(host.target)
  const started = deferred<RemoteProcess>()
  const spawn = host.processes.spawn.bind(host.processes)
  t.mock.method(host.processes, 'spawn', () => {
    const child = spawn('cat', env.project)
    child.once('spawn', () => started.resolve(child))
    return child
  })
  const request = host.processes.request.bind(host.processes)
  t.mock.method(host.processes, 'request', async (packet: Record<string, unknown>) => {
    if (packet.method === 'stop') throw new Error('无法确认进程已停止')
    return request(packet)
  })
  return { env, host, io, started: started.promise }
}

it('远端无法确认索引停止时结束等待，报告未确认的状态并保留连接', { timeout: 8_000 }, async t => {
  const { env, host, io, started } = await unconfirmedStop(t)
  const errors: string[] = []
  const session = new AgentSession({
    workspaceIO: io, promptContext: { projectDir: env.project, osPlatform: 'linux' },
    providerConfig: { apiKey: 'fixture' }, skillCatalog: new SkillCatalogService({ workspaceIO: io }),
    model: modelEntry(languageModel(async () => assert.fail('取消后不能请求模型'))),
    emit: event => { if (event.type === 'error') errors.push(event.message) },
    requestApproval: async () => ({ approved: false }),
  })
  t.after(() => session.dispose())
  const pending = session.handleUserMessage('取消本轮')
  const child = await Promise.race([started, pending])
  assert.ok(child instanceof RemoteProcess, errors.join('\n'))
  session.abort()
  assert.equal(await pending, 'aborted')
  assert.equal(errors.length, 1)
  assert.match(errors[0]!, /确认.*停止/)
  assert.equal(child.closed, false)
  await host.processes.request({ method: 'ping' })
})

it('索引超时后远端拒绝停止，不等待退出也不改用 SFTP 重读', { timeout: 8_000 }, async t => {
  const { env, host, io, started } = await unconfirmedStop(t)
  const catalog = new SkillCatalogService({ homeDir: env.remoteRoot, workspaceIO: io })
  const lstat = t.mock.method(host.io.fs, 'lstat')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const failed = assert.rejects(catalog.snapshot(null), { code: 'WORKSPACE_OUTCOME_UNKNOWN', message: /确认.*停止/ })
  const child = await started
  // 让夹具应答已经发送的启动和标准输入请求，只推进索引的超时。
  await host.processes.request({ method: 'ping' })
  t.mock.timers.tick(30_000)
  await failed
  t.mock.timers.reset()
  assert.equal(lstat.mock.callCount(), 0)
  assert.equal(child.closed, false)
  await host.processes.request({ method: 'ping' })
})

it('停止 SSH 会话会结束正在核对目录的进程，保留连接和其他命令', {
  skip: process.env.WHYCODE_SSH_INTEGRATION !== '1', timeout: 90_000,
}, async t => {
  const env = await sshFixture(t, true)
  await env.connections.connect(env.id, env.fingerprint)
  await writeFile(join(env.root, 'project/.git'), 'fixture')
  const host = env.connections.host(env.id)
  const io = env.connections.io(host.target)
  const spawn = host.processes.spawn.bind(host.processes)
  const other = spawn('cat', env.project)
  await once(other, 'spawn')
  const started = deferred<RemoteProcess>()
  const mock = t.mock.method(host.processes, 'spawn', () => {
    const child = spawn('sleep 60', env.project)
    child.once('spawn', () => started.resolve(child))
    return child
  })
  const errors: string[] = []
  let requests = 0
  const definitions = new SubagentDefinitionCatalogService()
  const subagents = t.mock.method(definitions, 'snapshot')
  const open = t.mock.method(host.io.fs, 'open')
  const session = new AgentSession({
    workspaceIO: io, promptContext: { projectDir: env.project, osPlatform: 'linux' },
    providerConfig: { apiKey: 'fixture' },
    skillCatalog: new SkillCatalogService({ workspaceIO: io }),
    loadSubagentCatalog: signal => definitions.snapshot(env.project, io, signal),
    model: modelEntry(languageModel(async () => { requests++; return finalStream('ok') })),
    emit: event => { if (event.type === 'error') errors.push(event.message) },
    requestApproval: async () => ({ approved: false }),
  })
  try {
    const pending = session.handleUserMessage('中止本轮')
    const child = await started.promise
    session.abort()
    assert.equal(await pending, 'aborted')
    // Skill 索引尚未返回时，首步的另外两类配置就已开始读取。
    assert.ok(open.mock.calls.some(call => call.arguments[0].endsWith('/AGENTS.override.md')))
    assert.equal(subagents.mock.callCount(), 1)
    assert.ok(child.closed)
    assert.equal(requests, 0)
    assert.deepEqual(errors, [])
    assert.equal(other.closed, false)
    mock.mock.restore()
    assert.equal(await session.handleUserMessage('下一轮'), 'completed')
    assert.equal(requests, 1)
  } finally {
    await other.terminate()
    await session.dispose()
  }
})
