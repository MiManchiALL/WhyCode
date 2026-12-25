import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import type { CoreEvent } from '../events.ts'
import type { ModelEntry } from '../providers/registry.ts'
import { SessionStore } from '../session/store.ts'
import {
  CAPTURE_SCREENSHOT_TOOL_NAME,
  createScreenshotCaptureRequestSchema,
  createCaptureScreenshotTool,
} from '../tools/capture-screenshot/index.ts'
import { checkToolAuthorization } from '../permissions/engine.ts'
import { createPermissionContext } from '../permissions/types.ts'
import { AgentSession } from './session.ts'
import { localWorkspace } from '../workspace/types.ts'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
)

describe('CaptureScreenshot Agent 链路', () => {
  it('传入路径只返回启动文字，下一次按窗口身份调用才生成图片', async t => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-capture-start-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const store = new SessionStore(root)
    const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:vision' })
    let step = 0
    const events: CoreEvent[] = []
    const model = new MockLanguageModelV4({ doStream: async options => {
      if (step++ === 0) return toolStep({ target: 'window', application_path: 'C:\\Apps\\Example.exe' })
      if (step === 2) {
        assert.match(JSON.stringify(options.prompt), /本次未截图/)
        assert.equal(events.filter(event => event.type === 'image-viewed').length, 0)
        assert.equal(JSON.stringify(options.prompt).includes(ONE_PIXEL_PNG.toString('base64')), false)
        return toolStep({ target: 'window', window_id: '123:456' }, 'capture-2')
      }
      assert.equal(JSON.stringify(options.prompt).includes(ONE_PIXEL_PNG.toString('base64')), true)
      return finalStep('已截图。')
    } })
    const session = new AgentSession({
      model: modelEntry(model), providerConfig: { apiKey: 'test' }, sessionRecorder: journal,
      promptContext: { projectDir: process.cwd(), osPlatform: 'win32' }, emit: event => events.push(event),
      requestApproval: async () => { throw new Error('自动档不应审批') },
      captureScreenshot: async request => {
        if (request.application_path) return { type: 'application-start', description: '已启动，本次未截图；再次按 window_id=123:456 截图。' }
        assert.equal(request.window_id, '123:456')
        return { name: 'window.png', bytes: ONE_PIXEL_PNG, description: '已截取窗口' }
      },
    })
    session.setPermissionMode('auto')
    assert.equal(await session.handleUserMessage('启动应用再截图'), 'completed')
    assert.equal(events.filter(event => event.type === 'image-viewed').length, 1)
    assert.equal((await store.open(journal.sessionId)).initialImageAttachments.length, 1)
  })

  it('同一步的修改、截图、再修改按原顺序执行，图片随各自结果交给下一轮模型', async t => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-capture-order-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const projectDir = join(root, 'project')
    await mkdir(projectDir)
    const journal = await new SessionStore(join(root, 'sessions')).create({
      workspace: localWorkspace(projectDir), modelId: 'test:vision',
    })
    const calls = [
      ['WriteFile', { path: 'view.txt', content: 'before' }],
      [CAPTURE_SCREENSHOT_TOOL_NAME, { target: 'window', window_title: 'Fixture' }],
      ['WriteFile', { path: 'view.txt', content: 'after' }],
      [CAPTURE_SCREENSHOT_TOOL_NAME, { target: 'window', window_title: 'Fixture' }],
    ] as const
    let step = 0
    const model = new MockLanguageModelV4({ doStream: async options => {
      if (step++ === 0) return { stream: simulateReadableStream({ chunks: [
        ...calls.map(([toolName, input], index) => ({ type: 'tool-call' as const, toolCallId: `call-${index}`, toolName, input: JSON.stringify(input) })),
        { type: 'finish' as const, finishReason: { unified: 'tool-calls' as const, raw: undefined }, usage: usage() },
      ] }) }
      const results = options.prompt.flatMap(message => message.role === 'tool'
        ? message.content.filter(part => part.type === 'tool-result') : [])
      assert.deepEqual(results.map(result => result.toolCallId), ['call-0', 'call-1', 'call-2', 'call-3'])
      for (const index of [1, 3]) assert.ok(JSON.stringify(results[index]).includes(ONE_PIXEL_PNG.toString('base64')))
      return finalStep('已检查修改前后截图。')
    } })
    const frames: string[] = []
    const session = new AgentSession({
      model: modelEntry(model), providerConfig: { apiKey: 'test' }, sessionRecorder: journal,
      promptContext: { projectDir, osPlatform: 'win32' }, emit: () => {},
      requestApproval: async () => { throw new Error('自动档不应审批') },
      captureScreenshot: async () => {
        const content = await readFile(join(projectDir, 'view.txt'), 'utf8')
        // 跨越事件循环后仍应是同一版本，后续写入不能越过截图屏障。
        await new Promise(resolve => setTimeout(resolve, 30))
        assert.equal(await readFile(join(projectDir, 'view.txt'), 'utf8'), content)
        frames.push(content)
        return { name: 'window.png', bytes: ONE_PIXEL_PNG, description: content }
      },
    })
    session.setPermissionMode('auto')
    assert.equal(await session.handleUserMessage('在同一步依次修改和截图'), 'completed')
    assert.deepEqual(frames, ['before', 'after'])
    assert.equal(step, 2)
  })

  it('以 target 为准规范化兼容提供商补齐的无关可选字段', () => {
    const schema = createScreenshotCaptureRequestSchema(false)
    const region = { x: 100, y: 200, width: 300, height: 400 }

    assert.deepEqual(schema.parse({
      target: 'screen',
      display_id: 'primary',
      window_title: 'WhyCode',
      window_id: 'window:123:456',
      application_path: 'C:\\Applications\\Example.exe',
      region,
      detail: 'high',
    }), {
      target: 'screen',
      display_id: 'primary',
      region,
      detail: 'high',
    })
    assert.deepEqual(schema.parse({
      target: 'window',
      display_id: 'primary',
      window_title: 'WhyCode',
      region,
      detail: 'high',
    }), {
      target: 'window',
      window_title: 'WhyCode',
      detail: 'high',
    })
    assert.throws(() => schema.parse({ detail: 'high' }), /target/)
    assert.throws(() => schema.parse({ target: 'region', detail: 'high' }), /target/)
    assert.throws(() => schema.parse({ target: 'window', detail: 'high' }), /window_title/)
    assert.throws(() => schema.parse({
      target: 'screen',
      region: { x: 900, y: 0, width: 200, height: 100 },
      detail: 'high',
    }), /1000/)
  })

  it('按工具返回的窗口 ID 选择，不要求再次猜测标题', () => {
    const schema = createScreenshotCaptureRequestSchema(false)
    assert.deepEqual(schema.parse({ target: 'window', window_id: '123:456' }), {
      target: 'window', window_id: '123:456', detail: 'high',
    })
    assert.throws(() => schema.parse({ target: 'window', window_id: ' ' }), /window_title 或 window_id/)
  })

  it('冷启动只接受程序绝对路径，不能夹带命令参数', () => {
    const schema = createScreenshotCaptureRequestSchema(false)
    const request = { target: 'window', application_path: 'C:\\Apps\\Example.exe' }
    assert.equal(schema.parse(request).application_path, request.application_path)
    for (const application_path of ['Example.exe', 'C:\\Apps\\Example.exe --run', 'C:\\Apps\\Example.cmd']) {
      assert.throws(() => schema.parse({ ...request, application_path }), /application_path/)
    }
  })

  it('启动应用沿用执行权限，只读档不能借截图绕过，自动档仍无需审批', async () => {
    const tool = createCaptureScreenshotTool({ attachmentDirectory: '.', sessionId: 'permissions', capture: async () => { throw new Error('unused') } })
    const input = { target: 'window', window_title: 'Example', application_path: 'C:\\Apps\\Example.exe' }
    const context = createPermissionContext('C:\\project')
    context.mode = 'readonly'
    context.sessionAllowedTools.push(tool.name)
    assert.equal((await checkToolAuthorization(tool, input, context)).behavior, 'deny')
    context.mode = 'auto'
    assert.equal((await checkToolAuthorization(tool, input, context)).behavior, 'allow')
    context.mode = 'default'
    assert.equal((await checkToolAuthorization(tool, input, context)).behavior, 'ask')
  })

  it('受管默认工作区的视觉 Main 可截图，首次隐私审批记住后形成截图—再截图闭环', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-capture-screen-'))
    try {
      const store = new SessionStore(root)
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:vision' })
      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          call++
          const screenshotTool = (options.tools ?? []).find((tool) =>
            tool.type === 'function' && tool.name === CAPTURE_SCREENSHOT_TOOL_NAME)
          assert.ok(screenshotTool?.type === 'function')
          assert.match(screenshotTool.description ?? '', /明确需要查看单个应用时，优先用 target=window 直接查看.*window_title.*window_id/)
          assert.match(screenshotTool.description ?? '', /截完还原原有显示状态.*拒绝.*请用户手动显示/)
          assert.match(screenshotTool.description ?? '', /窗口截图失败时不要改截桌面/)
          assert.match(screenshotTool.description ?? '', /application_path/)
          assert.doesNotMatch(screenshotTool.description ?? '', /只后台启动|先截图建立基线|视觉验收/)
          assert.match(JSON.stringify(screenshotTool.inputSchema), /application_path.*只后台启动，不截图.*不带此字段再次截图/)
          assert.match(screenshotTool.description ?? '', /target=screen.*region/)
          assert.doesNotMatch(screenshotTool.description ?? '', /Main|排除 WhyCode|target=region/)
          if (call === 1) return toolStep({ target: 'screen' })
          assert.equal(JSON.stringify(options.prompt).includes(ONE_PIXEL_PNG.toString('base64')), true)
          const results = options.prompt.flatMap(message => message.role === 'tool' ? message.content : [])
          const last = results.at(-1)
          assert.ok(last?.type === 'tool-result' && last.output.type === 'content')
          assert.deepEqual(last.output.value.flatMap(item => item.type === 'text' ? [item.text] : []),
            ['已截取 screen\n图片尺寸 1×1'])
          if (call === 2) {
            return toolStep({
              target: 'screen',
              region: { x: 100, y: 200, width: 300, height: 200 },
            }, 'capture-2')
          }
          return finalStep('已用修改后的第二张截图完成视觉验证。')
        },
      })
      const events: CoreEvent[] = []
      const capturedScopes: string[] = []
      let approvals = 0
      const session = new AgentSession({
        model: modelEntry(model),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
        sessionRecorder: journal,
        captureScreenshot: async (request) => {
          capturedScopes.push(`${request.target}:${request.region ? 'region' : 'full'}`)
          return {
            name: `${request.target}.png`,
            bytes: ONE_PIXEL_PNG,
            description: `已截取 ${request.target}`,
          }
        },
        emit: (event) => events.push(event),
        requestApproval: async (request) => {
          approvals++
          assert.equal(request.toolName, CAPTURE_SCREENSHOT_TOOL_NAME)
          assert.match(request.reason, /敏感内容/)
          return { approved: true, remember: true }
        },
      })

      assert.equal(await session.handleUserMessage('先看界面，修改后再截图验证'), 'completed')
      assert.deepEqual(capturedScopes, ['screen:full', 'screen:region'])
      assert.equal(approvals, 1)
      assert.equal(events.filter((event) => event.type === 'image-viewed').length, 2)
      const reopened = await store.open(journal.sessionId)
      assert.equal(reopened.initialImageAttachments.length, 2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('全自动档直接截图，不弹隐私审批或切走目标窗口', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-capture-screen-auto-'))
    try {
      const store = new SessionStore(root)
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:vision' })
      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async () => {
          call++
          return call === 1
            ? toolStep({ target: 'screen' })
            : finalStep('已看到目标界面。')
        },
      })
      const events: CoreEvent[] = []
      let captures = 0
      const session = new AgentSession({
        model: modelEntry(model),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
        sessionRecorder: journal,
        captureScreenshot: async () => {
          captures++
          return {
            name: 'screen.png',
            bytes: ONE_PIXEL_PNG,
            description: '已截取目标界面',
          }
        },
        emit: (event) => events.push(event),
        requestApproval: async () => {
          throw new Error('全自动档不应请求首次截图审批')
        },
      })
      session.setPermissionMode('auto')

      assert.equal(await session.handleUserMessage('直接截图查看当前界面'), 'completed')
      assert.equal(captures, 1)
      assert.equal(
        events.some((event) => event.type === 'agent-status' && event.status === 'waiting-approval'),
        false,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('兼容提供商补齐截图参数时只执行一次规范化后的工具调用', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-capture-screen-normalize-'))
    try {
      const store = new SessionStore(root)
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:vision' })
      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async () => {
          call++
          return call === 1
            ? toolStep({
                target: 'screen',
                detail: 'high',
                display_id: 'primary',
                window_title: 'WhyCode',
              })
            : finalStep('已看见当前屏幕。')
        },
      })
      let captures = 0
      const session = new AgentSession({
        model: modelEntry(model),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
        sessionRecorder: journal,
        captureScreenshot: async (request) => {
          captures++
          assert.deepEqual(request, {
            target: 'screen',
            detail: 'high',
            display_id: 'primary',
          })
          return {
            name: 'screen.png',
            bytes: ONE_PIXEL_PNG,
            description: '已截取当前屏幕',
          }
        },
        emit: () => {},
        requestApproval: async () => {
          throw new Error('全自动档不应请求截图审批')
        },
      })
      session.setPermissionMode('auto')

      assert.equal(await session.handleUserMessage('看看当前屏幕'), 'completed')
      assert.equal(captures, 1)
      assert.equal(call, 2)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('OpenAI Chat 只在请求副本投影工具图片，规范历史仍绑定工具结果', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-capture-screen-chat-'))
    try {
      const journal = await new SessionStore(root).create({
        workspace: localWorkspace(null),
        modelId: 'test:chat-vision',
      })
      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          call++
          if (call === 1) return toolStep({ target: 'screen' })
          const toolIndex = options.prompt.findIndex((message) => message.role === 'tool')
          assert.ok(toolIndex >= 0)
          const toolMessage = options.prompt[toolIndex]!
          assert.equal(toolMessage.role, 'tool')
          const toolResult = toolMessage.role === 'tool'
            ? toolMessage.content.find((part) => part.type === 'tool-result')
            : undefined
          assert.equal(toolResult?.type === 'tool-result' ? toolResult.output.type : '', 'text')
          const companion = options.prompt[toolIndex + 1]
          assert.equal(companion?.role, 'user')
          assert.equal(JSON.stringify(companion).includes(ONE_PIXEL_PNG.toString('base64')), true)
          return finalStep('Chat 兼容路径已看到截图。')
        },
      })
      const session = new AgentSession({
        model: modelEntry(model, true, 'openai-chat'),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
        sessionRecorder: journal,
        captureScreenshot: async () => ({
          name: 'screen.png',
          bytes: ONE_PIXEL_PNG,
          description: '已截取屏幕',
        }),
        emit: () => {},
        requestApproval: async () => ({ approved: false }),
      })
      session.setPermissionMode('auto')

      assert.equal(await session.handleUserMessage('查看屏幕'), 'completed')
      const snapshot = session.captureMessageSnapshot()
      assert.equal(
        snapshot.some((message) =>
          message.role === 'user'
          && JSON.stringify(message).includes('whycode-attachment-ref:v1:')),
        false,
      )
      assert.match(JSON.stringify(snapshot), /whycode-attachment-ref:v1:/)
      const toolMessage = snapshot.find((message) => message.role === 'tool')
      assert.match(JSON.stringify(toolMessage), /"type":"content"/)

      assert.equal(await session.handleUserMessage('继续根据刚才的截图回答'), 'completed')
      const continued = session.captureMessageSnapshot()
      assert.equal(
        continued.some((message) =>
          message.role === 'user'
          && JSON.stringify(message).includes('whycode-attachment-ref:v1:')),
        false,
      )
      assert.match(JSON.stringify(continued), /whycode-attachment-ref:v1:/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('文字模型和讨论角色都不获得桌面截图能力', async () => {
    for (const setup of [
      { vision: false, discussion: false },
      { vision: true, discussion: true },
    ]) {
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          assert.equal(toolNames(options).includes(CAPTURE_SCREENSHOT_TOOL_NAME), false)
          return finalStep('没有截图工具。')
        },
      })
      const session = new AgentSession({
        model: modelEntry(model, setup.vision),
        providerConfig: { apiKey: 'test' },
        promptContext: {
          projectDir: process.cwd(),
          osPlatform: 'win32',
          ...(setup.discussion
            ? { discussion: { agentId: 'B' as const, scratchDir: process.cwd() } }
            : {}),
        },
        captureScreenshot: async () => {
          throw new Error('不应调用')
        },
        emit: () => {},
        requestApproval: async () => ({ approved: false }),
      })
      assert.equal(await session.handleUserMessage('截图'), 'completed')
    }
  })
})

function modelEntry(
  model: MockLanguageModelV4,
  vision = true,
  protocol: ModelEntry['protocol'] = 'openai-responses',
): ModelEntry {
  return {
    id: vision ? 'test:vision' : 'test:text',
    displayName: 'Screenshot Mock',
    provider: 'openai',
    protocol,
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput: vision,
      reasoningExposure: 'none',
      structuredOutput: 'tool-based',
      promptCaching: 'none',
      contextWindow: 100_000,
      maxOutput: 4_000,
    },
    create: () => model,
  }
}

function toolStep(input: unknown, toolCallId = 'capture-1') {
  return {
    stream: simulateReadableStream({
      chunks: [
        {
          type: 'tool-call' as const,
          toolCallId,
          toolName: CAPTURE_SCREENSHOT_TOOL_NAME,
          input: JSON.stringify(input),
        },
        {
          type: 'finish' as const,
          finishReason: { unified: 'tool-calls' as const, raw: undefined },
          usage: usage(),
        },
      ],
    }),
  }
}

function finalStep(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'text-start' as const, id: 'final' },
        { type: 'text-delta' as const, id: 'final', delta: text },
        { type: 'text-end' as const, id: 'final' },
        {
          type: 'finish' as const,
          finishReason: { unified: 'stop' as const, raw: undefined },
          usage: usage(),
        },
      ],
    }),
  }
}

function toolNames(call: MockLanguageModelV4['doStreamCalls'][number]): string[] {
  return (call.tools ?? []).flatMap((tool) => tool.type === 'function' ? [tool.name] : [])
}

function usage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 5, text: 5, reasoning: undefined },
  }
}
