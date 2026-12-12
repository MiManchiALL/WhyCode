import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ViewEvent } from '@whycode/core'
import type { Presentation } from '@whycode/core/presentation'
import { applyCoreEvent, createConversationState, type Block, type ToolCall } from '../../shared/conversation-state.ts'
import { conversationSections } from '../../shared/conversation-sections.ts'
import { copyResponseText, responsePresentationResult, responseSources } from './response-presentation.ts'
import { prepareBottomFileChanges } from './response-file-changes-data.ts'

const declaration: Presentation = {
  files: [{ path: 'C:/work/index.html', description: '网页成品' }],
}
const call: ToolCall = { id: 'present', name: 'Present', input: {}, status: 'done', result: JSON.stringify(declaration), progress: '' }
const block = (value: ToolCall): Block => ({ kind: 'tool', id: value.id, call: value })
const core = (event: Extract<ViewEvent, { type: 'core-event' }>['event']): ViewEvent => ({ type: 'core-event', event })

function responseEvents(id: string, present: boolean): ViewEvent[] {
  return [
    { type: 'user-message', text: '请求 ' + id, startsTurn: true },
    core({ type: 'turn-start', turnId: id }),
    ...(present ? [
      core({ type: 'tool-start', toolUseId: id + '-present', toolName: 'Present', input: declaration }),
      core({ type: 'tool-end', toolUseId: id + '-present', result: JSON.stringify(declaration), isError: false }),
    ] : []),
    core({ type: 'text-delta', text: '完成 ' + id }),
    core({ type: 'work-finished', durationMs: 10, outcome: 'completed', forkTurnId: id }),
  ]
}

describe('最终回答的交付投影', () => {
  it('贴底导航在首帧前交付最后一张改动卡，中间阅读位置和已缓存摘要跳过读取', async (t) => {
    const end = (id: string): Block => ({ kind: 'work-duration', id, forkTurnId: id, durationMs: 5, outcome: 'completed' })
    const final = (id: string): Block => ({ kind: 'text', id, phase: 'final', text: '已完成' })
    const blocks: Block[] = [
      block({ ...call, checkpointId: 'a' }), final('1'), end('1'),
      block({ ...call, checkpointId: 'b' }), block({ ...call, checkpointId: 'c' }), final('2'), end('2'),
      final('3'), end('3'), { kind: 'compaction', id: 'compact', index: 1, status: 'completed', preTokens: 20, postTokens: 5 },
    ]
    const changes = [{ path: 'result.ts', added: 3, removed: 0 }]
    const read = t.mock.fn(async () => ({ ok: true, changes }))
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
    Object.defineProperty(globalThis, 'window', { configurable: true, value: { whycode: { checkpointFileChanges: read } } })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, 'window', previous)
      else Reflect.deleteProperty(globalThis, 'window')
    })
    const presentation = { expandedOverrides: new Map<string, boolean>() }
    assert.deepEqual(await prepareBottomFileChanges('target', blocks, undefined), { checkpoints: 'b,c', state: { status: 'ready', changes } })
    assert.equal(await prepareBottomFileChanges('target', blocks, { ...presentation, fileChanges: new Map([['b,c', []]]) }), undefined)
    assert.equal(await prepareBottomFileChanges('target', blocks, { ...presentation, scroll: { atBottom: false, scrollTop: 120 } }), undefined)
    assert.deepEqual(read.mock.calls.map(call => call.arguments), [[{ runtimeId: 'target', checkpointIds: ['b', 'c'] }]])
  })

  it('金额、明确公式和引用共用语法边界，复制保留金额原文', () => {
    const text = '价格 **$42 输入**（即 $0.042/M）；公式 \\(x+1\\)2；[定价](https://example.com/pricing "whycode:source")。'
    const response = responseSources([text])
    assert.deepEqual(response.sources, [{ title: '定价', url: 'https://example.com/pricing' }])
    assert.equal(response.copyText, '价格 **$42 输入**（即 $0.042/M）；公式 \\(x+1\\)2；[定价](<https://example.com/pricing>)。')
  })
  it('只相信成功工具结果，忽略输入、普通工具、失败和截断结果', () => {
    assert.deepEqual(responsePresentationResult([block(call)]), declaration)
    for (const changed of [
      { ...call, name: 'ReadFile' }, { ...call, status: 'error' as const },
      { ...call, status: 'running' as const }, { ...call, result: undefined, input: declaration },
      { ...call, result: '{"files":[' },
    ]) assert.equal(responsePresentationResult([block(changed)]), null)
  })

  it('最近一次成功声明完整替换旧声明，允许清空；失败保留之前的结果', () => {
    const empty = { ...call, id: 'clear', result: JSON.stringify({ files: [] }) }
    const failed = { ...call, id: 'failed', status: 'error' as const }
    assert.deepEqual(responsePresentationResult([block(call), block(failed)]), declaration)
    assert.deepEqual(responsePresentationResult([block(call), block(empty)]), { files: [] })
  })

  it('序列化重放保留本回答声明，下一回答和新会话不会继承', () => {
    const events = [...responseEvents('a', true), ...responseEvents('b', false)]
    const replay = createConversationState(JSON.parse(JSON.stringify(events)))
    const sections = conversationSections(replay.blocks)
    const presentations = sections.filter(section => section.kind !== 'block').map(section => responsePresentationResult(section.activityBlocks))
    assert.deepEqual(presentations, [declaration, null])
    assert.deepEqual(conversationSections(createConversationState().blocks), [])
  })

  it('被中断并丢弃的步骤不会留下可交付记录', () => {
    let state = createConversationState([{ type: 'user-message', text: '任务', startsTurn: true }])
    state = applyCoreEvent(state, { type: 'tool-start', toolUseId: 'p', toolName: 'Present', input: declaration })
    state = applyCoreEvent(state, { type: 'tool-end', toolUseId: 'p', result: JSON.stringify(declaration), isError: false })
    assert.deepEqual(responsePresentationResult(state.blocks), declaration)
    state = applyCoreEvent(state, { type: 'step-discarded' })
    assert.equal(responsePresentationResult(state.blocks), null)
  })

  it('复制正文时补齐文件与来源，保留锚点并转义标题', () => {
    assert.equal(copyResponseText(responseSources(['结论']), null), '结论')
    const response = responseSources(['结论 [规范 \\[正式版\\]](https://example.com/spec#entry "whycode:source")'])
    assert.equal(copyResponseText(response, declaration), '结论 [规范 \\[正式版\\]](<https://example.com/spec#entry>)\n\n- [index.html](<C:/work/index.html>) — 网页成品\n\n### 来源\n\n- [规范 \\[正式版\\]](<https://example.com/spec#entry>)')
  })

  it('不依赖 Present 汇总每处显式引用，按首次出现去重并保留不同片段', () => {
    const text = '[第一个来源](https://EXAMPLE.com:443/docs "whycode:source") '
      + '[同一来源](https://example.com/docs "whycode:source") '
      + '[普通入口](https://example.com/docs) '
      + '[第二个来源](https://example.com/docs#part "whycode:source")'
    assert.deepEqual(responseSources([text]).sources, [
      { title: '第一个来源', url: 'https://example.com/docs' },
      { title: '第二个来源', url: 'https://example.com/docs#part' },
    ])
    assert.deepEqual(responseSources(['[普通入口](https://example.com/docs)']).sources, [])
    assert.deepEqual(responseSources([]), { sources: [], copyText: '' })
  })

  it('没有显式链接的正文保留原文，来源标题仍按 Markdown 解码并合并重复定义', () => {
    const plain = '普通正文 **金额** \\(x+1\\) <https://example.com>'
    const text = '[规范][docs] 和 [同一规范][docs]\n\n[docs]: https://example.com/docs "whycode&#58;source"'
    const response = responseSources([plain, text])
    assert.deepEqual(response.sources, [{ title: '规范', url: 'https://example.com/docs' }])
    assert.equal(response.copyText, plain + '\n\n[规范](<https://example.com/docs>) 和 [同一规范](<https://example.com/docs>)\n\n[docs]: <https://example.com/docs>')
  })

  it('每个正文块按自身 Markdown 边界解析，来源在本回答内汇总', () => {
    const text = '[文档](https://example.com/docs "whycode:source")'
    assert.deepEqual(responseSources(['```md\n' + text, text]).sources, [
      { title: '文档', url: 'https://example.com/docs' },
    ])
    assert.deepEqual(responseSources(['[说明][docs]', '[docs]: https://example.com/docs "whycode:source"']).sources, [])
  })

  it('复制移除有效引用的内部标记，保留普通链接、代码样例和定义式链接', () => {
    const text = '[**接口** `v2`](https://example.com/api "whycode:source") '
      + '[控制台](https://example.com/console "控制台")\n\n'
      + '[规范][docs]\n\n[docs]: https://example.com/docs "whycode:source"\n\n'
      + '`[示例](https://example.com/code "whycode:source")`'
    const response = responseSources([text])
    assert.equal(response.copyText, '[接口 v2](<https://example.com/api>) '
      + '[控制台](https://example.com/console "控制台")\n\n'
      + '[规范](<https://example.com/docs>)\n\n[docs]: <https://example.com/docs>\n\n'
      + '`[示例](https://example.com/code "whycode:source")`')
    assert.equal(response.sources.length, 2)
  })

  it('数学规范化不把公式内的链接当作引用', () => {
    const link = '[文档](https://example.com/docs "whycode:source")'
    assert.deepEqual(responseSources(['\\(' + link + '\\)']).sources, [])
    assert.deepEqual(responseSources(['\\[\n' + link + '\n\\]']).sources, [])
  })
})
