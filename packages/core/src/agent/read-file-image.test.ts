import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import sharp from 'sharp'
import type { CoreEvent } from '../events.ts'
import type { ModelEntry } from '../providers/registry.ts'
import { SessionStore } from '../session/store.ts'
import { localWorkspace } from '../workspace/types.ts'
import { createReadFileTool, READ_FILE_TOOL_NAME } from '../tools/read-file/index.ts'
import { AgentSession } from './session.ts'

const ONE_PIXEL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
)

describe('ReadFile 图片 Agent 链路', () => {
  it('EXIF 转正和缩放后的坐标可换算回转正后的原图', async () => {
    await withTempDirectory(async (directory) => {
      const tool = createReadFileTool({ image: {
        attachmentDirectory: join(directory, 'attachments'), sessionId: '11111111-1111-4111-8111-111111111111',
      } })
      const ctx = { projectDir: directory, additionalDirs: [], abortSignal: new AbortController().signal }
      for (const [width, expected] of [
        [128, '转正后的原图尺寸 64×128'],
        [4096, '转正后的原图 64×4096，显示为 32×2048。坐标乘 2 可换算为转正后的原图坐标。'],
      ] as const) {
        await sharp({ create: { width, height: 64, channels: 3, background: 'white' } })
          .jpeg().withMetadata({ orientation: 6 }).toFile(join(directory, 'rotated.jpg'))
        const result = await tool.execute({ path: 'rotated.jpg' }, ctx)
        assert.equal(result.data, expected)
        assert.equal(result.attachments?.length, 1)
      }
    })
  })

  it('统一 schema 不暴露 detail 或 region', () => {
    const tool = createReadFileTool({ image: {
      attachmentDirectory: process.cwd(), sessionId: '11111111-1111-4111-8111-111111111111',
    } })
    assert.equal(tool.inputSchema.safeParse({ path: 'screen.png' }).success, true)
    assert.equal(tool.inputSchema.safeParse({ path: 'screen.png', detail: 'original' }).success, false)
    assert.equal(tool.inputSchema.safeParse({ path: 'screen.png', region: { x: 0, y: 0, width: 1, height: 1 } }).success, false)
  })

  it('视觉内容以稳定引用跨重启和模型切换恢复', async () => {
    await withTempDirectory(async (directory) => {
      const projectDir = join(directory, 'project')
      const sessionRoot = join(directory, 'sessions')
      await writeFile(await ensureProjectImage(projectDir), ONE_PIXEL_PNG)
      const store = new SessionStore(sessionRoot)
      const journal = await store.create({
        workspace: localWorkspace(projectDir),
        modelId: 'test:vision',
      })

      let call = 0
      const visualModel = new MockLanguageModelV4({
        doStream: async (options) => {
          call++
          assert.equal(toolNames(options).includes(READ_FILE_TOOL_NAME), true)
          if (call === 1) return viewImageStep('screen.png')
          assert.equal(JSON.stringify(options.prompt).includes(ONE_PIXEL_PNG.toString('base64')), true)
          const toolMessage = options.prompt.find((message) => message.role === 'tool')
          assert.equal(toolMessage?.role, 'tool')
          const result = toolMessage?.role === 'tool'
            ? toolMessage.content.find((part) => part.type === 'tool-result')
            : undefined
          assert.equal(result?.type === 'tool-result' ? result.output.type : '', 'content')
          if (result?.type === 'tool-result' && result.output.type === 'content') {
            const texts = result.output.value.flatMap(part => part.type === 'text' ? [part.text] : [])
            assert.deepEqual(texts, ['图片尺寸 1×1'])
          }
          assert.equal(
            options.prompt.some((message) =>
              message.role === 'user'
              && JSON.stringify(message).includes(ONE_PIXEL_PNG.toString('base64'))),
            false,
          )
          return finalStep('图片已读取。')
        },
      })
      const events: CoreEvent[] = []
      const session = createSession(
        visualModel,
        journal,
        projectDir,
        true,
        (event) => events.push(event),
      )
      assert.equal(await session.handleUserMessage('请查看项目截图'), 'completed')
      const viewed = events.filter((event) => event.type === 'image-viewed')
      assert.equal(viewed.length, 1)
      assert.equal(viewed[0]?.type === 'image-viewed' ? viewed[0].attachments[0]?.name : '', 'screen.png')

      const transcript = await readFile(
        join(sessionRoot, journal.sessionId, 'transcript.jsonl'),
        'utf8',
      )
      assert.match(transcript, /whycode-attachment-ref:v1:/)
      assert.equal(transcript.includes(ONE_PIXEL_PNG.toString('base64')), false)

      const reopened = await store.open(journal.sessionId)
      assert.equal(reopened.initialImageAttachments.length, 1)
      assert.match(JSON.stringify(reopened.initialMessages), /whycode-attachment-ref:v1:/)

      const resumedVisualModel = new MockLanguageModelV4({
        doStream: async (options) => {
          assert.equal(toolNames(options).includes(READ_FILE_TOOL_NAME), true)
          assert.equal(JSON.stringify(options.prompt).includes(ONE_PIXEL_PNG.toString('base64')), true)
          return finalStep('恢复后仍可见。')
        },
      })
      assert.equal(
        await createSession(resumedVisualModel, reopened, projectDir, true)
          .handleUserMessage('还能看到刚才的图片吗？'),
        'completed',
      )

      const reopenedAgain = await store.open(journal.sessionId)
      const textModel = new MockLanguageModelV4({
        doStream: async (options) => {
          const serialized = JSON.stringify(options.prompt)
          assert.equal(toolNames(options).includes(READ_FILE_TOOL_NAME), true)
          assert.equal(serialized.includes(ONE_PIXEL_PNG.toString('base64')), false)
          assert.equal(serialized.includes(reopenedAgain.initialImageAttachments[0]!.id), false)
          assert.match(serialized, /当前模型不支持识图/)
          return finalStep('当前模型看不到图片。')
        },
      })
      assert.equal(
        await createSession(textModel, reopenedAgain, projectDir, false)
          .handleUserMessage('用文字模型继续'),
        'completed',
      )

      const afterTextTurn = await store.open(journal.sessionId)
      const visualAgain = new MockLanguageModelV4({
        doStream: async (options) => {
          assert.equal(JSON.stringify(options.prompt).includes(ONE_PIXEL_PNG.toString('base64')), true)
          return finalStep('切回视觉模型后仍可见。')
        },
      })
      assert.equal(
        await createSession(visualAgain, afterTextTurn, projectDir, true)
          .handleUserMessage('切回视觉模型继续看图'),
        'completed',
      )
    })
  })

  it('同一步接收十张图片，超限错误反馈模型且下一步可继续读取', async () => {
    await withTempDirectory(async (directory) => {
      const projectDir = join(directory, 'project')
      await mkdir(projectDir)
      const paths = Array.from({ length: 11 }, (_, index) => `page-${index + 1}.png`)
      await Promise.all(paths.map(path => writeFile(join(projectDir, path), ONE_PIXEL_PNG)))
      const store = new SessionStore(join(directory, 'sessions'))
      const journal = await store.create({ workspace: localWorkspace(projectDir), modelId: 'test:vision' })
      const events: CoreEvent[] = []
      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async options => {
          call++
          if (call === 1) return viewImageStep(paths)
          const results = options.prompt.flatMap(message => message.role === 'tool' ? message.content : [])
          assert.equal(results.filter(result => result.type === 'tool-result' && result.output.type === 'content').length, call === 2 ? 10 : 11)
          const failures = events.filter(event => event.type === 'tool-end' && event.isError)
          assert.equal(failures.length, 1)
          assert.match(JSON.stringify(options.prompt), /单个模型步骤最多查看 10 张普通图片/)
          if (call === 2) {
            assert.equal((await readdir(journal.attachmentDirectory)).filter(name => name.endsWith('.png')).length, 10)
            const failure = failures[0]!
            assert.ok(failure.type === 'tool-end')
            const start = events.find(event => event.type === 'tool-start' && event.toolUseId === failure.toolUseId)
            assert.ok(start?.type === 'tool-start')
            return viewImageStep((start.input as { path: string }).path, 'retry')
          }
          return finalStep('十一页已分批查看。')
        },
      })
      assert.equal(await createSession(model, journal, projectDir, true, event => events.push(event))
        .handleUserMessage('查看十一页'), 'completed')
      assert.equal(call, 3)
      assert.equal(events.filter(event => event.type === 'image-viewed').length, 11)
      const reopened = await store.open(journal.sessionId)
      assert.equal(reopened.initialImageAttachments.length, 11)
      assert.equal((await readdir(journal.attachmentDirectory)).filter(name => name.endsWith('.png')).length, 11)
      assert.equal(JSON.stringify(reopened.initialMessages).includes(ONE_PIXEL_PNG.toString('base64')), false)
    })
  })

  it('工具完成后停止仍保留已提交图片与模型结果', async () => {
    await withTempDirectory(async (directory) => {
      const projectDir = join(directory, 'project')
      const sessionRoot = join(directory, 'sessions')
      await writeFile(await ensureProjectImage(projectDir), ONE_PIXEL_PNG)
      const store = new SessionStore(sessionRoot)
      const journal = await store.create({
        workspace: localWorkspace(projectDir),
        modelId: 'test:vision',
      })
      const model = new MockLanguageModelV4({ doStream: [viewImageStep('screen.png')] })
      let session!: AgentSession
      session = new AgentSession({
        model: modelEntry(model, true),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir, osPlatform: 'win32' },
        sessionRecorder: journal,
        emit: (event) => {
          if (event.type === 'tool-end') session.abort()
        },
        requestApproval: async () => ({ approved: false }),
      })

      assert.equal(await session.handleUserMessage('查看后立即停止'), 'aborted')
      assert.ok((await readdir(journal.attachmentDirectory)).filter(name => name.endsWith('.png')).length > 0)
      const reopened = await store.open(journal.sessionId)
      assert.equal(reopened.initialImageAttachments.length, 1)
      assert.match(
        await readFile(join(sessionRoot, journal.sessionId, 'transcript.jsonl'), 'utf8'),
        /whycode-attachment-ref:v1:/,
      )
    })
  })

  it('侧对话不因工具合并绕过媒体读取边界或留下未登记附件', async () => {
    await withTempDirectory(async (directory) => {
      const projectDir = join(directory, 'project')
      await writeFile(await ensureProjectImage(projectDir), ONE_PIXEL_PNG)
      const store = new SessionStore(join(directory, 'sessions'))
      const journal = await store.create({ workspace: localWorkspace(projectDir), modelId: 'test:vision' })
      let call = 0
      let mainTools: unknown
      const model = new MockLanguageModelV4({
        doStream: async options => {
          if (++call === 1) {
            mainTools = options.tools
            return finalStep('主对话完成。')
          }
          assert.deepEqual(options.tools, mainTools)
          if (call === 2) return viewImageStep('screen.png')
          assert.match(JSON.stringify(options.prompt), /只支持读取文本文件/)
          return finalStep('此处使用已有图片。')
        },
      })
      const session = createSession(model, journal, projectDir, true)
      assert.equal(await session.handleUserMessage('主问题'), 'completed')
      assert.equal(await session.handleBtwMessage({
        inputId: crypto.randomUUID(), conversationId: crypto.randomUUID(), turnIndex: 1,
        mode: 'btw', text: '读取图片', attachments: [], history: [],
      }, { emit: () => {}, onSettled: async () => {} }), 'completed')
      assert.deepEqual(await readdir(journal.attachmentDirectory).catch(() => []), [])
    })
  })

  it('讨论 Agent 与协议回合的 ReadFile 不开放图片读取', async () => {
    await withTempDirectory(async (directory) => {
      const projectDir = join(directory, 'project')
      const scratchDir = join(directory, 'scratch')
      const store = new SessionStore(join(directory, 'sessions'))
      await mkdir(projectDir, { recursive: true })

      const discussionJournal = await store.create({
        workspace: localWorkspace(projectDir),
        modelId: 'test:vision',
      })
      const discussionModel = modelWithoutReadFile()
      const discussion = new AgentSession({
        model: modelEntry(discussionModel, true),
        providerConfig: { apiKey: 'test' },
        promptContext: {
          projectDir,
          osPlatform: 'win32',
          discussion: { agentId: 'B', scratchDir },
        },
        sessionRecorder: discussionJournal,
        emit: () => {},
        requestApproval: async () => ({ approved: false }),
      })
      assert.equal(await discussion.handleUserMessage('讨论图片'), 'completed')

      const protocolJournal = await store.create({
        workspace: localWorkspace(projectDir),
        modelId: 'test:vision',
      })
      const protocolModel = modelWithoutReadFile()
      const protocol = createSession(protocolModel, protocolJournal, projectDir, true)
      protocol.setProtocolRound(true)
      assert.equal(await protocol.handleUserMessage('协议回合'), 'completed')
    })
  })
})

function createSession(
  model: MockLanguageModelV4,
  recorder: Awaited<ReturnType<SessionStore['create']>>,
  projectDir: string,
  supportsImageInput: boolean,
  emit: (event: CoreEvent) => void = () => {},
): AgentSession {
  return new AgentSession({
    model: modelEntry(model, supportsImageInput),
    providerConfig: { apiKey: 'test' },
    promptContext: { projectDir, osPlatform: 'win32' },
    sessionRecorder: recorder,
    emit,
    requestApproval: async () => ({ approved: false }),
  })
}

function modelEntry(model: MockLanguageModelV4, supportsImageInput: boolean): ModelEntry {
  return {
    id: supportsImageInput ? 'test:vision' : 'test:text',
    displayName: 'ReadFile Mock',
    provider: 'openai',
    protocol: 'openai-responses',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput,
      reasoningExposure: 'none',
      structuredOutput: 'tool-based',
      promptCaching: 'none',
      contextWindow: 100_000,
      maxOutput: 4_000,
    },
    create: () => model,
  }
}

function viewImageStep(paths: string | readonly string[], prefix = 'view-image') {
  return {
    stream: simulateReadableStream({
      chunks: [
        ...(typeof paths === 'string' ? [paths] : paths).map((path, index) => ({
          type: 'tool-call' as const,
          toolCallId: `${prefix}-${index + 1}`,
          toolName: READ_FILE_TOOL_NAME,
          input: JSON.stringify({ path }),
        })),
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

function modelWithoutReadFile(): MockLanguageModelV4 {
  let call = 0
  return new MockLanguageModelV4({
    doStream: async (options) => {
      if (++call === 1) return viewImageStep('screen.png')
      assert.match(JSON.stringify(options.prompt), /不支持读取图片|操作被拒绝/)
      return finalStep('当前角色不提供图片读取。')
    },
  })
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

async function ensureProjectImage(projectDir: string): Promise<string> {
  await mkdir(projectDir, { recursive: true })
  return join(projectDir, 'screen.png')
}

async function withTempDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'whycode-view-image-'))
  try {
    await run(directory)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}
