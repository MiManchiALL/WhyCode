import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import type { ModelMessage } from 'ai'
import { carryRecentPdfTurns, recentUserPdfIds, withUserTurn } from '../context/user-turn.ts'
import { createCompactApplicationContextMessage, createCompactSummaryMessage } from '../prompts/compact.ts'
import { compactPdfAttachmentContext, withPdfAttachmentReferences } from './messages.ts'
import { inlineSmallPdfMessages } from './inline-messages.ts'
import type { PdfProcessor } from './processor.ts'
import type { PdfAttachment } from './types.ts'

const SESSION_ID = '11111111-1111-4111-8111-111111111111'
const SMALL_JPEG = Buffer.from(
  '/9j/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAEAAQDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAAP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AL+AD//Z',
  'base64',
)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('小 PDF 请求期页面图展开', () => {
  it('在上传消息中只附加页面图，持久消息不含 Base64，并复用校验缓存', async () => {
    const root = await tempRoot()
    const attachment = pdfAttachment('22222222-2222-4222-8222-222222222222', 'paper.pdf', 2)
    await writeFile(join(root, attachment.storageName), '%PDF-test')
    let reads = 0
    const processor = renderingProcessor(() => { reads++ })
    const original = [upload('A', '请阅读论文', [attachment])]

    const first = await inlineSmallPdfMessages(
      original, [attachment], root, processor, new AbortController().signal,
    )
    const second = await inlineSmallPdfMessages(
      original, [attachment], root, processor, new AbortController().signal,
    )

    assert.equal(reads, 1)
    assert.equal(imageParts(first).length, 2)
    assert.equal(imageParts(second).length, 2)
    const message = first[0]!
    assert.ok(message.role === 'user' && Array.isArray(message.content))
    assert.deepEqual(message.content.map(part => part.type), ['text', 'text', 'file', 'file'])
    assert.deepEqual(message.content[1], { type: 'text', text: '[第 1 份 PDF，按页排列]' })
    assert.equal(JSON.stringify(original).includes(SMALL_JPEG.toString('base64')), false)
  })

  it('页数预算优先给最近上传的小 PDF，前移插话的引用不改变优先级', async () => {
    const root = await tempRoot()
    const older = pdfAttachment('22222222-2222-4222-8222-222222222222', 'older.pdf', 6)
    const newer = pdfAttachment('33333333-3333-4333-8333-333333333333', 'newer.pdf', 6)
    await Promise.all([
      writeFile(join(root, older.storageName), '%PDF-old'),
      writeFile(join(root, newer.storageName), '%PDF-new'),
    ])
    let reads = 0
    const messages: ModelMessage[] = [
      upload('A', '旧文档', [older]),
      { role: 'assistant', content: '收到' },
      upload('B', '新文档', [newer]),
    ]
    const result = await inlineSmallPdfMessages(
      messages,
      [older, newer],
      root,
      renderingProcessor(() => { reads++ }),
      new AbortController().signal,
    )
    assert.equal(reads, 1)
    assert.equal(imageParts(result).length, 6)
    assert.equal(typeof result[0]?.content, 'string')
    assert.match(JSON.stringify(result[2]), /newer\.pdf.*第 1 份 PDF/s)
    const original = [messages[0]!, upload('A', '插话', [newer], false)]
    const references = createCompactApplicationContextMessage(compactPdfAttachmentContext([newer])!)
    const projected = await inlineSmallPdfMessages(
      [references, messages[0]!], [older, newer], root, renderingProcessor(() => { reads++ }),
      new AbortController().signal, recentUserPdfIds(original),
    )
    assert.equal(imageParts(projected).length, 6)
    assert.equal(typeof projected[1]?.content, 'string')
    assert.match(JSON.stringify(projected[0]), /newer\.pdf.*第 1 份 PDF/s)
  })

  it('同一消息的多份 PDF 保持用户附件顺序', async () => {
    const root = await tempRoot()
    const first = pdfAttachment('66666666-6666-4666-8666-666666666666', 'report.pdf', 1)
    const second = pdfAttachment('77777777-7777-4777-8777-777777777777', 'report.pdf', 1)
    await Promise.all([
      writeFile(join(root, first.storageName), '%PDF-first'),
      writeFile(join(root, second.storageName), '%PDF-second'),
    ])
    const messages = [upload('A', '按顺序阅读', [first, second])]
    const result = await inlineSmallPdfMessages(
      messages,
      [first, second],
      root,
      renderingProcessor(() => {}),
      new AbortController().signal,
    )
    const message = result[0]!
    assert.ok(message.role === 'user' && Array.isArray(message.content))
    assert.deepEqual(message.content.slice(1).map(part => part.type === 'text' ? part.text
      : part.type === 'file' ? part.filename?.split('.')[0] : part.type), [
      '[第 1 份 PDF，按页排列]', first.id, '[第 2 份 PDF，按页排列]', second.id,
    ])
  })

  it('排队附件晚于插话送达时，压缩清单中的页图按引用编号排列', async () => {
    const directory = await tempRoot()
    const queued = pdfAttachment(crypto.randomUUID(), 'queued.pdf', 2)
    const steering = pdfAttachment(crypto.randomUUID(), 'steering.pdf', 1)
    const attachments = [queued, steering]
    for (const pdf of attachments) await writeFile(join(directory, pdf.storageName), '%PDF-test')
    const history = [upload('A', '开始', []), upload('A', '插话', [steering], false), upload('B', '排队', [queued])]
    const recent = recentUserPdfIds(history)
    const references = createCompactApplicationContextMessage(compactPdfAttachmentContext(attachments, recent)!)
    const output = await inlineSmallPdfMessages([references], attachments, directory,
      renderingProcessor(() => {}), new AbortController().signal, recent)
    assert.match(JSON.stringify(output), /queued\.pdf.*steering\.pdf.*第 1 份 PDF.*第 2 份 PDF/)
    assert.deepEqual(imageParts(output).map(part => part.type === 'file' && part.filename?.split('.')[0]),
      [queued.id, queued.id, steering.id])
  })

  it('多份小 PDF 共享总字节预算，较新文件优先，超限引用仍能显式读取', async () => {
    const directory = await tempRoot()
    const older = pdfAttachment('66666666-6666-4666-8666-666666666666', 'older.pdf', 1)
    const newer = pdfAttachment('77777777-7777-4777-8777-777777777777', 'newer.pdf', 1)
    for (const attachment of [older, newer]) await writeFile(join(directory, attachment.storageName), '%PDF-test')
    const comment = Buffer.alloc(60_004)
    comment.writeUInt16BE(0xfffe, 0)
    comment.writeUInt16BE(60_002, 2)
    const jpeg = Buffer.concat([SMALL_JPEG.subarray(0, 2), ...Array.from({ length: 150 }, () => comment), SMALL_JPEG.subarray(2)])
    const messages = [upload('A', '两份资料', [older, newer])]
    const output = await inlineSmallPdfMessages(messages, [older, newer], directory,
      renderingProcessor(() => {}, jpeg), new AbortController().signal)
    const images = imageParts(output)
    assert.equal(images.length, 1)
    assert.ok(images[0]?.type === 'file' && images[0].filename?.startsWith(newer.id))
    const text = output.flatMap(message => typeof message.content === 'string' ? [message.content]
      : message.content.flatMap(part => part.type === 'text' ? [part.text] : [])).join('\n')
    assert.match(text, /第 1 份 PDF 未展开，请用 ReadFile.*\n\[第 2 份 PDF，按页排列\]/)
    assert.ok(text.includes(`attachment://${older.id}`))
  })

  it('大 PDF 只保留稳定引用，等待模型按页调用 ReadFile', async () => {
    const root = await tempRoot()
    const attachment = pdfAttachment('44444444-4444-4444-8444-444444444444', 'large.pdf', 11)
    const messages = [upload('A', '阅读大文档', [attachment])]
    const result = await inlineSmallPdfMessages(
      messages,
      [attachment],
      root,
      renderingProcessor(() => assert.fail('大 PDF 不应自动渲染')),
      new AbortController().signal,
    )
    assert.deepEqual(result, messages)
  })

  it('远程 PDF 即使页数较少也统一等待 ReadFile', async () => {
    const root = await tempRoot()
    const attachment: PdfAttachment = {
      ...pdfAttachment('88888888-8888-4888-8888-888888888888', 'remote.pdf', 2),
      origin: 'web',
    }
    const messages = [upload('A', '远程 PDF 已下载', [attachment])]

    const result = await inlineSmallPdfMessages(
      messages,
      [attachment],
      root,
      renderingProcessor(() => assert.fail('远程 PDF 不应自动展开')),
      new AbortController().signal,
    )

    assert.deepEqual(result, messages)
  })

  it('页面图缓存不保存宿主提取正文', async () => {
    const root = await tempRoot()
    const attachment = pdfAttachment('55555555-5555-4555-8555-555555555555', 'dense.pdf', 1)
    await writeFile(join(root, attachment.storageName), '%PDF-dense')
    const messages = [upload('A', '阅读密集文档', [attachment])]
    const result = await inlineSmallPdfMessages(
      messages,
      [attachment],
      root,
      renderingProcessor(() => {}),
      new AbortController().signal,
    )
    assert.equal(imageParts(result).length, 1)
    const manifest = await readFile(join(root, `${attachment.id}.pdf-inline.json`), 'utf-8')
    assert.match(manifest, /"version":3/)
    assert.doesNotMatch(manifest, /"text"|textClipped/)
  })

  it('只展开最近三次正式 turn 的上传；插话、压缩与恢复不刷新窗口', async () => {
    const directory = await tempRoot()
    const older = pdfAttachment('22222222-2222-4222-8222-222222222222', 'early.pdf', 1)
    const newer = pdfAttachment('33333333-3333-4333-8333-333333333333', 'recent.pdf', 1)
    const steering = pdfAttachment('44444444-4444-4444-8444-444444444444', 'steering.pdf', 1)
    for (const attachment of [older, newer, steering]) await writeFile(join(directory, attachment.storageName), '%PDF-test')
    const history = [upload('A', '早期', [older]), upload('B', '稍后', [newer]), upload('C', '任务 C', []),
      upload('D', '任务 D', []), upload('D', '补充资料', [steering], false)]
    const summary = carryRecentPdfTurns(createCompactSummaryMessage({ historySummary: '历史', turnPrefixSummary: null, turnId: null }), history)
    const references = createCompactApplicationContextMessage(
      compactPdfAttachmentContext([older, newer, steering], recentUserPdfIds(history))!,
    )
    const restored: ModelMessage[] = JSON.parse(JSON.stringify([summary, references, history[3]!]))
    assert.deepEqual(recentUserPdfIds(restored), new Set([newer.id, steering.id]))
    const result = await inlineSmallPdfMessages(restored, [older, newer, steering], directory,
      renderingProcessor(() => {}), new AbortController().signal)
    assert.equal(imageParts(result).length, 2)
    assert.match(JSON.stringify(result), /recent\.pdf.*steering\.pdf.*early\.pdf.*第 1 份 PDF.*第 2 份 PDF/s)
    assert.ok(imageParts(result).every(page => page.type === 'file' && !page.filename?.startsWith(older.id)))
    const twice = [carryRecentPdfTurns(createCompactSummaryMessage({ historySummary: '再次压缩', turnPrefixSummary: null, turnId: null }), restored), references]
    assert.deepEqual(recentUserPdfIds(twice), new Set([newer.id, steering.id]))
    twice.push(upload('E', '新任务 E', []))
    assert.deepEqual(recentUserPdfIds(twice), new Set([steering.id]))
    twice.push(upload('F', '新任务 F', []), upload('G', '新任务 G', []))
    const aged = await inlineSmallPdfMessages(twice, [older, newer, steering], directory,
      renderingProcessor(() => assert.fail('旧 PDF 不应因重注入而再次展开')), new AbortController().signal)
    assert.equal(imageParts(aged).length, 0)
  })
})

function upload(id: string, text: string, pdfs: PdfAttachment[], startsTurn = true): ModelMessage {
  return withUserTurn({ role: 'user', content: withPdfAttachmentReferences(text, pdfs) }, id, startsTurn, pdfs.map(pdf => pdf.id))
}

function renderingProcessor(onRead: () => void, jpeg = SMALL_JPEG): PdfProcessor {
  return {
    async inspect() {
      return { pageCount: 1, byteLength: 1 }
    },
    async readPages(_path, options) {
      onRead()
      assert.equal(options.mode, 'visual')
      await mkdir(options.outputDirectory, { recursive: true })
      const renderedPages = []
      for (let page = 1; page <= options.pageCount; page++) {
        const path = join(options.outputDirectory, `page-${String(page).padStart(4, '0')}.jpg`)
        await writeFile(path, jpeg)
        renderedPages.push({ pageNumber: page, path, width: 1, height: 1 })
      }
      return { mode: 'visual', pageCount: options.pageCount, renderedPages }
    },
  }
}

function pdfAttachment(id: string, name: string, pageCount: number): PdfAttachment {
  return {
    id,
    sessionId: SESSION_ID,
    name,
    storageName: `${id}.pdf`,
    mediaType: 'application/pdf',
    sha256: id.replaceAll('-', '').repeat(2).slice(0, 64),
    byteLength: 123,
    pageCount,
  }
}

function imageParts(messages: readonly ModelMessage[]) {
  return messages.flatMap((message) =>
    message.role === 'user' && typeof message.content !== 'string'
      ? message.content.filter((part) => part.type === 'file' && part.mediaType === 'image/jpeg')
      : [])
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'whycode-inline-pdf-'))
  roots.push(root)
  return root
}
