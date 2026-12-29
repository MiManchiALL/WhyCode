import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { withUserTurn } from '../context/user-turn.ts'
import type { ModelEntry } from '../providers/registry.ts'
import type { PdfProcessor } from '../pdf/processor.ts'
import { withPdfAttachmentReferences } from '../pdf/messages.ts'
import { preparePdfAttachmentImport } from '../pdf/storage.ts'
import { SessionStore } from '../session/store.ts'
import { mockCompactionModel, summaryStream } from '../test-fixtures/compaction.ts'
import { READ_FILE_TOOL_NAME } from '../tools/read-file/index.ts'
import { AgentSession } from './session.ts'
import { localWorkspace } from '../workspace/types.ts'

const SMALL_JPEG = Buffer.from(
  '/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z',
  'base64',
)

describe('ReadFile PDF Agent 链路', () => {
  it('Fork 保留原 PDF 引用，删除来源后重开可读且新导入继续编号', async t => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-fork-pdf-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const processor = fakeProcessor()
    const store = new SessionStore(join(root, 'sessions'), { pdfProcessor: processor })
    const source = await store.create({ workspace: localWorkspace(null), modelId: 'test:text' })
    const path = join(root, 'original.pdf')
    await writeFile(path, '%PDF-1.4\noriginal bytes')
    const upload = (journal: typeof source) => preparePdfAttachmentImport(
      [{ kind: 'path', path }], journal.attachmentDirectory, journal.sessionId, processor, new AbortController().signal,
    )
    const transaction = await upload(source)
    await transaction.commit()
    await source.recordUserInput('保存文档', true, [], transaction.attachments)
    const input = withPdfAttachmentReferences({ role: 'user', content: '保存文档' }, transaction.attachments)
    await source.recordTurnStart('original', [withUserTurn(input, 'original', true)])
    await source.recordStep('original', [{ role: 'assistant', content: '收到。' }])
    await source.recordTurnEnd('original', 'completed')
    await source.recordViewEvents([{
      type: 'core-event', event: { type: 'work-finished', durationMs: 10, outcome: 'completed', forkTurnId: 'original' },
    }])

    const branch = await store.fork(source, 'original')
    await store.delete(source.sessionId)
    const reopened = await store.open(branch.sessionId)
    const model = new MockLanguageModelV4({ doStream: [readPdfStep('D1'), finalStep('已读。')] })
    const session = new AgentSession({
      model: modelEntry(model), providerConfig: { apiKey: 'test' }, pdfProcessor: processor,
      sessionRecorder: reopened, promptContext: { projectDir: root, osPlatform: 'win32' },
      emit: () => {}, requestApproval: async () => ({ approved: false }),
    })
    t.after(() => session.dispose())
    await reopened.recordUserInput('阅读文档', true)
    assert.equal(await session.handleUserMessage('阅读文档'), 'completed')
    assert.match(JSON.stringify(model.doStreamCalls[1]!.prompt), /第一页正文/)
    const next = await upload(reopened)
    await next.commit()
    assert.equal(next.attachments[0]?.ref, 'D2')
  })

  it('排队的 PDF 只在所属输入获得回合后才能被模型读取', async t => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-queued-pdf-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const source = join(root, 'queued-only.pdf')
    await writeFile(source, '%PDF-1.4\nqueued bytes')
    let reads = 0
    const processor = fakeProcessor(() => { reads++ })
    const journal = await new SessionStore(join(root, 'sessions')).create({
      workspace: localWorkspace(null), modelId: 'test:text',
    })
    const transaction = await preparePdfAttachmentImport([{ kind: 'path', path: source }],
      journal.attachmentDirectory, journal.sessionId, processor, new AbortController().signal)
    await transaction.commit()
    const pdf = transaction.attachments[0]!
    let step = 0
    const model: MockLanguageModelV4 = new MockLanguageModelV4({ doStream: async options => {
      const prompt = JSON.stringify(options.prompt)
      switch (++step) {
        case 1: {
          const id = crypto.randomUUID()
          await journal.recordUserInputWithId(id, '后续 PDF 问题', false, [], [], [pdf])
          session.handleUserMessage('后续 PDF 问题', false, [], id, [pdf])
          return readPdfStep(pdf.ref)
        }
        case 2:
          assert.match(prompt, /PDF 附件不存在或不属于当前会话/)
          assert.doesNotMatch(prompt, /后续 PDF 问题|queued-only\.pdf/)
          assert.equal(reads, 0)
          return finalStep('当前任务结束。')
        case 3:
          assert.match(prompt, /后续 PDF 问题/)
          assert.match(prompt, /queued-only\.pdf/)
          return readPdfStep(pdf.ref)
        default:
          assert.match(prompt, /第一页正文/)
          return finalStep('文档已读取。')
      }
    } })
    const session = new AgentSession({
      model: modelEntry(model), providerConfig: { apiKey: 'test' }, pdfProcessor: processor,
      sessionRecorder: journal, promptContext: { projectDir: root, osPlatform: 'win32' },
      emit: () => {}, requestApproval: async () => ({ approved: false }),
    })
    assert.equal(await session.handleUserMessage('当前任务'), 'completed')
    assert.equal(step, 4)
    assert.equal(reads, 1)
  })

  it('项目指令加载和更新不影响按附件 ID 读取 PDF，且 PDF 字节不进入模型上下文', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-agent-pdf-'))
    try {
      const instructions = join(root, 'AGENTS.md')
      await writeFile(instructions, '项目规则一')
      const source = join(root, 'guide.pdf')
      await writeFile(source, '%PDF-1.4\nprivate-pdf-bytes')
      const processor = fakeProcessor()
      const store = new SessionStore(join(root, 'sessions'), { pdfProcessor: processor })
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:text' })
      const transaction = await preparePdfAttachmentImport(
        [{ kind: 'path', path: source }],
        journal.attachmentDirectory,
        journal.sessionId,
        processor,
        new AbortController().signal,
      )
      await transaction.commit()
      const [attachment] = transaction.attachments
      assert.ok(attachment)
      await journal.recordUserInput('请读 PDF', true, [], transaction.attachments)

      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          call++
          assert.equal(toolNames(options).includes(READ_FILE_TOOL_NAME), true)
          const prompt = JSON.stringify(options.prompt)
          assert.ok(prompt.includes(`attachment://${attachment.ref}`))
          assert.ok(!prompt.includes(attachment.id))
          assert.doesNotMatch(prompt, /recentUserUpload|主动用 ReadFile/)
          assert.equal(prompt.includes('private-pdf-bytes'), false)
          if (call === 1) {
            assert.match(prompt, /项目规则一/)
            await writeFile(instructions, '项目规则二')
            return readPdfStep(attachment.ref)
          }
          assert.match(prompt, /项目规则二/)
          assert.match(prompt, /第一页正文/)
          return finalStep('文档已读取。')
        },
      })
      const session = new AgentSession({
        model: modelEntry(model),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: root, homeDir: join(root, 'home'), osPlatform: 'win32' },
        sessionRecorder: journal,
        pdfProcessor: processor,
        emit: () => {},
        requestApproval: async () => ({ approved: false }),
      })
      assert.equal(
        await session.handleUserMessage('请读 PDF', false, [], undefined, transaction.attachments),
        'completed',
      )
      assert.equal(call, 2)

      const reopened = await store.open(journal.sessionId)
      assert.equal(reopened.initialPdfAttachments.length, 1)
      assert.match(JSON.stringify(reopened.initialMessages), new RegExp(attachment.id))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('视觉模型在首个请求自动获得小 PDF 页面图且不混入提取正文', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-agent-inline-pdf-'))
    try {
      const source = join(root, 'paper.pdf')
      await writeFile(source, '%PDF-1.4\nprivate-inline-pdf-bytes')
      const processor = visualProcessor()
      const store = new SessionStore(join(root, 'sessions'), { pdfProcessor: processor })
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:vision' })
      const transaction = await preparePdfAttachmentImport(
        [{ kind: 'path', path: source }],
        journal.attachmentDirectory,
        journal.sessionId,
        processor,
        new AbortController().signal,
      )
      await transaction.commit()
      await journal.recordUserInput('直接阅读小 PDF', true, [], transaction.attachments)
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          const prompt = JSON.stringify(options.prompt)
          assert.doesNotMatch(prompt, /第 1 页正文|recentUserUpload|主动用 ReadFile/)
          assert.match(prompt, /第 1 份 PDF，按页排列/)
          assert.equal(prompt.includes(SMALL_JPEG.toString('base64')), true)
          assert.equal(prompt.includes('private-inline-pdf-bytes'), false)
          return finalStep('已直接阅读。')
        },
      })
      const session = new AgentSession({
        model: modelEntry(model, true),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
        sessionRecorder: journal,
        pdfProcessor: processor,
        emit: () => {},
        requestApproval: async () => ({ approved: false }),
      })
      assert.equal(
        await session.handleUserMessage('直接阅读小 PDF', false, [], undefined, transaction.attachments),
        'completed',
      )
      const reopened = await store.open(journal.sessionId)
      assert.equal(JSON.stringify(reopened.initialMessages).includes(SMALL_JPEG.toString('base64')), false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  for (const [pages, earlier] of [['1', true], ['1-2', false]] as const) {
    it(`完整压缩后引用位于${earlier ? '补充清单' : '原始尾部'}，自动展开跳过 ReadFile 已提供的第 ${pages} 页`, async t => {
      const root = await mkdtemp(join(tmpdir(), 'whycode-compact-pdf-'))
      t.after(() => rm(root, { recursive: true, force: true }))
      const source = join(root, 'paper.pdf')
      await writeFile(source, '%PDF-1.4\nsmall')
      const processor = visualProcessor()
      const store = new SessionStore(join(root, 'sessions'), { pdfProcessor: processor })
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:text' })
      const transaction = await preparePdfAttachmentImport([{ kind: 'path', path: source }],
        journal.attachmentDirectory, journal.sessionId, processor, new AbortController().signal)
      await transaction.commit()
      const attachment = transaction.attachments[0]!
      const model = mockCompactionModel({
        summarize: async () => summaryStream('<summary>历史进度</summary>'),
        doStream: [finalStep('x'.repeat(135_000)), readPdfStep(attachment.ref, [pages], 199_000), finalStep('已读完。'),
          finalStep('已重开。'), finalStep('已重新查看。')],
      })
      const create = (recorder: typeof journal) => new AgentSession({
        model: modelEntry(model, true), providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: root, osPlatform: 'win32' }, sessionRecorder: recorder,
        pdfProcessor: processor, emit: () => {}, requestApproval: async () => ({ approved: false }),
      })
      const session = create(journal)
      t.after(() => session.dispose())
      // 第二轮工具响应触发完整压缩，第一轮输入离开原始消息，第二轮原文和工具结果仍在尾部。
      const prior = '旧任务'.repeat(5000)
      const first = earlier ? [attachment] : []
      const second = earlier ? [] : [attachment]
      await journal.recordUserInput(prior, true, [], first)
      assert.equal(await session.handleUserMessage(prior, false, [], undefined, first), 'completed')
      await journal.recordUserInput('阅读小 PDF', true, [], second)
      assert.equal(await session.handleUserMessage('阅读小 PDF', false, [], undefined, second), 'completed')
      assert.equal(model.summary.doStreamCalls.length, 1)
      const reopened = await store.open(journal.sessionId)
      const resumed = create(reopened)
      t.after(() => resumed.dispose())
      await reopened.recordUserInput('继续', true)
      assert.equal(await resumed.handleUserMessage('继续'), 'completed')
      // 移除工具结果后，第四轮只展开仍在三轮窗口内的附件，不受页面图缓存影响。
      await resumed.compactNow()
      const compacted = await store.open(journal.sessionId)
      const next = create(compacted)
      t.after(() => next.dispose())
      await compacted.recordUserInput('再次查看', true)
      assert.equal(await next.handleUserMessage('再次查看'), 'completed')
      const pageCounts = model.regular.doStreamCalls.slice(2).map(({ prompt }) => {
        const inline = prompt.flatMap(message => message.role === 'user' ? message.content : [])
          .filter(part => part.type === 'file')
        const tools = prompt.flatMap(message => message.role === 'tool' ? message.content : [])
          .flatMap(part => part.type === 'tool-result' && part.output.type === 'content' ? part.output.value : [])
          .filter(part => part.type === 'file')
        const text = JSON.stringify(prompt)
        assert.match(text, /历史进度/)
        if (earlier && tools.length) assert.match(text, /历史进度.*压缩前最近 3 轮用户上传的 PDF.*paper\.pdf.*阅读小 PDF/s)
        if (tools.length === 1) assert.match(text, /第 1 份 PDF，第 2 页/)
        assert.equal(text.split('paper.pdf').length - 1, 1)
        return { inline: inline.length, tools: tools.length }
      })
      const retained = pages === '1' ? { inline: 1, tools: 1 } : { inline: 0, tools: 2 }
      assert.deepEqual(pageCounts, [retained, retained, { inline: earlier ? 0 : 2, tools: 0 }])
    })
  }

  it('同一步的两次 ReadFile 各自接收并持久化二十页内部页面图而不展示', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-agent-pdf-batch-'))
    try {
      const source = join(root, 'slides.pdf')
      await writeFile(source, '%PDF-1.4\nslides')
      const processor = visualProcessor(40)
      const store = new SessionStore(join(root, 'sessions'), { pdfProcessor: processor })
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:vision' })
      const transaction = await preparePdfAttachmentImport(
        [{ kind: 'path', path: source }],
        journal.attachmentDirectory,
        journal.sessionId,
        processor,
        new AbortController().signal,
      )
      await transaction.commit()
      const attachment = transaction.attachments[0]!
      await journal.recordUserInput('阅读全部四十页', true, [], [attachment])
      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async (options) => {
          call++
          if (call === 1) return readPdfStep(attachment.ref, ['1-20', '21-40'])
          const results = options.prompt.flatMap(message => message.role === 'tool' ? message.content : [])
          assert.equal(results.length, 2)
          for (const [index, part] of results.entries()) {
            assert.ok(part.type === 'tool-result' && part.output.type === 'content')
            const [summary, ...pages] = part.output.value
            assert.equal(summary?.type === 'text' && summary.text, index === 0
              ? '第 1–20 页，共 40 页\n[下一页 21]' : '第 21–40 页，共 40 页')
            assert.equal(pages.length, 20)
            assert.ok(pages.every(page => page.type === 'file' && page.mediaType === 'image/jpeg'))
          }
          return finalStep('四十页已读完。')
        },
      })
      const viewedCounts: number[] = []
      const session = new AgentSession({
        model: modelEntry(model, true),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
        sessionRecorder: journal,
        pdfProcessor: processor,
        emit: (event) => {
          if (event.type === 'image-viewed') viewedCounts.push(event.attachments.length)
        },
        requestApproval: async () => ({ approved: false }),
      })

      assert.equal(
        await session.handleUserMessage('阅读全部四十页', false, [], undefined, [attachment]),
        'completed',
      )
      assert.equal(call, 2)
      assert.deepEqual(viewedCounts, [])
      const reopened = await store.open(journal.sessionId)
      assert.equal(reopened.initialImageAttachments.length, 40)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('同一步重复读取时不会删除前一回合复用的 PDF 页面图', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-agent-pdf-reuse-'))
    try {
      const source = join(root, 'long.pdf')
      await writeFile(source, '%PDF-1.4\nlong-pdf')
      const processor = visualProcessor(6)
      const store = new SessionStore(join(root, 'sessions'), { pdfProcessor: processor })
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:vision' })
      const transaction = await preparePdfAttachmentImport(
        [{ kind: 'path', path: source }],
        journal.attachmentDirectory,
        journal.sessionId,
        processor,
        new AbortController().signal,
      )
      await transaction.commit()
      const attachment = transaction.attachments[0]!
      let call = 0
      const model = new MockLanguageModelV4({
        doStream: async () => {
          call++
          if (call === 1) return readPdfStep(attachment.ref, ['1-4'])
          if (call === 3) return readPdfStep(attachment.ref, ['1-4', '1-4'])
          return finalStep('已读取。')
        },
      })
      const session = new AgentSession({
        model: modelEntry(model, true),
        providerConfig: { apiKey: 'test' },
        promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
        sessionRecorder: journal,
        pdfProcessor: processor,
        emit: () => {},
        requestApproval: async () => ({ approved: false }),
      })

      await journal.recordUserInput('先读前四页', true, [], [attachment])
      assert.equal(
        await session.handleUserMessage('先读前四页', false, [], undefined, [attachment]),
        'completed',
      )
      await journal.recordUserInput('再读一次', true)
      assert.equal(await session.handleUserMessage('再读一次'), 'completed')
      assert.equal(call, 4)
      const reopened = await store.open(journal.sessionId)
      assert.equal(reopened.initialImageAttachments.length, 4)
      await Promise.all(reopened.initialImageAttachments.map((image) =>
        stat(join(journal.attachmentDirectory, image.storageName))))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('讨论回合的 ReadFile 不开放 PDF 读取', async () => {
    let call = 0
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        assert.equal(toolNames(options).includes(READ_FILE_TOOL_NAME), true)
        if (++call === 1) return readPdfStep('D1')
        assert.match(JSON.stringify(options.prompt), /未提供 PDF 读取能力|操作被拒绝/)
        return finalStep('不读取 PDF。')
      },
    })
    const session = new AgentSession({
      model: modelEntry(model),
      providerConfig: { apiKey: 'test' },
      promptContext: {
        projectDir: process.cwd(),
        osPlatform: 'win32',
        discussion: { agentId: 'B', scratchDir: process.cwd() },
      },
      pdfProcessor: fakeProcessor(),
      emit: () => {},
      requestApproval: async () => ({ approved: false }),
    })
    assert.equal(await session.handleUserMessage('讨论'), 'completed')
  })

  it('对话回滚后不因 assistant 工具参数或重启重新激活旧 PDF', async () => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-agent-pdf-rollback-'))
    try {
      const source = join(root, 'old.pdf')
      await writeFile(source, '%PDF-1.4\nrolled-back')
      let readCount = 0
      const processor = fakeProcessor(() => { readCount++ })
      const store = new SessionStore(join(root, 'sessions'), { pdfProcessor: processor })
      const journal = await store.create({ workspace: localWorkspace(null), modelId: 'test:text' })
      const transaction = await preparePdfAttachmentImport(
        [{ kind: 'path', path: source }],
        journal.attachmentDirectory,
        journal.sessionId,
        processor,
        new AbortController().signal,
      )
      await transaction.commit()
      const [attachment] = transaction.attachments
      assert.ok(attachment)
      await journal.recordUserInput('原始 PDF', true, [], [attachment])
      const originalTurnId = crypto.randomUUID()
      await journal.recordTurnStart(originalTurnId, [
        withPdfAttachmentReferences({ role: 'user', content: '原始 PDF' }, [attachment]),
      ])
      await journal.recordTurnEnd(originalTurnId, 'completed')
      await journal.recordSnapshot('rollback', [])

      const first = sessionThatProbesUnavailablePdf(journal, processor, attachment.ref)
      await journal.recordUserInput('尝试读取已回滚 PDF', true)
      assert.equal(await first.handleUserMessage('尝试读取已回滚 PDF'), 'completed')

      const reopened = await store.open(journal.sessionId)
      const second = sessionThatProbesUnavailablePdf(reopened, processor, attachment.ref)
      await reopened.recordUserInput('重启后再次尝试', true)
      assert.equal(await second.handleUserMessage('重启后再次尝试'), 'completed')
      assert.equal(readCount, 0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

function fakeProcessor(onRead?: () => void): PdfProcessor {
  return {
    async inspect(path) {
      return { pageCount: 2, byteLength: (await stat(path)).size }
    },
    async readPages(_path, options) {
      onRead?.()
      return {
        mode: 'text',
        pageCount: 2,
        pages: [{ pageNumber: options.startPage, text: '第一页正文' }],
      }
    },
  }
}

function visualProcessor(totalPages = 2): PdfProcessor {
  return {
    async inspect(path) {
      return { pageCount: totalPages, byteLength: (await stat(path)).size }
    },
    async readPages(_path, options) {
      const count = Math.min(options.pageCount, totalPages - options.startPage + 1)
      if (options.mode === 'text') {
        return {
          mode: 'text',
          pageCount: totalPages,
          pages: Array.from({ length: count }, (_, index) => ({
            pageNumber: options.startPage + index,
            text: `第 ${options.startPage + index} 页正文`,
          })),
        }
      }
      await mkdir(options.outputDirectory, { recursive: true })
      const renderedPages = []
      for (let index = 0; index < count; index++) {
        const pageNumber = options.startPage + index
        const path = join(
          options.outputDirectory,
          `page-${String(pageNumber).padStart(4, '0')}.jpg`,
        )
        await writeFile(path, SMALL_JPEG)
        renderedPages.push({ pageNumber, path, width: 1, height: 1 })
      }
      return { mode: 'visual', pageCount: totalPages, renderedPages }
    },
  }
}

function sessionThatProbesUnavailablePdf(
  journal: Awaited<ReturnType<SessionStore['open']>>,
  processor: PdfProcessor,
  attachmentId: string,
): AgentSession {
  let call = 0
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      call++
      if (call === 1) return readPdfStep(attachmentId)
      assert.match(JSON.stringify(options.prompt), /PDF 附件不存在或不属于当前会话/)
      return finalStep('旧附件不可读取。')
    },
  })
  return new AgentSession({
    model: modelEntry(model),
    providerConfig: { apiKey: 'test' },
    promptContext: { projectDir: process.cwd(), osPlatform: 'win32' },
    sessionRecorder: journal,
    pdfProcessor: processor,
    emit: () => {},
    requestApproval: async () => ({ approved: false }),
  })
}

function modelEntry(model: MockLanguageModelV4, supportsImageInput = false): ModelEntry {
  return {
    id: 'test:text',
    displayName: 'ReadFile Mock',
    provider: 'openai',
    protocol: 'openai-responses',
    capabilities: {
      supportsNativeTools: true,
      supportsImageInput,
      reasoningExposure: 'none',
      structuredOutput: 'tool-based',
      promptCaching: 'none',
      // 四十张页面图估算约 12 万 token，窗口需容纳整批结果，避免中途触发自动压缩。
      contextWindow: 200_000,
      maxOutput: 4_000,
    },
    create: () => model,
  }
}

function readPdfStep(attachmentId: string, ranges = ['1'], inputTokens = 10) {
  return {
    stream: simulateReadableStream({
      chunks: [
        ...ranges.map(pages => ({
          type: 'tool-call' as const,
          toolCallId: crypto.randomUUID(),
          toolName: READ_FILE_TOOL_NAME,
          input: JSON.stringify({ path: `attachment://${attachmentId}`, pages }),
        })),
        {
          type: 'finish' as const,
          finishReason: { unified: 'tool-calls' as const, raw: undefined },
          usage: usage(inputTokens),
        },
      ],
    }),
  }
}

function finalStep(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: 'text-start' as const, id: 'text-1' },
        { type: 'text-delta' as const, id: 'text-1', delta: text },
        { type: 'text-end' as const, id: 'text-1' },
        {
          type: 'finish' as const,
          finishReason: { unified: 'stop' as const, raw: undefined },
          usage: usage(),
        },
      ],
    }),
  }
}

function usage(inputTokens = 10) {
  return {
    inputTokens: { total: inputTokens, noCache: inputTokens, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  }
}

function toolNames(options: { tools?: Array<{ name: string }> }): string[] {
  return options.tools?.map((tool) => tool.name) ?? []
}
