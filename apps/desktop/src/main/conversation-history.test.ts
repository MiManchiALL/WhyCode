import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { describe, it } from 'node:test'
import type { ViewEvent } from '@whycode/core'
import { ConversationHistoryProjection } from './conversation-history.ts'
import { conversationHistorySnapshot, conversationHistoryWindow } from '../shared/conversation-window.ts'
import { applyCoreEvent, applyViewEvent, applyViewEventBatch, createConversationState } from '../shared/conversation-state.ts'
import { restoreConversationSnapshot } from '../shared/conversation-history.ts'
import { conversationNavigationEntries } from '../shared/conversation-navigation.ts'
import { conversationSections } from '../shared/conversation-sections.ts'

const core = (event: Extract<ViewEvent, { type: 'core-event' }>['event']): ViewEvent => ({ type: 'core-event', event })
function work(index: number): ViewEvent[] {
  return [
    { type: 'user-message', text: `问题 ${index}`, startsTurn: true, inputId: `input-${index}` },
    core({ type: 'turn-start', turnId: `turn-${index}` }),
    core({ type: 'tool-start', toolUseId: `tool-${index}`, toolName: 'ReadFile', input: { path: 'README.md' } }),
    core({ type: 'tool-end', toolUseId: `tool-${index}`, result: `内容 ${index}`, isError: false }),
    core({ type: 'text-delta', text: `回答 ${index}` }),
    core({ type: 'work-finished', durationMs: 1_000, outcome: 'completed', forkTurnId: `turn-${index}` }),
  ]
}
function works(count: number): ViewEvent[] { return Array.from({ length: count }, (_, i) => work(i)).flat() }

describe('会话历史分页', () => {
  it('最近六组和轻量定位轨覆盖全部输入，向前向后读取皆有界', () => {
    const state = createConversationState(works(65))
    const tail = conversationHistorySnapshot(state)
    const users = (page: typeof tail.view) => page.blocks.filter(b => b.kind === 'user')
    assert.equal(users(tail.view).length, 6)
    assert.deepEqual([...tail.earlierEntries, ...conversationNavigationEntries(conversationSections(tail.view.blocks))],
      conversationNavigationEntries(conversationSections(state.blocks)))
    let page = conversationHistoryWindow(state)
    const seen = new Set<string>()
    while (true) {
      page.view.blocks.forEach(b => seen.add(b.id))
      if (page.before === null) break
      const older = conversationHistoryWindow(state, { kind: 'older', cursor: page.before })
      assert.ok((older.before ?? 0) < page.before)
      assert.ok(users(older.view).length <= 18)
      assert.ok(older.view.blocks.some(b => b.id === page.view.blocks[0]!.id))
      page = older
    }
    assert.equal(seen.size, state.blocks.length)
    while (page.after !== null) {
      const newer = conversationHistoryWindow(state, { kind: 'newer', cursor: page.after })
      assert.ok((newer.after ?? state.blocks.length) > page.after)
      assert.ok(users(newer.view).length <= 18)
      assert.ok(newer.view.blocks.some(b => b.id === page.view.blocks.at(-1)!.id))
      page = newer
    }
    assert.equal(page.view.blocks.at(-1), state.blocks.at(-1))
  })

  it('轨道、阅读锚点和正文段 ID 一次直达目标，窗口和实时尾部分开', () => {
    const state = createConversationState(works(250))
    const target = state.blocks[40]!
    const around = conversationHistoryWindow(state, { kind: 'around', id: target.id })
    assert.ok(around.view.blocks.includes(target))
    assert.equal(around.view.blocks.filter(b => b.kind === 'user').length, 6)
    assert.deepEqual(conversationHistorySnapshot(state, target.id).reading, around)
    assert.ok(conversationHistorySnapshot(state, 'work-input-10').reading)
    assert.equal(conversationHistorySnapshot(state, '已回滚的锚点').reading, undefined)
    assert.throws(() => conversationHistoryWindow(state, { kind: 'around', id: '已删除' }), /定位/)
  })

  it('远处的回滚同时更新定位轨、窗口边界和最新正文', () => {
    const state = createConversationState(works(45))
    const restored = applyCoreEvent(state, { type: 'checkpoint-restored', toolUseId: 'tool-10',
      turnId: 'turn-10', scope: 'files-and-chat', ok: true })
    const history = conversationHistorySnapshot(restored)
    assert.equal(history.earlierEntries.length, 4)
    assert.equal(history.view.blocks.some(b => b.kind === 'user' && b.turnId === 'turn-44'), false)
    assert.throws(() => conversationHistoryWindow(restored, { kind: 'around', id: state.blocks.at(-1)!.id }))
  })

  it('未显示的压缩和检查点仍由完整投影决定序号和有效边界', () => {
    const compact = core({ type: 'context-compacted', level: 'full', preTokens: 40_000, postTokens: 10_000 })
    const events = work(-1)
    events.splice(4, 0, core({ type: 'checkpoint-created', toolUseId: 'tool--1', hash: 'hash', coverage: 'complete' }))
    const state = createConversationState([...events, compact, ...works(25), compact, core({
      type: 'checkpoint-restored', turnId: 'turn--1', toolUseId: 'tool--1', scope: 'files', ok: true })])
    const tail = restoreConversationSnapshot(conversationHistoryWindow(state).view)
    assert.deepEqual(tail.blocks.filter(b => b.kind === 'compaction').map(b => b.index), [2])
    assert.equal(applyCoreEvent(tail, { type: 'context-compacted', level: 'full', preTokens: 20, postTokens: 10 }).compactionCount, 3)
    const distant = conversationHistoryWindow(state, { kind: 'around', id: state.blocks[0]!.id })
    assert.equal(distant.view.fileRollbackBoundaryTurnId, 'turn--1')
    const tool = distant.view.blocks.find(b => b.kind === 'tool')
    assert.equal(tool?.kind === 'tool' && tool.call.hasCheckpoint, false)
  })

  it('一轮中的插话、工具和连续 BTW 问答保持完整分组', () => {
    const events = works(4)
    for (let turnIndex = 1; turnIndex <= 3; turnIndex++) {
      events.push(
        { type: 'user-message', text: `侧问题 ${turnIndex}`, startsTurn: false,
          btw: { conversationId: 'side', turnIndex, mode: turnIndex === 1 ? 'btw' : 'bbtw' } },
        core({ type: 'text-delta', text: `侧回答 ${turnIndex}` }),
        core({ type: 'work-finished', durationMs: 100, outcome: 'completed', forkTurnId: null,
          btw: { conversationId: 'side', turnIndex, continuationAvailable: turnIndex < 3 } }),
      )
    }
    events.push(...works(4),
      { type: 'user-message', text: '进行中的工作', startsTurn: true },
      core({ type: 'turn-start', turnId: 'active' }),
      { type: 'user-message', inputId: 'steer', text: '增加一项核实', startsTurn: false },
      core({ type: 'tool-start', toolUseId: 'live', toolName: 'ListDir', input: { path: '.' } }),
    )
    const page = conversationHistoryWindow(createConversationState(events))
    const users = page.view.blocks.filter((block) => block.kind === 'user')
    assert.deepEqual(users.slice(0, 3).map((block) => block.text), ['侧问题 1', '侧问题 2', '侧问题 3'])
    assert.deepEqual(users.slice(-2).map((block) => block.text), ['进行中的工作', '增加一项核实'])
    assert.equal(page.view.blocks.at(-1)?.kind, 'tool')
  })

  it('短会话和空会话直接展示，没有更早页入口', () => {
    for (const count of [0, 1, 6]) {
      const state = createConversationState(works(count))
      const page = conversationHistoryWindow(state)
      assert.equal(page.before, null)
      assert.deepEqual(restoreConversationSnapshot(page.view), state)
    }
  })

  it('停止或失败后的过程在切回历史快照时继续展开', () => {
    for (const outcome of ['stopped', 'error'] as const) {
      const state = createConversationState([
        { type: 'user-message', inputId: 'current-input', text: '检查网页', startsTurn: true },
        core({ type: 'turn-start', turnId: 'current-turn' }),
        core({ type: 'text-delta', text: '正在检查' }),
        core({ type: 'work-finished', durationMs: 100, outcome, forkTurnId: 'current-turn' }),
      ])
      const restored = restoreConversationSnapshot(conversationHistoryWindow(state).view)
      const section = conversationSections(restored.blocks)[0]!
      assert.equal(restored.expanded.has(section.id), true)
      assert.deepEqual(restored, state)
    }
  })
})

describe('宿主历史投影', () => {
  it('工具步骤之间的正文和回滚后新回答不受重放批次边界影响', () => {
    const events: ViewEvent[] = [
      ...work(1).slice(0, 5), { type: 'step-committed', hasToolCalls: true },
      core({ type: 'text-delta', text: '阶段结论' }), { type: 'step-committed', hasToolCalls: false },
      core({ type: 'tool-start', toolUseId: 'next', toolName: 'ReadFile', input: {} }),
      core({ type: 'tool-end', toolUseId: 'next', result: '完成', isError: false }),
      { type: 'step-committed', hasToolCalls: true },
      core({ type: 'checkpoint-restored', toolUseId: 'tool-1', turnId: 'turn-1', scope: 'files-and-chat', ok: true }),
      ...work(2).slice(0, 2), core({ type: 'text-delta', text: '新回答' }),
      { type: 'step-committed', hasToolCalls: false }, { type: 'turn-completed' }, work(2)[5]!,
    ]
    const expected = events.reduce((state, event) => applyViewEvent(state, event), createConversationState())
    for (let split = 1; split <= events.length; split++) {
      const first = applyViewEventBatch(createConversationState(), events, [], 0, split)
      const next = applyViewEventBatch(first.state, events, [], split, events.length)
      assert.deepEqual(next.state, expected)
    }
    assert.deepEqual(expected.blocks.flatMap(block => block.kind === 'text' ? [[block.text, block.phase]] : []), [['新回答', 'final']])
  })

  it('并行工具乱序结束，后续步骤复用调用 ID 时不改写已结束的卡片', async () => {
    const events: ViewEvent[] = [
      ...work(1),
      core({ type: 'tool-start', toolUseId: 'tool-1', toolName: 'EditFile', input: {} }),
      core({ type: 'tool-start', toolUseId: 'tool-2', toolName: 'ReadFile', input: {} }),
      core({ type: 'tool-progress', toolUseId: 'tool-1', output: '写入中' }),
      core({ type: 'tool-end', toolUseId: 'tool-2', result: '已读取', isError: false }),
      core({ type: 'checkpoint-created', toolUseId: 'tool-1', hash: 'next', coverage: 'complete' }),
      core({ type: 'tool-end', toolUseId: 'tool-1', result: '已写入', isError: false }),
    ]
    const state = await new ConversationHistoryProjection().update(events, [])
    assert.deepEqual(state.blocks.flatMap(block => block.kind === 'tool'
      ? [[block.call.result, block.call.progress, block.call.checkpointId]] : []), [
      ['内容 1', '', undefined], ['已写入', '写入中', 'next'], ['已读取', '', undefined],
    ])
  })

  it('自动展开没有最终正文的工作时不改变先前快照的开合状态', async () => {
    const projection = new ConversationHistoryProjection()
    const events = work(0)
    const before = await projection.update(events, [])
    events.push(...work(1), ...work(2))
    const next = await projection.update(events, [])
    assert.deepEqual(before.expanded, new Set(['work-input-0']))
    assert.deepEqual(next.expanded, new Set(['work-input-0', 'work-input-1', 'work-input-2']))
  })

  it('跨批次提交工具结果和正文时保留已交付的快照', async () => {
    const projection = new ConversationHistoryProjection()
    const last = work(60)
    const events = [...works(60), ...last.slice(0, 3)]
    const before = await projection.update(events, [])
    const snapshot = structuredClone(before)
    events.push(...last.slice(3, 5), { type: 'step-committed', hasToolCalls: false },
      { type: 'turn-completed' }, last[5]!)
    const completed = await projection.update(events, [])
    assert.strictEqual(completed.turnStartBlocks, before.turnStartBlocks)
    events.push(...work(61))
    const expected = events.reduce((state, event) => applyViewEvent(state, event), createConversationState())
    assert.deepEqual(await projection.update(events, []), expected)
    assert.deepEqual(before, snapshot)
    assert.deepEqual(completed.turnStartBlocks, snapshot.turnStartBlocks)
  })

  it('并发读取共用增量投影，无新增事件时不重新复制历史', async () => {
    const projection = new ConversationHistoryProjection()
    const events = works(65)
    const [left, right] = await Promise.all([projection.update(events, []), projection.update(events, [])])
    assert.strictEqual(left, right)
    assert.strictEqual(await projection.update(events, []), left)
    events.push(...work(65))
    assert.deepEqual(await projection.update(events, []), createConversationState(events))
    assert.equal(projection.eventCount, events.length)
  })

  it('一批事件未处理完就耗尽时间时让出主线程，从下一个事件继续', async t => {
    const projection = new ConversationHistoryProjection()
    const events = work(0)
    let now = 0
    t.mock.method(performance, 'now', () => now)
    const toolEnd = events[3]!
    Object.defineProperty(events, 3, { get() { now = 8; return toolEnd } })
    const pending = projection.update(events, [])
    assert.equal(projection.eventCount, 4)
    const expected = events.reduce((state, event) => applyViewEvent(state, event), createConversationState())
    assert.deepEqual(await pending, expected)
    assert.equal(projection.eventCount, events.length)
  })

  it('冷投影让出主线程，期间追加的事件不会遗漏', async t => {
    let ticks = 0
    t.mock.method(performance, 'now', () => ticks++ / 32)
    const projection = new ConversationHistoryProjection()
    const events = works(1_000)
    let pending = true
    const projecting = projection.update(events, []).then((state) => { pending = false; return state })
    await setImmediate()
    assert.equal(pending, true)
    events.push(...work(1_000))
    const state = await projecting
    assert.equal(state.blocks.filter((block) => block.kind === 'user').length, 1_001)
    assert.equal(projection.eventCount, events.length)
  })
})
