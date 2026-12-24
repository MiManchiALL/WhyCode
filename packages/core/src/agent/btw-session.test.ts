import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { z } from 'zod'
import type { CoreEvent } from '../events.ts'
import type { ModelEntry } from '../providers/registry.ts'
import type { BtwTurnContext, BtwTurnResult } from '../session/btw.ts'
import { btwToolStepEvents } from '../session/btw.ts'
import { SkillCatalogService } from '../skills/catalog.ts'
import { answerFirstQuestion } from '../test-fixtures/user-questions.ts'
import { BUILTIN_TOOLS } from '../tools/registry.ts'
import { buildTool } from '../tools/tool.ts'
import { createWebSearchTool } from '../tools/web-search/index.ts'
import { createWebFetchTool, WebPageError } from '../tools/web-page/index.ts'
import { localWorkspaceIO } from '../workspace/io.ts'
import { AgentSession } from './session.ts'

describe('BTW 独立侧对话', () => {
  it('侧对话连续四次读取同一文件，模型收到每次成功结果', async t => {
    const path = fileURLToPath(new URL('../tools/tool.ts', import.meta.url))
    const model = new MockLanguageModelV4({ doStream: [
      ...Array.from({ length: 4 }, (_, i) => parallelToolStep([
        { toolName: 'ReadFile', toolCallId: `read-${i}`, input: { path } },
      ])),
      finalStep('已核实文件。'),
    ] })
    const session = createSession(model)
    t.after(() => session.dispose())
    assert.equal(await session.handleBtwMessage(btwContext('btw', '检查工具定义', []), lifecycle([])), 'completed')
    const results = model.doStreamCalls[4]!.prompt.flatMap(message => message.role === 'tool' ? message.content : [])
    const reads = results.filter(result => result.type === 'tool-result')
    assert.deepEqual(reads.map(read => read.toolCallId), ['read-0', 'read-1', 'read-2', 'read-3'])
    for (const { output } of reads) {
      assert.ok(output.type === 'text' && output.value.includes('interface ToolDefinition'))
      assert.deepEqual(output, reads[0]!.output)
    }
  })

  it('Main 与 BTW 续轮只收到参数诊断，批内成功结果仍与原调用配对', async () => {
    const invalid = [
      { toolName: 'ReadFile', input: { path: 'a.txt', offset: 0 } },
      { toolName: 'Grep', input: { pattern: 'x', gitignore: 'false' } },
      { toolName: 'Glob', input: { pattern: '*.ts', offset: -1 } },
      { toolName: 'EditFile', input: { edits: [{ path: 'a.txt', oldText: 'x'.repeat(1_000),
        newText: 'y'.repeat(1_000), replaceAll: 'yes' }] } },
      { toolName: 'ListDir', input: { path: '.', limit: 1 } },
      { toolName: 'ListDir', toolCallId: 'large-page', input: { path: '.', limit: 2_001 } },
      { toolName: 'ListDir', toolCallId: 'bad-json', input: '{!' },
    ]
    for (const mode of ['main', 'btw']) {
      const model = new MockLanguageModelV4({ doStream: [parallelToolStep(invalid), finalStep('已核实。')] })
      const session = createSession(model)
      const outcome = mode === 'main' ? await session.handleUserMessage('检查参数')
        : await session.handleBtwMessage(btwContext('btw', '检查参数', []), lifecycle([]))
      assert.equal(outcome, 'completed')
      const results = model.doStreamCalls[1]!.prompt.flatMap(m => m.role === 'tool' ? m.content : [])
      const outputs = new Map(results.flatMap(p => p.type === 'tool-result' ? [[p.toolCallId, p.output] as const] : []))
      for (const [tool, reason] of [
        ['ReadFile', 'offset 至少为 1，收到 0。'], ['Grep', 'gitignore 应为布尔值，收到字符串。'],
        ['Glob', 'offset 至少为 0，收到 -1。'], ['EditFile', 'edits[0].replaceAll 应为布尔值，收到字符串。'],
      ]) {
        assert.deepEqual(outputs.get('btw-' + tool), { type: 'error-text', value: reason })
      }
      assert.equal(outputs.get('btw-ListDir')?.type, 'text')
      assert.deepEqual(outputs.get('large-page'), { type: 'error-text', value: 'limit 最大为 2000，收到 2001。' })
      assert.deepEqual(outputs.get('bad-json'), { type: 'error-text', value: '工具参数必须是有效的 JSON。' })
    }
  })

  it('下一轮接收可修正的文件及搜索错误', async () => {
    const model = new MockLanguageModelV4({ doStream: [parallelToolStep([
      { toolName: 'ReadFile', input: { path: 'missing/a.txt' } },
      { toolName: 'Grep', input: { pattern: 'a', path: 'missing/subdir' } },
      { toolName: 'Glob', input: { pattern: '*.ts', path: 'missing/subdir' } },
      { toolName: 'Grep', toolCallId: 'bad-pattern', input: { pattern: '[', path: 'package.json' } },
    ]), finalStep('已收到。')] })
    assert.equal(await createSession(model).handleUserMessage('读取和搜索'), 'completed')
    const results = model.doStreamCalls[1]!.prompt.flatMap(m => m.role === 'tool' ? m.content : [])
    const outputs = new Map(results.flatMap(p => p.type === 'tool-result' ? [[p.toolCallId, p.output] as const] : []))
    assert.deepEqual(outputs.get('btw-ReadFile'), { type: 'error-text', value: '文件不存在' })
    assert.deepEqual(outputs.get('btw-Grep'), { type: 'error-text', value: '搜索路径不存在' })
    assert.deepEqual(outputs.get('btw-Glob'), { type: 'error-text', value: '搜索路径不存在' })
    const pattern = outputs.get('bad-pattern')
    assert.ok(pattern?.type === 'error-text')
    assert.match(pattern.value, /unclosed|unterminated/i)
    assert.doesNotMatch(pattern.value, /工具执行出错|ripgrep 执行失败/)
  })

  it('取消目录刷新后 BTW 沿用上次成功的 Skill，下一次 Main 仍重新发现', async t => {
    const home = await mkdtemp(join(tmpdir(), 'whycode-btw-skills-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const folder = join(home, '.whycode', 'skills', 'last-good')
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, 'SKILL.md'), '---\nname: last-good\ndescription: 保留目录\n---\n正文')
    const io = { ...localWorkspaceIO, fs: { ...localWorkspaceIO.fs } }
    const model = new MockLanguageModelV4({ doStream: async () => finalStep('完成') })
    const session = createSession(model, {
      promptContext: { projectDir: home, osPlatform: process.platform },
      skillCatalog: new SkillCatalogService({ homeDir: home, workspaceIO: io }),
    })
    t.after(() => session.dispose())
    assert.equal(await session.handleUserMessage('主问题'), 'completed')
    const listing = t.mock.method(io.fs, 'readdir', async (...args: Parameters<typeof io.fs.readdir>) => {
      const entries = await localWorkspaceIO.fs.readdir(...args)
      session.abort()
      return entries
    })
    assert.equal(await session.handleUserMessage('刷新期间停止'), 'aborted')
    listing.mock.restore()
    await rm(join(folder, 'SKILL.md'))
    assert.equal(await session.handleBtwMessage(btwContext('btw', '临时问题', []), lifecycle([])), 'completed')
    assert.equal(model.doStreamCalls.length, 2)
    const side = model.doStreamCalls[1]!
    assert.ok(side.tools?.some(tool => tool.name === 'Skill'))
    assert.match(JSON.stringify(side.prompt), /last-good/)
    assert.equal(await session.handleUserMessage('重新读取'), 'completed')
    assert.ok(!model.doStreamCalls[2]!.tools?.some(tool => tool.name === 'Skill'))
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls[2]!.prompt), /last-good/)
  })

  it('Main、BTW 与续问共享 System、完整工具和 Skill 目录前缀，侧结果不进入 Main', async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'whycode-btw-skills-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const skillDir = join(home, '.whycode', 'skills', 'cache-probe')
    await mkdir(skillDir, { recursive: true })
    await writeFile(join(skillDir, 'SKILL.md'), '---\nname: cache-probe\ndescription: 检查请求前缀\n---\n按需核实。')
    const model = new MockLanguageModelV4({
      doStream: [
        finalStep('主回答'),
        readFileStep(),
        finalStep(['第一轮侧回答', '补充依据']),
        finalStep('第二轮侧回答'),
      ],
    })
    const session = createSession(model, {
      skillCatalog: new SkillCatalogService({ homeDir: home }),
      mainTools: [
        createWebSearchTool({ search: async () => ({ results: [] }) }),
        createWebFetchTool({ fetchPage: async () => assert.fail(), findInPage: async () => assert.fail() }),
      ],
    })
    assert.equal(await session.handleUserMessage('主问题'), 'completed')
    const mainSnapshot = session.captureMessageSnapshot()

    const first = btwContext('btw', '第一轮侧问题', [])
    const firstSettled: BtwTurnResult[] = []
    assert.equal(await session.handleBtwMessage(first, lifecycle(firstSettled)), 'completed')
    assert.deepEqual(firstSettled[0]?.assistantText, [
      { type: 'text', text: '第一轮侧回答' }, { type: 'text', text: '补充依据' },
    ])
    assert.deepEqual(session.captureMessageSnapshot(), mainSnapshot)

    const second = btwContext('bbtw', '第二轮侧问题', [{
      inputId: first.inputId,
      conversationId: first.conversationId,
      turnIndex: 1,
      mode: 'btw',
      text: first.text,
      attachments: [],
      outcome: 'completed',
      assistantText: firstSettled[0]!.assistantText,
      toolSteps: firstSettled[0]!.toolSteps,
    }], first.conversationId, 2)
    const secondSettled: BtwTurnResult[] = []
    assert.equal(await session.handleBtwMessage(second, lifecycle(secondSettled)), 'completed')
    assert.equal(secondSettled[0]?.assistantText, '第二轮侧回答')
    assert.deepEqual(session.captureMessageSnapshot(), mainSnapshot)

    const firstSideCall = model.doStreamCalls[1]!
    const secondSideCall = model.doStreamCalls[3]!
    const mainCall = model.doStreamCalls[0]!
    assert.ok(mainCall.tools?.some((tool) => tool.name === 'Skill'))
    assert.match(JSON.stringify(mainCall.prompt), /whycode-skill-catalog/)
    for (const call of model.doStreamCalls.slice(1)) {
      assert.deepEqual(call.tools, mainCall.tools)
      assert.deepEqual(call.providerOptions, mainCall.providerOptions)
      assert.deepEqual(call.prompt.slice(0, mainCall.prompt.length), mainCall.prompt)
    }
    const previousSideCall = model.doStreamCalls[2]!
    assert.deepEqual(
      secondSideCall.prompt.slice(0, previousSideCall.prompt.length),
      previousSideCall.prompt,
    )
    assert.equal(JSON.stringify(firstSideCall.prompt).match(/<whycode-btw version=/g)?.length, 1)
    assert.equal(JSON.stringify(secondSideCall.prompt).match(/<whycode-btw version=/g)?.length, 2)
    assert.equal(firstSettled[0]!.toolSteps?.length, 1)
    assert.match(JSON.stringify(model.doStreamCalls[2]!.prompt), /interface ToolDefinition/)
    assert.match(JSON.stringify(secondSideCall.prompt), /interface ToolDefinition/)
    assert.match(JSON.stringify(firstSideCall.prompt), /主问题/)
    assert.match(JSON.stringify(firstSideCall.prompt), /主回答/)
    assert.match(JSON.stringify(firstSideCall.prompt), /第一轮侧问题/)
    assert.doesNotMatch(JSON.stringify(firstSideCall.prompt), /第一轮侧回答/)
    assert.match(JSON.stringify(secondSideCall.prompt), /第一轮侧问题/)
    assert.match(JSON.stringify(secondSideCall.prompt), /第一轮侧回答/)
    assert.match(JSON.stringify(secondSideCall.prompt), /第二轮侧问题/)
    assert.match(JSON.stringify(secondSideCall.prompt), /不推进主任务/)
  })

  it('临时调研直接在正文引用来源，不增加工具步骤且不进入 Main', async () => {
    const text = '结论 [公开文档](https://example.com/docs "whycode:source")'
    const model = new MockLanguageModelV4({ doStream: [
      finalStep('主回答'), finalStep(text),
    ] })
    const session = createSession(model)
    await session.handleUserMessage('主问题')
    const main = session.captureMessageSnapshot()
    const results: BtwTurnResult[] = []
    await session.handleBtwMessage(btwContext('btw', '临时调研', []), lifecycle(results))
    assert.deepEqual(session.captureMessageSnapshot(), main)
    assert.equal(results[0]?.assistantText, text)
    assert.equal(results[0]?.toolSteps?.length ?? 0, 0)
    assert.equal(model.doStreamCalls.length, 2)
    assert.deepEqual(model.doStreamCalls[0]?.tools, model.doStreamCalls[1]?.tools)
  })

  it('越界工具在审批之前失败，结果交回模型且不影响只读工具和后续 Main', async () => {
    for (const mode of ['default', 'auto'] as const) {
      const executed: string[] = []
      const events: CoreEvent[] = []
      const model = new MockLanguageModelV4({ doStream: [
        finalStep('主回答'),
        parallelToolStep([
          { toolName: 'BlockedControl', input: {} },
          { toolName: 'WriteFile', input: { path: 'blocked.txt', content: '不应写入' } },
          { toolName: 'RunCommand', input: { command: 'echo blocked' } },
          { toolName: 'ReadFile', input: { path: fileURLToPath(new URL('../tools/tool.ts', import.meta.url)) } },
        ]),
        finalStep('依据读取结果回答'),
        toolStep('RunCommand', { command: 'echo main' }),
        finalStep('主任务完成'),
      ] })
      let approvals = 0
      const session = createSession(model, {
        baseTools: BUILTIN_TOOLS.map((def) => def.isReadOnly ? def : {
          ...def,
          execute: async () => {
            executed.push(def.name)
            return { data: '已执行', isError: false }
          },
        }),
        extraTools: [buildTool({
          name: 'BlockedControl', description: '受限控制工具', prompt: '受限控制工具',
          inputSchema: z.object({}), kind: 'control', isReadOnly: false,
          endsTurnOnSuccess: true,
          execute: async () => {
            executed.push('BlockedControl')
            return { data: '已执行', isError: false }
          },
        })],
        requestApproval: async () => { approvals++; return { approved: true } },
      })
      session.setPermissionMode(mode)
      await session.handleUserMessage('主问题')
      const mainSnapshot = session.captureMessageSnapshot()
      const taskSnapshot = session.captureTaskStateSnapshot()
      const results: BtwTurnResult[] = []
      assert.equal(await session.handleBtwMessage(btwContext('btw', '侧问题', []), {
        ...lifecycle(results), emit: (event) => events.push(event),
      }), 'completed')
      assert.deepEqual(executed, [])
      assert.equal(approvals, 0)
      assert.deepEqual(session.captureMessageSnapshot(), mainSnapshot)
      assert.deepEqual(session.captureTaskStateSnapshot(), taskSnapshot)
      assert.match(JSON.stringify(model.doStreamCalls[2]?.prompt), /临时对话不允许使用 WriteFile/)
      assert.match(JSON.stringify(model.doStreamCalls[2]?.prompt), /interface ToolDefinition/)
      const rejectedIds = new Set(['btw-BlockedControl', 'btw-WriteFile', 'btw-RunCommand'])
      assert.deepEqual(new Set(results[0]?.toolSteps?.[0]?.toolErrors), rejectedIds)
      for (const emitted of [events, btwToolStepEvents(results[0]!.toolSteps!)]) {
        const errors = emitted.flatMap((event) =>
          event.type === 'tool-end' && event.isError ? [event.toolUseId] : [])
        assert.deepEqual(new Set(errors), rejectedIds)
      }
      assert.equal(await session.handleUserMessage('继续主任务'), 'completed')
      assert.deepEqual(executed, ['RunCommand'])
    }
  })

  it('续接被停止的侧轮次时保留原输入和部分回复，不附加用户停止提醒', async () => {
    const model = new MockLanguageModelV4({ doStream: [finalStep('续接回答')] })
    const session = createSession(model)
    const conversationId = randomUUID()
    const context = btwContext('bbtw', '换一个角度回答', [{
      inputId: randomUUID(),
      conversationId,
      turnIndex: 1,
      mode: 'btw',
      text: '第一轮侧问题',
      attachments: [],
      outcome: 'stopped',
      assistantText: '尚未说完的部分',
      interruptionReason: 'user-cancel',
    }], conversationId, 2)

    assert.equal(await session.handleBtwMessage(context, lifecycle([])), 'completed')
    const request = JSON.stringify(model.doStreamCalls[0]?.prompt)
    assert.match(request, /第一轮侧问题/)
    assert.match(request, /尚未说完的部分/)
    assert.doesNotMatch(request, /whycode-turn-aborted|上一回合已被用户主动停止/)
    assert.match(request, /换一个角度回答/)
  })

  it('网页工具复用 Main 的记住授权与全自动设置，失败仍交回模型判断', async () => {
    for (const mode of ['default', 'auto'] as const) {
      const model = new MockLanguageModelV4({ doStream: [
        toolStep('WebSearch', { query: '主问题' }), finalStep('主回答'),
        toolStep('WebSearch', { query: '侧问题' }),
        toolStep('WebFetch', { url: 'https://example.com/private' }), finalStep('来源无法访问'),
      ] })
      let approvals = 0
      let searches = 0
      const session = createSession(model, {
        mainTools: [
          createWebSearchTool({ search: async () => { searches++; return { results: [] } } }),
          createWebFetchTool({
            findInPage: async () => assert.fail(),
            fetchPage: async () => { throw new WebPageError('网页需要登录') },
          }),
        ],
        requestApproval: async () => { approvals++; return { approved: true, remember: true } },
      })
      session.setPermissionMode(mode)
      await session.handleUserMessage('主问题')
      const snapshot = session.captureMessageSnapshot()
      const results: BtwTurnResult[] = []
      await session.handleBtwMessage(btwContext('btw', '侧问题', []), lifecycle(results))
      assert.equal(searches, 2)
      assert.equal(approvals, mode === 'auto' ? 0 : 2)
      assert.equal(results[0]?.outcome, 'completed')
      assert.deepEqual(results[0]?.toolSteps?.[1]?.toolErrors, ['btw-WebFetch'])
      assert.match(JSON.stringify(model.doStreamCalls[4]?.prompt), /网页需要登录/)
      assert.deepEqual(session.captureMessageSnapshot(), snapshot)
    }
  })

  it('侧问期间提交 Main 留下的问题答案，侧问正常完成后再将答案交给 Main', async () => {
    const model = new MockLanguageModelV4({ doStream: [
      toolStep('AskUserQuestion', { questions: [{ header: '方向', question: '接下来做什么？' }] }),
      finalStep('等待确认'), finalStep('侧问已解答'), finalStep('收到答案'),
    ] })
    const session = createSession(model)
    assert.equal(await session.handleUserMessage('主问题'), 'waiting-user')
    const results: BtwTurnResult[] = []
    const outcome = await session.handleBtwMessage(btwContext('btw', '独立的侧问', []), {
      ...lifecycle(results),
      emit(event) {
        if (event.type === 'text-delta') answerFirstQuestion(session, '先整理资料')
      },
    })
    assert.equal(results[0]?.outcome, 'completed')
    assert.equal(results[0]?.assistantText, '侧问已解答')
    assert.equal(outcome, 'completed')
    assert.equal(model.doStreamCalls.length, 4)
    assert.doesNotMatch(JSON.stringify(model.doStreamCalls[2]!.prompt), /先整理资料/)
    assert.match(JSON.stringify(model.doStreamCalls[3]!.prompt), /先整理资料/)
    assert.equal(session.pendingQuestions.length, 0)
  })

  it('BTW 回复提交期间停止，已排队输入保留且不启动空白或后续请求', async () => {
    let onSettling!: () => void, release!: () => void
    const settling = new Promise<void>(resolve => { onSettling = resolve })
    const settled = new Promise<void>(resolve => { release = resolve })
    const model = new MockLanguageModelV4({ doStream: async () => finalStep('完成') })
    const events: CoreEvent[] = []
    const session = createSession(model, { emit: event => events.push(event) })
    let queued = false
    const running = session.handleBtwMessage(btwContext('btw', '侧问题', []), {
      emit: event => {
        if (event.type === 'text-delta' && !queued) {
          queued = true
          session.handleUserMessage('后续请求')
        }
      },
      onSettled: async () => { onSettling(); await settled },
    })
    await settling
    session.abort()
    release()
    assert.equal(await running, 'completed')
    assert.equal(model.doStreamCalls.length, 1)
    const input = events.find(event => event.type === 'message-queued')
    assert.ok(input)
    assert.equal(session.isQueuedUserInput(input.id), true)
    assert.equal(await session.handleUserMessage('新请求'), 'completed')
    assert.equal(model.doStreamCalls.length, 3)
  })

  for (const reason of ['user-cancel', 'process-interruption'] as const) {
    it(`停止 BTW 保留原因，并取消正在等待的网页工具：${reason}`, async () => {
      let onStarted!: () => void
      const started = new Promise<void>((resolve) => { onStarted = resolve })
      let signal: AbortSignal | undefined
      const model = new MockLanguageModelV4({
        doStream: [toolStep('WebFetch', { url: 'https://example.com/slow' })],
      })
      const session = createSession(model, {
        mainTools: [createWebFetchTool({
          findInPage: async () => assert.fail(),
          fetchPage: async (_request, abortSignal) => {
            signal = abortSignal
            onStarted()
            return new Promise((_resolve, reject) => {
              abortSignal.addEventListener('abort', () => reject(new Error('已取消')), { once: true })
            })
          },
        })],
      })
      session.setPermissionMode('auto')
      const results: BtwTurnResult[] = []
      const running = session.handleBtwMessage(btwContext('btw', '读取网页', []), lifecycle(results))
      await started
      session.abort(reason)
      assert.equal(await running, 'aborted')
      assert.equal(signal?.aborted, true)
      assert.equal(signal?.reason, reason)
      assert.equal(results[0]?.interruptionReason, reason)
      assert.equal(model.doStreamCalls.length, 1)
      assert.deepEqual(session.captureMessageSnapshot(), [])
    })
  }
})

function createSession(
  model: MockLanguageModelV4,
  options: Partial<ConstructorParameters<typeof AgentSession>[0]> = {},
): AgentSession {
  return new AgentSession({
    model: modelEntry(model),
    providerConfig: { apiKey: 'test' },
    promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
    emit: () => {},
    requestApproval: async () => ({ approved: false }),
    ...options,
  })
}

function lifecycle(results: BtwTurnResult[]) {
  return {
    emit: (_event: CoreEvent) => {},
    onSettled: async (result: BtwTurnResult) => {
      results.push(result)
    },
  }
}

function btwContext(
  mode: 'btw' | 'bbtw',
  text: string,
  history: BtwTurnContext['history'],
  conversationId: string = randomUUID(),
  turnIndex = 1,
): BtwTurnContext {
  return {
    inputId: randomUUID(),
    conversationId,
    turnIndex,
    mode,
    text,
    attachments: [],
    history,
  }
}

function modelEntry(model: MockLanguageModelV4): ModelEntry {
  return {
    id: 'test:btw',
    displayName: 'BTW Mock',
    provider: 'openai',
    protocol: 'openai-responses',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: true,
      reasoningExposure: 'none',
      structuredOutput: 'tool-based',
      promptCaching: 'none',
      contextWindow: 100_000,
      maxOutput: 4_000,
    },
    create: () => model,
  }
}

function finalStep(text: string | string[]) {
  const parts = typeof text === 'string' ? [text] : text
  return {
    stream: simulateReadableStream({
      chunks: [
        ...parts.flatMap((delta, index) => [
          { type: 'text-start' as const, id: String(index) },
          { type: 'text-delta' as const, id: String(index), delta },
          { type: 'text-end' as const, id: String(index) },
        ]),
        {
          type: 'finish' as const,
          finishReason: { unified: 'stop' as const, raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 5, text: 5, reasoning: undefined },
          },
        },
      ],
    }),
  }
}

function readFileStep() {
  return toolStep('ReadFile', { path: fileURLToPath(new URL('../tools/tool.ts', import.meta.url)) })
}

function toolStep(toolName: string, input: Record<string, unknown>) {
  return parallelToolStep([{ toolName, input }])
}

function parallelToolStep(calls: { toolName: string; input: Record<string, unknown> | string; toolCallId?: string }[]) {
  return {
    stream: simulateReadableStream({
      chunks: [
        ...calls.map(({ toolName, toolCallId, input }) => ({
          type: 'tool-call' as const,
          toolCallId: toolCallId ?? `btw-${toolName}`, toolName,
          input: typeof input === 'string' ? input : JSON.stringify(input),
        })),
        {
          type: 'finish' as const,
          finishReason: { unified: 'tool-calls' as const, raw: undefined },
          usage: {
            inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: { total: 5, text: 5, reasoning: undefined },
          },
        },
      ],
    }),
  }
}
