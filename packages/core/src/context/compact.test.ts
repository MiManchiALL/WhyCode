import { randomUUID } from 'node:crypto'
import { withFileReferences, projectFileReferences } from '../attachments/file-messages.ts'
import { questionResult } from '../test-fixtures/user-questions.ts'
import { pendingUserQuestions, withQuestionReply } from './question-state.ts'
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { APICallError, simulateReadableStream, tool, type ModelMessage } from 'ai'
import { summaryStream } from '../test-fixtures/compaction.ts'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'
import { createTurnAbortedMessage } from '../session/interruption.ts'
import { createCompactApplicationContextMessage, createCompactSummaryMessage, parseCompactSummaryMessage } from '../prompts/compact.ts'
import { compactMessages, type CompactOptions } from './compact.ts'
import { prepareCompaction, pickBudgetStart } from './compact-boundary.ts'
import { compactTailBudget, estimateMessageTokens } from './tokens.ts'
import { COMMAND_TASK_NOTIFICATION_OPEN, COMMAND_TASK_NOTIFICATION_CLOSE } from '../tools/background-command/notification.ts'
import { proposeMicrocompaction } from './microcompact.ts'
import { retainedTokenBaseline } from './provider-usage.ts'
import { latestUserTurnIndex, recentPdfUserTurns, userTurn, withUserTurn, withoutConversationMetadata } from './user-turn.ts'

const capabilities = { contextWindow: 128_000, maxOutput: 20_000 }
const notification: ModelMessage = { role: 'user', content: [COMMAND_TASK_NOTIFICATION_OPEN, '{}', COMMAND_TASK_NOTIFICATION_CLOSE].join('\n') }
const tail = { role: 'assistant' as const, content: 'TAIL_ONLY_' + 'x'.repeat(75_000) }
const assistant = (content: string): ModelMessage => ({ role: 'assistant', content })
const root = (id: string, content = id): ModelMessage => withUserTurn({ role: 'user', content }, id, true)
const state = (historySummary: string | null, turnPrefixSummary: string | null = null, turnId: string | null = null) =>
  createCompactSummaryMessage({ historySummary, turnPrefixSummary, turnId })

describe('按预算划分历史与当前正式 turn', () => {
  it('剪枝沿用改写之前的用量，完整压缩撤销保留尾部中覆盖旧历史的用量', async () => {
    const usage = { modelId: 'test:compact', instructionsVersion: null, inputTokens: 10_000, outputTokens: 80,
      overheadTokens: 1_000, projectionDelta: 0, requestProjectionDelta: 0 }
    const earlier = { ...call('r', 'ReadFile', { path: 'long.txt' }), whycode: { providerUsage: usage } }
    const later = { ...tail, whycode: { providerUsage: { ...usage, inputTokens: 15_000 } } }
    const history = [root('A'), earlier, result('r', 'x'.repeat(12_000)), later]
    const pruned = proposeMicrocompaction(history, compactTailBudget(capabilities))!
    assert.equal(retainedTokenBaseline(pruned, usage.modelId)?.usageTokens, 10_080)
    assert.deepEqual(pruned.at(-1), tail)

    const compacted = await compact(summaryModel(['进展']), history)
    assert.deepEqual(compacted.messages.at(-1), tail)
    assert.equal(retainedTokenBaseline(compacted.messages, usage.modelId), null)
    assert.equal(retainedTokenBaseline(history, usage.modelId)?.usageTokens, 15_080)
  })

  it('历史与当前回合单独保留文件引用，手动压缩后仍可在新的临时目录定位附件', async () => {
    const older = { kind: 'local' as const, id: randomUUID(), name: '先前.txt', byteLength: 7, path: '/data/先前.txt' }
    const current = { kind: 'ssh' as const, id: randomUUID(), name: '现在.xlsx', byteLength: 20 }
    const history = [withFileReferences(root('A'), [older]), assistant('进展'), tail,
      withFileReferences(root('B'), [current]), assistant('开始')]
    const auto = await compact(summaryModel(['旧历史']), history)
    const rootIndex = latestUserTurnIndex(auto.messages)
    assert.ok(rootIndex > 0)
    const prefix = JSON.stringify(projectFileReferences(auto.messages.slice(0, rootIndex), '/new/Main'))
    assert.match(prefix, /先前\.txt/)
    assert.doesNotMatch(prefix, /现在\.xlsx/)
    const manual = await compact(summaryModel(['摘要']), auto.messages, { mode: 'manual' })
    const projected = projectFileReferences(manual.messages, '/new/Main')
    for (const file of [older, current]) {
      const expected = file.kind === 'local' ? older.path : '/new/Main/attachments/' + file.id + '/' + file.name
      const texts = projected.flatMap(message => typeof message.content === 'string' ? [message.content] : [])
      assert.equal(texts.join('\n').split(expected).length, 2)
    }
  })

  it('自动摘要在输入准备成功后才发布请求进度', async () => {
    const model = summaryModel(['摘要'])
    const messages = [root('A'), assistant('任务进度'), tail]
    let requests = 0
    const onSummaryRequest = () => { requests++ }
    await assert.rejects(compact(model, messages, {
      onSummaryRequest, prepareMessagesForModel: () => { throw new Error('输入准备失败') },
    }), /输入准备失败/)
    assert.equal(requests, 0)
    assert.equal(model.doStreamCalls.length, 0)
    await compact(model, messages, { onSummaryRequest })
    assert.equal(requests, 1)
    assert.equal(model.doStreamCalls.length, 1)
  })
  it('尾部为可用输入预算的 16%，不受工具次数影响', () => {
    assert.equal(compactTailBudget(capabilities), 17_280)
    assert.equal(compactTailBudget({ contextWindow: 200_000, maxOutput: 64_000 }), 28_640)
    const messages = [root('A'), assistant('进展'), tail]
    assert.equal(pickBudgetStart(messages, compactTailBudget(capabilities)), 2)
    assert.deepEqual(prepareCompaction(messages, 17_280)?.tail, [tail])
  })

  it('切点不能拆开多工具批次，即使调用和结果之间插有通知', () => {
    const call: ModelMessage = { role: 'assistant', content: ['a', 'b'].map(id => ({
      type: 'tool-call', toolCallId: id, toolName: 'ReadFile', input: { path: `${id}.txt` },
    })) }
    const messages = [root('A'), assistant('早期'), call, result('a', '内容'),
      { role: 'user' as const, content: '<system-reminder>工具等待</system-reminder>' },
      result('b', 'x'.repeat(75_000)), assistant('结束')]
    assert.equal(pickBudgetStart(messages, 17_280), 2)
    assert.deepEqual(prepareCompaction(messages, 17_280)?.tail, messages.slice(2))
  })

  it('B 在尾部中时只压缩旧历史，即使切点位于 A 的回复中', () => {
    const messages = [root('A'), assistant('旧记录'), tail, root('B'), assistant('刚开始 B')]
    const prepared = prepareCompaction(messages, 17_280)!
    assert.equal(prepared.turnPrefixSource, null)
    assert.equal(prepared.pinnedUser, null)
    assert.deepEqual(prepared.historySource?.messages, messages.slice(0, 2))
  })

  it('切点紧随 U 时把 U 一并留在尾部，不为没有工作记录的前缀请求 P', async () => {
    for (const previousPrefix of [null, '旧 P_B']) {
      const latest = root('B', '完整任务 B')
      const batch = [call('B-first', 'ReadFile', { path: 'example.pdf' }), result('B-first', 'x'.repeat(75_000))]
      const messages = [state('H1'), root('A'), assistant('A 已完成'), latest,
        ...(previousPrefix ? [state(null, previousPrefix, 'B')] : []), ...batch]
      const model = summaryModel(['新 H'])
      const output = await compact(model, messages)
      assert.equal(model.doStreamCalls.length, 1)
      const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt)
      assert.match(prompt, /H1/)
      assert.match(prompt, /A 已完成/)
      assert.doesNotMatch(prompt, /完整任务 B|B-first|旧 P_B/)
      const prefix = previousPrefix ? [state(null, previousPrefix, 'B')] : []
      assert.deepEqual(output.messages.slice(1), [latest, ...prefix, ...batch])
    }
  })

  it('尾部插话不替代正式用户起点；B 原文完整保留一次', async () => {
    const b = root('B', '严格保留的原始请求')
    const steering = withUserTurn({ role: 'user', content: '补充：先检查取消路径' }, 'B', false)
    const input = [root('A'), assistant('A 完成'), b, assistant('B 早期记录'), tail, steering]
    const model = summaryModel(['历史 A', 'B 前缀'])
    const output = await compact(model, input)
    assert.deepEqual(model.doStreamCalls.map(call => call.maxOutputTokens), [20_000, 10_000])
    assert.equal(output.messages.filter(message => userTurn(message)?.startsTurn && userTurn(message)?.id === 'B').length, 1)
    assert.equal(output.messages[1]?.content, b.content)
    assert.equal(parseCompactSummaryMessage(output.messages[2]!)?.turnId, 'B')
    assert.deepEqual(output.messages.slice(3), [tail, steering])
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls), /TAIL_ONLY_|补充：先检查取消路径/)
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls[0]!.prompt), /B 早期记录|严格保留的原始请求/)
    assert.match(JSON.stringify(model.doStreamCalls[1]!.prompt), /严格保留的原始请求|B 早期记录/)
  })

  it('同一 turn 多次压缩只更新前缀，已有摘要不占尾部切点', async () => {
    const model = summaryModel(['P_A2'])
    const h = state('H1')
    const messages = [h, root('A'), state(null, 'P_A1', 'A'), assistant('新增记录'), tail]
    const output = await compact(model, messages)
    assert.equal(model.doStreamCalls.length, 1)
    assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /P_A1|新增记录/)
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls[0]!.prompt), /H1|TAIL_ONLY_/)
    assert.equal(parseCompactSummaryMessage(output.messages[0]!)?.historySummary, 'H1')
    assert.equal(parseCompactSummaryMessage(output.messages[2]!)?.turnPrefixSummary, 'P_A2')
    assert.equal(output.messages.at(-1), tail)
  })

  it('切入 B 时旧 H 与 P_A 一起归入历史，P_B 从 B 新建', async () => {
    const model = summaryModel(['H2', 'P_B'])
    const messages = [state('H1'), root('A'), state(null, 'P_A', 'A'), assistant('A 后续结果'),
      root('B'), assistant('B 新工作'), tail]
    const output = await compact(model, messages)
    const h = JSON.stringify(model.doStreamCalls[0]!.prompt)
    const p = JSON.stringify(model.doStreamCalls[1]!.prompt)
    for (const { prompt } of model.doStreamCalls) {
      const system = prompt.find(message => message.role === 'system')
      assert.ok(system)
      assert.match(system.content, /省略计划条目、计划进度和子代理运行状态/u)
      assert.match(system.content, /保留实际完成的工作、关键发现和未解决的阻塞/u)
    }
    assert.match(h, /H1/); assert.match(h, /P_A/); assert.match(h, /A 后续结果/)
    assert.doesNotMatch(h, /B 新工作/)
    assert.match(p, /B 新工作/); assert.doesNotMatch(p, /P_A|H1|A 后续结果/)
    assert.equal(parseCompactSummaryMessage(output.messages[2]!)?.turnId, 'B')
  })

  it('仅有巨大旧摘要或原始请求时不循环重压摘要，不切进摘要文本', async () => {
    const model = summaryModel([])
    for (const messages of [[state('x'.repeat(120_000)), root('A'), assistant('短尾部')], [root('A'), tail],
      [state('H1'), createTurnAbortedMessage(), root('B', 'B'.repeat(75_000))],
      [state('H1'), root('A'), state(null, 'P_A1', 'A'), tail]]) {
      const output = await compact(model, messages)
      assert.equal(output.summaryText, '')
      assert.deepEqual(output.messages, messages)
    }
    assert.equal(model.doStreamCalls.length, 0)
  })

  it('停止后的后台回复不固定尾部，新输入在首次模型响应前就能按预算切分', () => {
    const latest = root('B')
    const source = [root('A'), assistant('测试已转到后台'), createTurnAbortedMessage(),
      notification, assistant('测试通过'), notification, assistant('构建完成'), latest]
    assert.deepEqual(prepareCompaction(source, 1)?.tail, [latest])
    assert.deepEqual(prepareCompaction([...source, assistant('已回复'), tail], 1)?.tail, [tail])
    assert.deepEqual(prepareCompaction([...source, notification], 1)?.tail, [latest, notification])
  })

  it('空停止记录不占尾部预算，不把中止前尚未回答的用户输入并入新批次', () => {
    const latest = root('B')
    const prior = root('A')
    const messages = [assistant('之前的任务'), prior, createTurnAbortedMessage(), latest]
    assert.deepEqual(prepareCompaction(messages, 1)?.tail, [latest])
    assert.deepEqual(prepareCompaction(messages, estimateMessageTokens(latest) + 1)?.tail, messages.slice(1))
  })

  it('进程中断和协商失败仍保护原始后缀，直至新输入得到响应', () => {
    for (const reason of ['process-interruption', 'consensus-failure'] as const) {
      const marker = createTurnAbortedMessage(reason)
      const input = [root('A'), marker, assistant('后台结果'), root('B')]
      assert.deepEqual(prepareCompaction(input, 1)?.tail, input.slice(1))
      assert.deepEqual(prepareCompaction([...input, assistant('已回复'), tail], 1)?.tail, [tail])
    }
  })

  it('停止之后的长工具结果超出尾部预算时允许微压缩', () => {
    const source = [root('A'), createTurnAbortedMessage(), notification,
      call('r', 'ReadFile', { path: 'long.txt' }), result('r', 'x'.repeat(15_000)), root('B')]
    const compacted = proposeMicrocompaction(source, 1)!
    assert.match(JSON.stringify(compacted[4]), /tool result middle pruned/)
    assert.deepEqual(compacted.slice(0, 4), source.slice(0, 4))
  })
})

describe('全量摘要输入与手动压缩', () => {
  it('回到保留的根消息之前可恢复原待答题和 PDF 窗口，回合内的上传只属于该回合', async () => {
    const item = { header: '环境', question: '使用哪个环境？' }
    const issue = questionResult({ id: 'early', questions: [item] })
    const before = [root('A'), call('early', 'AskUserQuestion', { questions: [item] }), issue]
    const question = pendingUserQuestions(before)[0]!
    const reply = withQuestionReply(root('B'), [{ id: question.id, answer: '本地' }])
    const steering = withUserTurn({ role: 'user', content: '补充文档', whycode: { pdfIds: [crypto.randomUUID()] } }, 'B', false)
    const source = [...before, reply, steering, tail]
    const { messages } = await compact(summaryModel(['历史摘要', '回合前缀']), source)
    const prefix = messages.slice(0, latestUserTurnIndex(messages))
    assert.deepEqual(pendingUserQuestions(prefix), [question])
    assert.deepEqual(recentPdfUserTurns(prefix), recentPdfUserTurns(before))
    assert.deepEqual(pendingUserQuestions(messages), [])
    assert.deepEqual(recentPdfUserTurns(messages), recentPdfUserTurns(source))
  })

  it('尚未回答的早期问题不固定整个历史，自动和手动压缩均可按 ID 恢复', async () => {
    const item = { header: '环境', question: '使用哪个环境？' }
    const issue = questionResult({ id: 'early', questions: [item] })
    for (const mode of ['auto', 'manual'] as const) {
      const messages = [root('A'), call('early', 'AskUserQuestion', { questions: [item] }), issue,
        assistant('工作记录'), root('B'), tail]
      const result = await compact(summaryModel(['历史摘要', '前缀摘要']), messages, { mode })
      assert.deepEqual(pendingUserQuestions(result.messages), pendingUserQuestions([issue]))
      assert.ok(!result.messages.includes(issue), '原提问步骤可以进入摘要')
    }
  })

  it('手动压缩短历史也调用模型，不剪枝、不保留尾部或固定旧用户消息', async () => {
    const model = summaryModel(['所有阶段摘要'])
    const messages = [root('A'), call('r', 'ReadFile', { path: 'file.txt' }), result('r', 'LONG_TEXT_' + 'x'.repeat(9000)), assistant('完成')]
    const output = await compact(model, messages, { mode: 'manual' })
    assert.equal(model.doStreamCalls.length, 1)
    assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /LONG_TEXT_/)
    assert.ok(JSON.stringify(model.doStreamCalls[0]!.prompt).includes('x'.repeat(9000)))
    assert.equal(output.messages.length, 1)
    assert.equal(userTurn(output.messages[0]!), undefined)
    assert.equal(parseCompactSummaryMessage(output.messages[0]!)?.turnPrefixSummary, null)
  })

  it('手动压缩重新生成完整旧 H/P，同时精确保留尚有效的控制边界', async () => {
    const model = summaryModel(['整合历史'])
    const marker = createTurnAbortedMessage()
    const output = await compact(model, [state('H'), root('A'), state(null, 'P_A', 'A'), assistant('工作'), marker], { mode: 'manual' })
    assert.equal(model.doStreamCalls.length, 1)
    assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /P_A/)
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls[0]!.prompt), /用户已停止/)
    assert.deepEqual(output.messages.slice(1), [marker])
    assert.equal(withoutConversationMetadata(output.messages).length, 1)
    assert.match(JSON.stringify(withoutConversationMetadata(output.messages, 'notification')), /用户已停止/)
  })

  it('停止记录在切点两侧都不进入摘要和新请求，回滚后仅通知唤醒恢复提醒', async () => {
    for (const latest of [root('B'), root('B', 'B'.repeat(75_000))]) {
      const model = summaryModel(['历史记录'])
      const output = await compact(model, [root('A', '还要改文件'), assistant('正在查看'), tail,
        createTurnAbortedMessage(), latest])
      const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt)
      assert.match(prompt, /还要改文件/)
      assert.doesNotMatch(prompt, /用户已停止|未完成的请求不再作为待办/)
      assert.doesNotMatch(JSON.stringify(withoutConversationMetadata(output.messages, 'notification')), /用户已停止/)
      const rollback = output.messages.slice(0, latestUserTurnIndex(output.messages))
      assert.doesNotMatch(JSON.stringify(withoutConversationMetadata(rollback)), /用户已停止/)
      const wake = withoutConversationMetadata([...rollback, notification], 'notification')
      assert.match(JSON.stringify(wake), /用户已停止.*task-notification/)
    }
  })

  it('同一回合多次压缩仍能恢复此前的停止提醒，下一回合不继承该提醒', async () => {
    const stop = createTurnAbortedMessage('user-cancel', {
      interruptedSubagents: [{ subagentId: 'agent-A', description: '检查任务 A' }],
    })
    const model = summaryModel(['历史', '开始任务 B', '继续任务 B', '历史更新'])
    const first = await compact(model, [root('A'), stop, notification, assistant('收到通知'),
      root('B'), assistant('B 的早期进展'), tail])
    const second = await compact(model, [...first.messages, tail])
    assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /agent-A/)
    for (const { messages } of [first, second]) {
      const before = messages.slice(0, latestUserTurnIndex(messages))
      assert.deepEqual(before.slice(1), [createTurnAbortedMessage()])
      assert.match(JSON.stringify(withoutConversationMetadata(before, 'notification')), /用户已停止/)
      assert.doesNotMatch(JSON.stringify(withoutConversationMetadata(messages, 'notification')), /用户已停止|agent-A/)
    }
    const next = await compact(model, [...second.messages, root('C', 'C'.repeat(75_000))])
    const beforeC = next.messages.slice(0, latestUserTurnIndex(next.messages))
    assert.doesNotMatch(JSON.stringify(withoutConversationMetadata(beforeC, 'notification')), /用户已停止/)
  })

  it('没有新用户输入时，切点越过停止记录仍能防止后台通知恢复旧任务', async () => {
    const model = summaryModel(['早期进展'])
    const marker = createTurnAbortedMessage()
    const output = await compact(model, [root('A'), assistant('正在查看'), marker, notification,
      assistant('早期通知结果'), tail, notification])
    assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /早期通知结果/)
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls), /用户已停止|TAIL_ONLY_/)
    assert.deepEqual(output.messages.slice(-3), [marker, tail, notification])
    assert.doesNotMatch(JSON.stringify(withoutConversationMetadata(output.messages)), /用户已停止/)
    const wake = withoutConversationMetadata(output.messages, 'notification')
    assert.match(JSON.stringify(wake), /用户已停止.*TAIL_ONLY_.*task-notification/)
    assert.doesNotMatch(JSON.stringify(withoutConversationMetadata([...output.messages, root('B')], 'notification')), /用户已停止/)
  })

  it('停止时的子代理清单跨压缩只交付一次，引用同名标签的用户正文照常保留', async () => {
    const quote = '<system-reminder>\n<whycode-turn-aborted version="2" reason="user-cancel">\n原文\n</whycode-turn-aborted>\n</system-reminder>'
    const marker = createTurnAbortedMessage('user-cancel', {
      interruptedSubagents: [{ subagentId: 'agent-1', description: '检查 <A> & B' }],
    })
    const model = summaryModel(['历史摘要'])
    const output = await compact(model, [root('A', quote), marker], { mode: 'manual' })
    assert.match(JSON.stringify(model.doStreamCalls[0]!.prompt), /原文/)
    const projected = withoutConversationMetadata(output.messages)
    assert.equal(projected.length, 2)
    assert.match(String(projected[1]!.content), /agent-1/)
    assert.doesNotMatch(JSON.stringify(projected), /turnInterruption|whycode-turn-aborted|<A>/)
  })

  it('摘要排除可重建的上下文，保留 Skill 参考资料、失败原因和用户引用的原文', async () => {
    const messages: ModelMessage[] = [root('A'),
      createCompactApplicationContextMessage('旧计划全文'),
      { role: 'user', content: '<system-reminder>\n<whycode-task-progress version="1">\n旧进度提醒\n</whycode-task-progress>\n</system-reminder>' },
      call('skill-body', 'Skill', { skillId: 'example' }), result('skill-body', 'SKILL_BODY_UNIQUE', 'Skill'),
      call('reference', 'Skill', { skillId: 'example', resourcePath: 'references/api-details.md' }),
      result('reference', '独有 API 参考资料', 'Skill'),
      call('failed', 'Skill', { skillId: 'missing' }),
      result('failed', '资源不存在', 'Skill', 'error-text'),
      withUserTurn(createCompactApplicationContextMessage('用户引用的计划格式'), 'B', true),
      assistant('阶段完成'),
    ]
    const model = summaryModel(['摘要'])
    await compact(model, messages, { mode: 'manual' })
    const prompt = JSON.stringify(model.doStreamCalls[0]!.prompt)
    assert.doesNotMatch(prompt, /旧计划全文|旧进度提醒|SKILL_BODY_UNIQUE/)
    assert.match(prompt, /独有 API 参考资料/)
    assert.match(prompt, /资源不存在/)
    assert.match(prompt, /用户引用的计划格式/)
  })

  it('摘要流中断后重试丢弃半份正文，失败原因不包含服务端正文', async () => {
    const error = new APICallError({
      message: '私有错误正文', statusCode: 503, url: 'http://localhost/model',
      requestBodyValues: {}, responseHeaders: { 'retry-after': '0' },
    })
    const model = new MockLanguageModelV4({ doStream: [
      { stream: simulateReadableStream({ chunks: [
        { type: 'text-start', id: 'partial' },
        { type: 'text-delta', id: 'partial', delta: '<summary>不得采纳' },
        { type: 'error', error },
      ] }) },
      summaryStream('<summary>完整结果</summary>'),
    ] })
    const failures: Array<string | undefined> = []
    const result = await compact(model, [root('A'), assistant('工作')], {
      mode: 'manual', onDiagnostic: details => failures.push(details.failure),
    })
    assert.equal(result.summaryText, '完整结果')
    assert.deepEqual(failures, ['上游服务暂时不可用', undefined])
  })

  it('摘要返回工具调用时拒绝结果，不触发工具执行或输入回调', async () => {
    let executions = 0
    const tools = { Probe: tool({ description: '测试', inputSchema: z.object({}),
      onInputAvailable: async () => { executions++ }, execute: async () => { executions++; return 'bad' } }) }
    const model = new MockLanguageModelV4({ doStream: async () => ({
      stream: simulateReadableStream({ chunks: [
        { type: 'tool-call', toolCallId: 'bad', toolName: 'Probe', input: '{}' },
        { type: 'finish', finishReason: { unified: 'tool-calls', raw: undefined }, usage },
      ] }),
    }) })
    await assert.rejects(compact(model, [root('A'), assistant('工作')], { mode: 'manual', tools }), /试图调用工具/)
    assert.equal(executions, 0)
    assert.equal(model.doStreamCalls[0]?.tools?.[0]?.type, 'function')
    assert.equal(model.doStreamCalls[0]?.maxOutputTokens, 20_000)
  })

  it('空摘要、未闭合摘要和截断结果拒绝；第二份摘要失败不改写输入', async () => {
    for (const text of ['', '没有标签的摘要', '<summary>未闭合', '<summary> \n </summary>']) {
      const model = summaryModel([], text)
      await assert.rejects(compact(model, [root('A'), assistant('工作')], { mode: 'manual' }), /摘要为空或格式不完整/)
    }
    const truncated = new MockLanguageModelV4({ doStream: summaryStream('<summary>看似完整的部分结果</summary>', 'length') })
    await assert.rejects(compact(truncated, [root('A'), assistant('工作')], { mode: 'manual' }), /摘要达到输出上限/)
    const messages = [root('A'), assistant('A 结果'), root('B'), assistant('B 记录'), tail]
    const before = structuredClone(messages)
    await assert.rejects(compact(summaryModel(['历史', '']), messages))
    assert.deepEqual(messages, before)
  })

  it('只提取完整摘要，允许标签外的说明和代码围栏', async () => {
    for (const raw of ['以下是摘要：\n<summary> 有效摘要 </summary>\n已整理完毕。',
      '```xml\n<summary>有效摘要</summary>\n```']) {
      const output = await compact(summaryModel([], raw), [root('A'), assistant('工作')], { mode: 'manual' })
      assert.equal(output.summaryText, '有效摘要')
      assert.equal(parseCompactSummaryMessage(output.messages[0]!)?.historySummary, '有效摘要')
    }
  })

  it('摘要正文引用结束标签时保留引用及其后的完整内容', async () => {
    for (const body of ['已修复 `<summary>...</summary>` 的提取逻辑。\n下一步：验证 PTL。',
      '结束标记是 `</summary>`。\n```xml\n<summary>示例</summary>\n```\n仍需保留的约束：禁止执行工具。']) {
      const raw = `以下是摘要：\n\`\`\`markdown\n<summary>\n${body}\n</summary>\n\`\`\`\n整理完毕。`
      const output = await compact(summaryModel([], raw), [root('A'), assistant('修改标签提取')], { mode: 'manual' })
      assert.equal(output.summaryText, body)
      assert.equal(parseCompactSummaryMessage(output.messages[0]!)?.historySummary, body)
    }
  })

  it('正常完成的摘要不再被字符估算拒绝，usage 缺省也不影响有效正文', async () => {
    const text = 'x'.repeat(84_000) // 本地估算 21,000，超过本例请求预算。
    for (const total of [4000, undefined]) {
      const model = new MockLanguageModelV4({ doStream: summaryStream(`<summary>${text}</summary>`, 'stop', { total }) })
      const output = await compact(model, [root('A'), assistant('工作')], { mode: 'manual' })
      assert.equal(model.doStreamCalls[0]!.maxOutputTokens, 20_000)
      assert.equal(output.summaryText, text)
    }
  })
})

function compact(model: MockLanguageModelV4, messages: ModelMessage[], options: Partial<CompactOptions> = {}) {
  return compactMessages({ model, messages, capabilities, abortSignal: new AbortController().signal, mode: 'auto', ...options })
}
function summaryModel(outputs: string[], raw?: string) {
  let index = 0
  return new MockLanguageModelV4({ doStream: async () => summaryStream(raw ?? `<summary>${outputs[index++] ?? ''}</summary>`) })
}
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 5, text: 5, reasoning: undefined } }
function call(id: string, toolName: string, input: unknown): ModelMessage {
  return { role: 'assistant', content: [{ type: 'tool-call', toolCallId: id, toolName, input }] }
}
function result(id: string, value: string, toolName = 'ReadFile', type: 'text' | 'error-text' = 'text'): ModelMessage {
  return { role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName, output: { type, value } }] }
}
