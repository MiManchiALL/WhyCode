import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it } from 'node:test'
import { AgentSession, SessionStore } from '@whycode/core'
import { SubagentStorage } from './subagent-storage.ts'
import { createFixture, deferred, finalStream, languageModel, modelEntry, toolStream } from './subagent-test-fixture.ts'

it('父请求失败后，新问题接管仍在运行的子代理，收到结果后在同一回合收尾', { timeout: 30_000 }, async () => {
  const release = deferred<void>()
  const f = await createFixture([], async () => {
    await release.promise
    return finalStream('独立审查的证据')
  })
  const { service, runtime, parentJournal: journal, projectDir } = f
  const requests: string[] = []
  const turns: string[] = []
  const checkedAfterReply = deferred<void>()
  await runtime.session?.dispose()
  const parent = new AgentSession({
    model: modelEntry(languageModel(async call => {
      requests.push(call.prompt.flatMap(message => message.role === 'user'
        ? message.content.flatMap(part => part.type === 'text' ? [part.text] : [])
        : []).join('\n'))
      if (requests.length === 1) return toolStream('Subagent', {
        action: 'spawn', name: 'reviewer', description: '独立审查', prompt: '检查主进程',
      })
      if (requests.length === 2) throw new Error('模拟父请求失败')
      if (requests.length === 3) return finalStream('项目使用 React，审查还在进行。')
      return finalStream('已收到审查结果。')
    })),
    providerConfig: { apiKey: 'test' }, promptContext: { projectDir, osPlatform: 'win32' },
    sessionRecorder: journal, requestApproval: async () => ({ approved: true }),
    mainTools: service.createTools(runtime, journal, projectDir),
    loadSubagentCatalog: signal => service.definitions.snapshot(projectDir, runtime.workspaceIO, signal),
    runningSubagentActivationIds: () => service.runningActivationIds(journal.sessionId),
    getSubagentTurnState: async (turnId, inherited) => {
      const state = await service.turnState(journal.sessionId, turnId, inherited)
      if (requests.length === 3) checkedAfterReply.resolve()
      return state
    },
    pendingSubagentSettlements: () => service.pendingSettlements(journal),
    onSubagentSettlementDelivered: (item, receiver) => service.markSettlementDelivered(item, receiver),
    emit(event) {
      if (event.type === 'turn-start') turns.push(event.turnId)
    },
  })
  runtime.session = parent
  try {
    assert.equal(await parent.handleUserMessage('请审查代码'), 'error')
    assert.equal((await service.list(journal.sessionId))[0]?.status, 'running')
    const resumed = parent.handleUserMessage('这个项目用什么框架？')!
    await Promise.race([checkedAfterReply.promise, resumed])
    assert.match(requests[2]!, /这个项目用什么框架？.*<whycode-subagent-turn-state/s)
    assert.match(requests[2]!, /"remaining":1.*"subagent_id":"A1".*"status":"running"/)
    assert.equal(parent.isBusy, true)
    release.resolve()
    await f.waitForSettlements(1)
    parent.handleSubagentSettlement(f.settlements[0]!)
    assert.equal(await resumed, 'completed')
    assert.equal(turns.length, 2)
    assert.equal(requests.length, 4)
    assert.match(requests[3]!, /独立审查的证据.*"remaining":0,"subagents":\[\]/s)
    const manifest = await new SubagentStorage(f.sessionsRoot).manifestByRef(journal.sessionId, 'A1')
    assert.equal(manifest.activations[0]?.parentTurnId, turns[0])
    assert.equal(manifest.activations[0]?.deliveredToTurnId, turns[1])
    assert.equal(await parent.handleUserMessage('下一个问题'), 'completed')
    assert.doesNotMatch(requests[4]!, /whycode-subagent-turn-state/)
    assert.equal(requests[4]!.match(/独立审查的证据/g)?.length, 1)
  } finally {
    release.resolve()
    parent.abort()
    await parent.waitUntilIdle()
  }
})

it('编辑重发重新交付较早回合的结果，撤回本轮委派，冷读取和再次编辑遵循同一边界', async () => {
  const f = await createFixture(['上一轮留下的证据', '被编辑回合自身的证据'])
  const journal = f.parentJournal
  const store = new SessionStore(f.sessionsRoot)
  const [tool] = f.service.createTools(f.runtime, journal, f.projectDir)
  const spawn = (parentTurnId: string) => tool!.execute({
    action: 'spawn', name: 'explore', description: '调查', prompt: '核查证据',
  }, f.toolContext(parentTurnId, randomUUID()))
  await spawn('earlier-turn')
  await f.waitForSettlements(1)

  const requests: string[] = []
  let turnId = ''
  const parent = new AgentSession({
    model: modelEntry(languageModel(async (call) => {
      requests.push(JSON.stringify(call.prompt))
      if (requests.length === 1) {
        await spawn(turnId)
        await f.waitForSettlements(2)
        parent.handleSubagentSettlement(f.settlements[1]!)
      }
      return finalStream('已处理请求。')
    })),
    providerConfig: { apiKey: 'test' }, promptContext: { projectDir: f.projectDir, osPlatform: 'win32' },
    sessionRecorder: journal, requestApproval: async () => ({ approved: false }),
    pendingSubagentSettlements: () => f.service.pendingSettlements(journal),
    onSubagentSettlementDelivered: (item, receiver) => f.service.markSettlementDelivered(item, receiver),
    emit(event) {
      if (event.type === 'turn-start') turnId = event.turnId
      f.runtime.emit(event)
    },
  })
  f.runtime.session = parent
  const id = randomUUID()
  await journal.recordUserInputWithId(id, '汇总', true)
  assert.equal(await parent.handleUserMessage('汇总', false, [], id), 'completed')
  await f.runtime.timeline.flush()
  assert.match(requests.at(-1)!, /上一轮留下的证据/)
  assert.match(requests.at(-1)!, /被编辑回合自身的证据/)

  for (const text of ['重新汇总', '再次编辑']) {
    const prepared = await parent.prepareLatestTurnEdit(turnId, text)
    const cold = await store.open(journal.sessionId)
    const pending = []
    for await (const item of f.service.pendingSettlements(cold)) pending.push(item.resultText)
    assert.deepEqual(pending, ['上一轮留下的证据'])
    assert.equal(await prepared.startMain(), 'completed')
    await f.runtime.timeline.flush()
    assert.match(requests.at(-1)!, /上一轮留下的证据/)
    assert.doesNotMatch(requests.at(-1)!, /被编辑回合自身的证据/)
    const reopened = await store.open(journal.sessionId)
    assert.equal(reopened.initialMessages.filter(message =>
      typeof message.content === 'string' && message.content.includes('上一轮留下的证据')).length, 1)
  }
  await journal.recordSnapshot('compact', [{ role: 'assistant', content: '历史调查已汇总。' }])
  const compacted = await store.open(journal.sessionId)
  assert.equal((await f.service.pendingSettlements(compacted).next()).done, true)
})
