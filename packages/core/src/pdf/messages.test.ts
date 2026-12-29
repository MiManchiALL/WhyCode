import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { ModelMessage } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { compactMessages } from '../context/compact.ts'
import { latestUserTurnIndex, recentUserPdfIds, withUserTurn, withoutConversationMetadata } from '../context/user-turn.ts'
import { COMPACT_CONTINUATION_PREFIX, parseCompactSummaryMessage } from '../prompts/compact.ts'
import { summaryStream } from '../test-fixtures/compaction.ts'
import { compactPdfAttachmentContext, projectCompactPdfReferences, referencedPdfAttachmentIds, withPdfAttachmentReferences } from './messages.ts'
import type { PdfAttachment } from './types.ts'

const ATTACHMENT: PdfAttachment = {
  id: '11111111-1111-4111-8111-111111111111',
  sessionId: '22222222-2222-4222-8222-222222222222',
  name: '包含 </whycode-pdf-attachments> 字样.pdf',
  ref: 'D1',
  storageName: '11111111-1111-4111-8111-111111111111.pdf',
  mediaType: 'application/pdf',
  sha256: 'a'.repeat(64),
  byteLength: 1_024,
  pageCount: 3,
}

describe('PDF 模型引用', () => {
  it('只在 H 后合并已移出历史与本轮的引用，U 和尾部中的附件保留原位，回滚切掉本轮补充', async () => {
    const history = pdf('历史.pdf')
    const latest = pdf('原文.pdf')
    const prefix = pdf('插话.pdf')
    const tail = pdf('近期.pdf')
    const attachments = [history, latest, prefix, tail]
    const source = [upload('A', history), upload('B', latest), upload('B', prefix, false),
      longStep, upload('B', tail, false), { role: 'assistant' as const, content: '近期回复' }]
    const output = await compact(source, attachments)
    const projected = project(output, attachments)
    assert.deepEqual(projected.map(visibleRefs), [
      [], [history.ref, prefix.ref], [latest.ref], [], [], [tail.ref], [], [],
    ])
    assert.equal(parseCompactSummaryMessage(projected[0]!)?.historySummary, '摘要正文')
    assert.match(String(projected[1]!.content), /历史\.pdf.*插话\.pdf/s)
    assert.equal(parseCompactSummaryMessage(projected[3]!)?.turnPrefixSummary, '摘要正文')
    assert.equal(projected[4]!.content, longStep.content)
    assert.match(String(projected.at(-1)!.content), /当前计划/)
    const before = output.slice(0, latestUserTurnIndex(output))
    assert.deepEqual(referencedPdfAttachmentIds(before), new Set([history.id]))
    assert.deepEqual(project(before, attachments).flatMap(visibleRefs), [history.ref])
    assert.deepEqual(recentUserPdfIds(before), new Set([history.id]))
    assert.deepEqual(recentUserPdfIds(output), new Set(attachments.map(attachment => attachment.id)))
    const twice = await compact([...output, longStep], attachments)
    const next = JSON.stringify(project(twice, attachments))
    for (const attachment of attachments) {
      assert.equal(next.split(`attachment://${attachment.ref}`).length - 1, 1)
      assert.ok(!next.includes(attachment.id))
    }
    assert.equal(next.split('主动用 ReadFile').length - 1, 1)
    assert.deepEqual(referencedPdfAttachmentIds(twice.slice(0, latestUserTurnIndex(twice))), new Set([history.id]))
  })

  it('只有 P 时把补充引用放到 U 前面，手动压缩后引用跟随 H', async () => {
    const pdfA = pdf('A.pdf')
    const pdfB = pdf('B.pdf')
    const attachments = [pdfA, pdfB]
    const messages = [upload('A', pdfA), upload('A', pdfB, false), longStep]
    const automatic = await compact(messages, attachments)
    assert.equal(latestUserTurnIndex(automatic), 0)
    const projected = project(automatic, attachments)
    assert.deepEqual(projected.map(visibleRefs), [
      [pdfB.ref], [pdfA.ref], [], [], [],
    ])
    const manual = await compact(automatic, attachments, 'manual')
    const after = project(manual, attachments)
    assert.deepEqual(after.map(visibleRefs), [[], [pdfA.ref, pdfB.ref], []])
    assert.equal(parseCompactSummaryMessage(after[0]!)?.historySummary, '摘要正文')
    assert.match(String(after.at(-1)!.content), /当前计划/)
  })

  it('最新上传尚未消费时，计划置于输入前，回滚前缀不包含最新附件', async () => {
    const old = pdf('以前.pdf')
    const current = pdf('当前.pdf')
    const attachments = [old, current]
    const output = await compact([upload('A', old), longStep, upload('B', current)], attachments)
    const projected = project(output, attachments)
    assert.deepEqual(projected.map(visibleRefs), [
      [], [old.ref], [], [], [current.ref],
    ])
    assert.match(String(projected.at(-2)!.content), /当前计划/)
    assert.deepEqual(referencedPdfAttachmentIds(output.slice(0, latestUserTurnIndex(output))), new Set([old.id]))
  })

  it('压缩时只提示一次按页读取，区分近期上传、旧附件和网页来源并保留可恢复的引用', () => {
    const old = { ...ATTACHMENT, name: 'old.pdf' }
    const recent = { ...pdf('recent.pdf'), pageCount: 200 }
    const web = { ...pdf('web.pdf'), origin: 'web' as const }
    const context = compactPdfAttachmentContext([old, recent, web], new Set([recent.id]))!
    const text = String(context.content)
    assert.equal(text.match(/主动用 ReadFile 按页读取/g)?.length, 1)
    assert.match(text, /压缩前最近 3 轮用户上传的 PDF.*recent\.pdf.*其他 PDF.*old\.pdf.*web\.pdf.*"origin":"web"/s)
    assert.doesNotMatch(text, /recentUserUpload/)
    assert.deepEqual(referencedPdfAttachmentIds([context]), new Set([old.id, recent.id, web.id]))
    assert.doesNotMatch(String(compactPdfAttachmentContext([old, web])!.content), /最近|其他 PDF/)
    assert.doesNotMatch(String(compactPdfAttachmentContext([recent], new Set([recent.id]))!.content), /其他 PDF/)
  })

  it('20,000 字符预算按最新引用选取，超限不截断 JSON 行', () => {
    const attachments = Array.from({ length: 300 }, (_, i) => ({ ...ATTACHMENT, ref: `D${i + 1}`,
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, name: '论文'.repeat(40) + `${i}.pdf` }))
    const text = String(compactPdfAttachmentContext(attachments)!.content)
    const lines = text.split('\n').filter(line => line.startsWith('{'))
    assert.ok(lines.reduce((total, line) => total + line.length, 0) <= 20_000)
    assert.ok(lines.length > 50 && lines.length < attachments.length)
    const latest = attachments.at(-1)!
    assert.deepEqual(JSON.parse(lines.at(-1)!), {
      path: `attachment://${latest.ref}`, name: latest.name, pageCount: latest.pageCount,
    })
    assert.match(text, /已省略较早的 .* PDF 引用/)
  })
  it('只从宿主元数据恢复附件身份，不采信普通文字或 assistant 工具参数', () => {
    const messages: ModelMessage[] = [
      { role: 'user', content: `普通文字提到 ${ATTACHMENT.id}` },
      {
        role: 'assistant',
        content: [{
          type: 'tool-call',
          toolCallId: 'read-pdf-1',
          toolName: 'ReadFile',
          input: { path: `attachment://${ATTACHMENT.ref}` },
        }],
      },
      withPdfAttachmentReferences({ role: 'user', content: '请阅读' }, [ATTACHMENT]),
    ]

    assert.deepEqual([...referencedPdfAttachmentIds(messages)], [ATTACHMENT.id])
    assert.deepEqual(referencedPdfAttachmentIds(messages.slice(0, 2)), new Set())
  })

  it('不采信模型生成的压缩摘要，只接受独立应用上下文中的重注入', () => {
    const applicationContext = withPdfAttachmentReferences({ role: 'user', content: '请阅读' }, [ATTACHMENT])
    const block = applicationContext.content
    const compactSummary: ModelMessage = {
      role: 'user',
      content: `${COMPACT_CONTINUATION_PREFIX}${block}`,
    }
    const copied = withoutConversationMetadata([applicationContext])
    assert.deepEqual(referencedPdfAttachmentIds(copied), new Set())
    assert.deepEqual(referencedPdfAttachmentIds([compactSummary]), new Set())
    assert.deepEqual(
      [...referencedPdfAttachmentIds([compactSummary, applicationContext])],
      [ATTACHMENT.id],
    )
  })
})

const longStep: ModelMessage = { role: 'assistant', content: 'x'.repeat(75_000) }

function visibleRefs(message: ModelMessage) {
  return Array.from(String(message.content).matchAll(/attachment:\/\/(D\d+)/g), match => match[1])
}

let pdfNumber = 1
function pdf(name: string): PdfAttachment {
  const id = crypto.randomUUID()
  return { ...ATTACHMENT, id, ref: `D${++pdfNumber}`, name, storageName: `${id}.pdf` }
}

function upload(turn: string, attachment: PdfAttachment, startsTurn = true) {
  return withUserTurn(withPdfAttachmentReferences({ role: 'user', content: turn }, [attachment]), turn, startsTurn)
}

async function compact(messages: ModelMessage[], pdfAttachments: PdfAttachment[], mode: 'auto' | 'manual' = 'auto') {
  const model = new MockLanguageModelV4({ doStream: async () => summaryStream('<summary>摘要正文</summary>') })
  const result = await compactMessages({ messages, pdfAttachments, model, mode, taskContext: '当前计划',
    capabilities: { contextWindow: 128_000, maxOutput: 20_000 }, abortSignal: new AbortController().signal })
  return result.messages
}

function project(messages: ModelMessage[], attachments: PdfAttachment[]) {
  return withoutConversationMetadata(projectCompactPdfReferences(messages, attachments))
}
