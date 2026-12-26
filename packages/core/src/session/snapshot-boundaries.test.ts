import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import type { ModelMessage } from 'ai'
import { withUserTurn } from '../context/user-turn.ts'
import { emptyTaskPlanState } from '../tasks/types.ts'
import { localWorkspace } from '../workspace/types.ts'
import { buildLoadedSession } from './chain.ts'
import { readTranscript } from './transcript-reader.ts'
import { SessionStore } from './store.ts'
import { SESSION_SCHEMA_VERSION, SessionCorruptError, sessionEntrySchema } from './types.ts'

describe('快照回合边界', () => {
  it('只有耗尽时间预算才让出事件循环，分段恢复与直接恢复结果一致', async t => {
    const { journal, transcript } = await setup(t)
    await journal.recordTurnStart('turn', [{ role: 'user', content: '问题' }])
    await journal.recordStep('turn', [{ role: 'assistant', content: '回复' }])
    await journal.recordTurnEnd('turn', 'completed')
    const entries = await readTranscript(transcript)
    let elapsed = 0
    let step = 0
    t.mock.method(performance, 'now', () => elapsed += step)
    let ticked = false
    const tick = setImmediate().then(() => { ticked = true })
    const immediate = await buildLoadedSession(entries)
    assert.equal(ticked, false)
    step = 2
    const resumed = await buildLoadedSession(entries)
    assert.equal(ticked, true)
    await tick
    assert.deepEqual(resumed, immediate)
  })

  it('长会话的快照正文只存一份，恢复和连续回滚保持精确前缀', async (t) => {
    const { store, journal, transcript } = await setup(t)
    const history: ModelMessage[] = []
    for (let index = 0; index < 24; index++) {
      const user: ModelMessage = { role: 'user', content: `问题 ${index}` }
      const answer: ModelMessage = { role: 'assistant', content: `${index}:${'长回复'.repeat(4_000)}` }
      await journal.recordTurnStart(`turn-${index}`, [user])
      await journal.recordStep(`turn-${index}`, [answer])
      await journal.recordTurnEnd(`turn-${index}`, 'completed')
      history.push(user, answer)
    }
    await journal.recordSnapshot('rollback', history)
    const entries = await readTranscript(transcript)
    const snapshot = entries.at(-1)!
    assert.equal(snapshot.type, 'snapshot')
    if (snapshot.type !== 'snapshot') throw new Error('缺少快照')
    assert.equal(snapshot.turnStarts.length, 24)
    assert.ok(JSON.stringify(snapshot).length < JSON.stringify(history).length + 16_384)

    const loaded = await buildLoadedSession(entries)
    assert.deepEqual(loaded.messages, history)
    assert.deepEqual([...loaded.turnStarts.values()], Array.from({ length: 24 }, (_, index) => ({
      turnId: `turn-${index}`, messageCount: index * 2, taskState: emptyTaskPlanState(),
    })))

    const cold = await store.open(journal.sessionId)
    for (const index of [18, 9, 1]) {
      const prefix = history.slice(0, index * 2)
      assert.deepEqual(cold.messagesBeforeTurn(`turn-${index}`), prefix)
      await cold.recordSnapshot('rollback', prefix)
      const reopened = await store.open(journal.sessionId)
      assert.deepEqual(reopened.initialMessages, prefix)
      assert.equal(reopened.messagesBeforeTurn(`turn-${index}`), null)
      assert.deepEqual(reopened.messagesBeforeTurn(`turn-${index - 1}`), prefix.slice(0, -2))
    }
    await cold.recordSnapshot('compact', [{ role: 'user', content: '压缩摘要' }])
    assert.equal((await store.open(journal.sessionId)).messagesBeforeTurn('turn-0'), null)
  })

  it('等长改写只保留共同前缀内的回合起点，热读和重启一致', async (t) => {
    const { store, journal } = await setup(t)
    for (const turn of ['first', 'second', 'third']) {
      await journal.recordTurnStart(turn, [{ role: 'user', content: turn }])
      await journal.recordStep(turn, [{ role: 'assistant', content: '回答' }])
      await journal.recordTurnEnd(turn, 'completed')
    }
    const changed = [...journal.initialMessages]
    changed[2] = { role: 'user', content: '改写第二轮' }
    await journal.recordSnapshot('rollback', changed)
    for (const recorder of [journal, await store.open(journal.sessionId)]) {
      assert.deepEqual(recorder.messagesBeforeTurn('first'), [])
      assert.deepEqual(recorder.messagesBeforeTurn('second'), changed.slice(0, 2))
      assert.equal(recorder.messagesBeforeTurn('third'), null)
      assert.equal(recorder.taskStateBeforeTurn('third'), undefined)
      assert.equal(recorder.skillsForTurn('third'), null)
    }
  })

  it('共享历史仍隔离写入参数、读取结果和回滚参数的后续修改', async (t) => {
    const { store, journal } = await setup(t)
    const input: ModelMessage = { role: 'user', content: '原问题' }
    const pendingStart = journal.recordTurnStart('first', [input])
    input.content = '提交后修改参数'
    await pendingStart
    const part = { type: 'text' as const, text: '原回答', providerOptions: { test: { stamp: 1 } } }
    const pendingStep = journal.recordStep('first', [{ role: 'assistant', content: [part] }])
    part.text = '外部改写回答'
    part.providerOptions.test.stamp = 2
    await pendingStep
    await journal.recordTurnEnd('first', 'completed')
    const expected = journal.initialMessages
    assert.deepEqual(expected, [
      { role: 'user', content: '原问题' },
      { role: 'assistant', content: [{ type: 'text', text: '原回答', providerOptions: { test: { stamp: 1 } } }] },
    ])

    await journal.recordTurnStart('second', [{ role: 'user', content: '继续' }])
    const exposed = journal.initialMessages
    exposed[0]!.content = '修改读取结果'
    const boundary = journal.messagesBeforeTurn('second')!
    boundary[0]!.content = '修改回滚读取结果'
    assert.deepEqual(journal.messagesBeforeTurn('second'), expected)

    const snapshot = [...expected]
    const pendingSnapshot = journal.recordSnapshot('rollback', snapshot)
    snapshot[0]!.content = '修改提交中的快照参数'
    await pendingSnapshot
    const cold = await store.open(journal.sessionId)
    assert.equal(journal.initialMessages[0]!.content, '原问题')
    assert.deepEqual(cold.initialMessages, journal.initialMessages)
    assert.deepEqual(cold.messagesBeforeTurn('first'), [])
  })

  it('压缩只重定位保留的最新用户回合，并沿用该回合开始时的计划状态', async (t) => {
    const { store, journal, transcript } = await setup(t)
    const old = withUserTurn({ role: 'user', content: '相同的正文' }, 'old', true)
    const latest = withUserTurn({ role: 'user', content: '相同的正文' }, 'latest', true)
    const steering = withUserTurn({ role: 'user', content: '回合内插话' }, 'latest', false)
    const before = { version: 2, activePlan: null }
    const after = { version: 3, activePlan: null }
    await journal.recordTurnStart('old', [old])
    await journal.recordStep('old', [{ role: 'assistant', content: '旧回复' }], before)
    await journal.recordTurnEnd('old', 'completed')
    await journal.recordTurnStart('latest', [latest])
    await journal.recordStep('latest', [steering], after)
    await journal.recordTurnEnd('latest', 'completed')

    const summary: ModelMessage = { role: 'user', content: '历史摘要' }
    await journal.recordSnapshot('compact', [summary, latest, steering])
    const cold = await store.open(journal.sessionId)
    for (const recorder of [journal, cold]) {
      assert.deepEqual(recorder.messagesBeforeTurn('latest'), [summary])
      assert.deepEqual(recorder.taskStateBeforeTurn('latest'), before)
      assert.deepEqual(recorder.initialTaskState, after)
      assert.equal(recorder.messagesBeforeTurn('old'), null)
    }

    const entries = await readTranscript(transcript)
    const snapshot = entries.at(-1)!
    assert.ok(snapshot.type === 'snapshot')
    const anchor = snapshot.turnStarts[0]!
    assert.deepEqual(anchor, { turnId: 'latest', messageCount: 1, taskState: before })
    for (const turnStarts of [
      [{ ...anchor, turnId: 'old' }],
      [{ ...anchor, messageCount: 2 }],
      [{ turnId: 'old', messageCount: 0, taskState: before }, anchor],
    ]) assert.equal(sessionEntrySchema.safeParse({ ...snapshot, turnStarts }).success, false)

    const compactPdfs = { recent: [crypto.randomUUID()], other: [], omitted: 0 }
    const invalid = { ...summary, whycode: { compactPdfs } }
    assert.equal(sessionEntrySchema.safeParse({ ...snapshot, messages: [invalid, latest, steering] }).success, false)

    await cold.recordSnapshot('compact', [summary])
    assert.equal((await store.open(journal.sessionId)).messagesBeforeTurn('latest'), null)
  })

  it('拒绝越界、重复、未保留原消息的压缩锚点和旧 schema', async (t) => {
    const { journal, transcript } = await setup(t)
    await journal.recordTurnStart('first', [{ role: 'user', content: '问题' }])
    await journal.recordStep('first', [{ role: 'assistant', content: '回答' }])
    await journal.recordTurnEnd('first', 'completed')
    await journal.recordSnapshot('rollback', [...journal.initialMessages])
    const entries = await readTranscript(transcript)
    const snapshot = entries.at(-1)!
    if (snapshot.type !== 'snapshot') throw new Error('缺少快照')
    const anchor = snapshot.turnStarts[0]!
    for (const messageCount of [-1, 0.5, snapshot.messages.length, Number.MAX_SAFE_INTEGER]) {
      assert.equal(sessionEntrySchema.safeParse({
        ...snapshot, turnStarts: [{ ...anchor, messageCount }],
      }).success, false)
    }
    for (const invalid of [
      { ...snapshot, turnStarts: [anchor, anchor] },
      { ...snapshot, reason: 'compact' },
      { ...snapshot, schemaVersion: SESSION_SCHEMA_VERSION - 1 },
      { ...snapshot, turnStarts: undefined, turnStartMessages: [] },
    ]) assert.equal(sessionEntrySchema.safeParse(invalid).success, false)

    const missingTurn = sessionEntrySchema.parse({
      ...snapshot, turnStarts: [{ turnId: 'missing', messageCount: 0, taskState: emptyTaskPlanState() }],
    })
    await assert.rejects(buildLoadedSession([...entries.slice(0, -1), missingTurn]), SessionCorruptError)
  })
})

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'whycode-snapshot-boundaries-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = new SessionStore(root)
  const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:boundaries' })
  return { store, journal, transcript: join(root, journal.sessionId, 'transcript.jsonl') }
}
