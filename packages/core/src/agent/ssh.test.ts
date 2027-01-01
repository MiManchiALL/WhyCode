import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix } from 'node:path'
import { it, type TestContext } from 'node:test'
import { type ModelMessage } from 'ai'
import { AgentSession } from './session.ts'
import { SshStep } from './ssh.ts'
import { buildSystemPrompt } from '../prompts/system.ts'
import type { CoreEvent } from '../events.ts'
import type { ModelEntry } from '../providers/registry.ts'
import { SessionStore } from '../session/store.ts'
import { mockCompactionModel, summaryStream } from '../test-fixtures/compaction.ts'
import { localWorkspaceIO } from '../workspace/io.ts'
import { sshServers, type SshWorkspace } from '../workspace/ssh.ts'
import { isServerUpdate } from '../context/ssh-servers.ts'

it('单机 SSH 分支保留历史临时路径到当前副本的映射', () => {
  const workspace = { mode: 'ssh' as const, target: 'a', label: 'rank0', workingDirectory: '/project', home: '/home/a' }
  const step = new SshStep({
    current: () => workspace, scratch: () => ({ rootDir: '/new', workingDir: '/new/Main' }),
    connected: () => false, statuses: async () => new Map(), io: () => localWorkspaceIO,
    prepare: async () => {}, run: async () => assert.fail(),
  })
  const prompt = buildSystemPrompt(step.prompt({
    projectDir: '/project', osPlatform: 'linux', scratch: { rootDir: '/new', workingDir: '/new/Main', forkSourceRootDir: '/old' },
  }))
  assert.match(prompt, /\/old → \/new/)
})

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'whycode-ssh-compact-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const head: SshWorkspace = { mode: 'ssh', target: 'host-a', label: 'rank0', home: '/home/a', workingDirectory: '/a' }
  const other = { target: 'host-b', label: 'rank1', home: '/home/b', workingDirectory: '/b', scratchId: randomUUID() }
  const multi = { ...head, additional: [other] }
  const store = new SessionStore(directory)
  const journal = await store.create({ workspace: multi, modelId: 'test:ssh' })
  const events: CoreEvent[] = []
  let during = async () => {}
  const model = mockCompactionModel({
    doStream: async () => summaryStream('完成'),
    summarize: async () => {
      await during()
      return summaryStream('<summary>旧任务已完成。</summary>')
    },
  })
  const entry: ModelEntry = {
    id: 'test:ssh', displayName: 'SSH', provider: 'openai', protocol: 'openai-responses',
    capabilities: {
      supportsNativeTools: true, supportsImageInput: false, reasoningExposure: 'none',
      structuredOutput: 'tool-based', promptCaching: 'none', contextWindow: 150_000, maxOutput: 4_000,
    },
    create: () => model,
  }
  const io = { ...localWorkspaceIO, identity: 'ssh-test', platform: 'linux' as const, path: posix }
  function start(recorder = journal) {
    const session = new AgentSession({
      model: entry, providerConfig: { apiKey: 'test' }, sessionRecorder: recorder, workspaceIO: io,
      promptContext: { projectDir: head.workingDirectory, homeDir: head.home, osPlatform: 'linux' },
      emit: event => events.push(event), requestApproval: async () => ({ approved: false }), ssh: {
        current: () => {
          const current = recorder.metadataSnapshot.workspace
          assert.ok(current.mode === 'ssh')
          return current
        },
        scratch: member => {
          const rootDir = posix.join(member.home, member.scratchId ?? recorder.sessionId)
          return { rootDir, workingDir: posix.join(rootDir, 'Main') }
        },
        connected: () => false, statuses: async () => new Map(), io: () => io,
        prepare: async () => { throw new Error('离线') },
        run: async () => { throw new Error('离线') },
      },
    })
    t.after(() => session.dispose())
    return session
  }
  const session = start()
  assert.equal(await session.handleUserMessage('开始'), 'completed')
  await journal.updateSshWorkspace(head)
  assert.equal(await session.handleUserMessage('第一轮'), 'completed')
  const history = session.captureMessageSnapshot()
  assert.equal(history.filter(isServerUpdate).length, 1)
  const large: ModelMessage[] = Array.from({ length: 3 }, (_, i): ModelMessage[] => [
    { role: 'user', content: '旧任务 ' + i + 'x'.repeat(64_000) },
    { role: 'assistant', content: '旧任务完成。' },
  ]).flat()
  const delta = history.find(isServerUpdate)!
  session.restoreMessageSnapshot([...history.filter(item => item !== delta), ...large, delta])
  return {
    events, session, start, head, multi, journal, store, model, entry,
    during: (action: () => Promise<void>) => { during = action },
  }
}

for (const automatic of [false, true]) {
  it(`${automatic ? '自动' : '手动'}完整压缩前剔除服务器通知，快照提交时重建系统环境，剩单台也保留工具参数`, async t => {
    const f = await fixture(t)
    const single = { ...f.head, label: '压缩期间选择的节点' }
    f.during(() => f.journal.updateSshWorkspace(single))
    if (automatic) f.entry.capabilities.contextWindow = 50_000
    else await f.session.compactNow()
    assert.equal(await f.session.handleUserMessage('继续'), 'completed')
    assert.ok(f.events.some(event => event.type === 'context-compacted' && event.level === 'full'))
    assert.ok(f.model.summary.doStreamCalls.length)
    for (const call of f.model.summary.doStreamCalls) assert.doesNotMatch(JSON.stringify(call.prompt), /whycode-ssh-servers-delta/)
    assert.equal(f.session.captureMessageSnapshot().filter(isServerUpdate).length, 0)
    const request = f.model.regular.doStreamCalls.at(-1)!
    assert.match(String(request.prompt[0]!.content), /压缩期间选择的节点/)
    assert.doesNotMatch(String(request.prompt[0]!.content), /rank1/)
    assert.doesNotMatch(JSON.stringify(request.prompt.slice(1)), /whycode-ssh-servers-delta/)
    assert.ok(request.tools?.some(tool => tool.name === 'ListServers'))
    assert.deepEqual((await f.store.open(f.journal.sessionId)).sshBaseline, sshServers(single))
  })
}

it('完整压缩保存失败保留原系统环境与增量，冷恢复不重复注入', async t => {
  const f = await fixture(t)
  const before = f.session.captureMessageSnapshot()
  await f.journal.recordSnapshot('rollback', before)
  t.mock.method(f.journal, 'recordSnapshot', async () => { throw new Error('快照写入失败') })
  await f.session.compactNow()
  assert.ok(f.events.some(event => event.type === 'error' && event.message.includes('快照写入失败')))
  assert.deepEqual(f.session.captureMessageSnapshot().filter(isServerUpdate), before.filter(isServerUpdate))
  const cold = await f.store.open(f.journal.sessionId)
  assert.deepEqual(cold.sshBaseline, sshServers(f.multi))
  const resumed = f.start(cold)
  assert.equal(await resumed.handleUserMessage('恢复'), 'completed')
  assert.equal(resumed.captureMessageSnapshot().filter(isServerUpdate).length, 1)
  assert.match(String(f.model.regular.doStreamCalls.at(-1)!.prompt[0]!.content), /rank1/)
})
