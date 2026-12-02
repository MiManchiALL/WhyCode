import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, before, describe, it } from 'node:test'
import { createReadFileTool } from '@whycode/core'
import { extractWebPage } from '../web-page/extract.ts'
import { createWebDocumentFetcher } from '../web-page/network.ts'
import { importWebPdfDocument } from '../web-page/pdf-import.ts'
import { createWebPageReader } from '../web-page/reader.ts'
import { inspectPdf, readPdfPages } from './engine.ts'

const tempDirectories: string[] = []

before(async () => {
  const canvas = await import('@napi-rs/canvas')
  Object.assign(globalThis, {
    DOMMatrix: canvas.DOMMatrix,
    ImageData: canvas.ImageData,
    Path2D: canvas.Path2D,
  })
})

afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map((path) =>
    rm(path, { recursive: true, force: true })))
})

describe('桌面 PDF 引擎', () => {
  it('分别提取文字和按 100 DPI 渲染真实 JPEG，视觉路径不混入文字结果', async () => {
    const root = await tempDirectory()
    const pdfPath = join(root, 'hello.pdf')
    const outputDirectory = join(root, 'rendered')
    const bytes = minimalPdf('Hello WhyCode PDF')
    await writeFile(pdfPath, bytes)

    assert.deepEqual(await inspectPdf(pdfPath), {
      pageCount: 1,
      byteLength: bytes.byteLength,
    })
    const textResult = await readPdfPages(pdfPath, {
      startPage: 1,
      pageCount: 1,
      mode: 'text',
    })
    assert.equal(textResult.mode, 'text')
    assert.match(textResult.pages[0]?.text ?? '', /Hello WhyCode PDF/)

    const result = await readPdfPages(pdfPath, {
      startPage: 1,
      pageCount: 1,
      mode: 'visual',
      outputDirectory,
    })
    assert.equal(result.mode, 'visual')
    assert.equal('pages' in result, false)
    assert.equal(result.renderedPages.length, 1)
    assert.equal(result.renderedPages[0]?.width, 850)
    assert.equal(result.renderedPages[0]?.height, 1_100)
    const jpeg = await readFile(result.renderedPages[0]!.path)
    assert.deepEqual([...jpeg.subarray(0, 3)], [0xff, 0xd8, 0xff])
    assert.deepEqual([...jpeg.subarray(-2)], [0xff, 0xd9])
    assert.ok(jpeg.byteLength > 1_000)

    const fileReader = createReadFileTool({ pdf: {
      attachmentDirectory: join(root, 'attachments'),
      sessionId: '11111111-1111-4111-8111-111111111111',
      processor: { inspect: inspectPdf, readPages: readPdfPages },
      supportsVisual: true,
      resolveAttachment: () => null,
    } })
    const fileResult = await fileReader.execute({ path: 'hello.pdf', pages: '1' }, {
      projectDir: root, additionalDirs: [], abortSignal: new AbortController().signal,
    })
    assert.equal(fileResult.isError, false)
    assert.equal(fileResult.attachments?.length, 1)
    assert.deepEqual(fileResult.data.split('\n').slice(-2), ['第 1 页，共 1 页', '</whycode-pdf-pages>'])
    await assert.rejects(fileReader.execute({ path: 'missing/file.pdf' }, {
      projectDir: root, additionalDirs: [], abortSignal: new AbortController().signal,
    }), { message: '文件不存在' })
    assert.doesNotMatch(fileResult.data, /Hello WhyCode PDF/)
    const savedPage = await readFile(join(root, 'attachments', fileResult.attachments![0]!.storageName))
    assert.deepEqual([...savedPage.subarray(0, 3)], [0xff, 0xd8, 0xff])
  })

  it('拒绝伪装文件和越界页码', async () => {
    const root = await tempDirectory()
    const fakePath = join(root, 'fake.pdf')
    await writeFile(fakePath, 'not a pdf')
    await assert.rejects(inspectPdf(fakePath), /缺少有效 PDF 文件头/)

    const validPath = join(root, 'valid.pdf')
    await writeFile(validPath, minimalPdf('one page'))
    await assert.rejects(
      readPdfPages(validPath, { startPage: 2, pageCount: 1, mode: 'text' }),
      /起始页 2 超出 PDF 总页数 1/,
    )
    await assert.rejects(
      readPdfPages(validPath, {
        startPage: 1,
        pageCount: 1,
        mode: 'text',
        expectedSha256: 'a'.repeat(64),
      }),
      /PDF 附件内容已发生变化/,
    )
  })

  it('WebFetch 在声明或省略媒体类型时都能读取带前缀 PDF 的页面', async () => {
    const directory = await tempDirectory()
    const signal = new AbortController().signal
    const bytes = Buffer.concat([Buffer.from('print-job:'), minimalPdf('Readable page')])
    for (const mediaType of ['application/pdf', undefined]) {
      const reader = webReaderForBytes(bytes, directory, mediaType)
      const resource = await reader.fetchPage({ url: 'https://example.com/download' }, signal)
      assert.ok(resource.kind === 'pdf')
      assert.equal(resource.attachment.pageCount, 1)
      const result = await readPdfPages(join(directory, resource.attachment.storageName), {
        startPage: 1, pageCount: 1, mode: 'text',
      })
      assert.ok(result.mode === 'text')
      assert.equal(result.pages[0]?.text, 'Readable page')
    }
  })

  it('无媒体类型的 PDF 示例文章可阅读和查找，同一内容声明为 PDF 时报格式错误', async () => {
    const directory = await tempDirectory()
    const signal = new AbortController().signal
    const url = 'https://example.com/guide'
    const lines = ['PDF 文件结构示例', '', '%PDF-1.7', '1 0 obj', '<< /Type /Example >>', 'endobj', 'startxref', '0', '%%EOF']
    const bytes = Buffer.from(lines.join('\n'))
    const reader = webReaderForBytes(bytes, directory)
    const page = await reader.fetchPage({ url }, signal)
    assert.ok(page.kind === 'page')
    assert.equal(page.contentType, 'text/plain')
    assert.deepEqual(page.lines, lines)
    const found = await reader.findInPage({ url, patterns: ['文件结构'], offset: 1, maxResults: 1 }, signal)
    assert.ok(found.kind === 'matches')
    assert.deepEqual(found.matches, [{ lineNumber: 1, text: lines[0] }])

    const declaredPdf = webReaderForBytes(bytes, directory, 'application/pdf')
    await assert.rejects(declaredPdf.fetchPage({ url }, signal), /远程 PDF 已损坏或格式无效/)
    assert.deepEqual(await readdir(directory), [])
  })
})

function webReaderForBytes(bytes: Buffer, attachmentDirectory: string, mediaType?: string) {
  return createWebPageReader({
    fetchDocument: createWebDocumentFetcher({
      resolveHost: async () => ({ endpoints: [{ address: '93.184.216.34' }] }),
      fetchImpl: async () => new Response(Uint8Array.from(bytes), {
        headers: mediaType ? { 'content-type': mediaType } : {},
      }),
    }),
    fetchLinkedMarkdown: async () => assert.fail('未声明 Markdown 替代页'),
    extractDocument: async (document) => extractWebPage(document),
    importPdfDocument: (document, signal) => importWebPdfDocument(document, {
      attachmentDirectory,
      sessionId: '11111111-1111-4111-8111-111111111111',
      processor: { inspect: inspectPdf, readPages: readPdfPages },
    }, signal),
  })
}

function minimalPdf(text: string): Buffer {
  const escaped = text.replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)')
  const stream = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let content = '%PDF-1.4\n'
  const offsets = [0]
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(content))
    content += `${index + 1} 0 obj\n${object}\nendobj\n`
  })
  const xrefOffset = Buffer.byteLength(content)
  content += `xref\n0 ${objects.length + 1}\n`
  content += '0000000000 65535 f \n'
  for (const offset of offsets.slice(1)) {
    content += `${String(offset).padStart(10, '0')} 00000 n \n`
  }
  content += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`
  content += `startxref\n${xrefOffset}\n%%EOF\n`
  return Buffer.from(content, 'ascii')
}

async function tempDirectory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'whycode-pdf-engine-'))
  tempDirectories.push(path)
  return path
}
