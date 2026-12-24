import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  WEB_DOCUMENT_MAX_BYTES,
  WEB_PDF_MAX_BYTES,
  createWebDocumentFetcher,
  fetchLinkedMarkdown,
  type WebPageFetchInit,
} from './network.ts'

const activeSignal = new AbortController().signal

describe('网页抓取网络边界', () => {
  it('使用无凭据、无缓存、手动重定向的 GET 请求', async () => {
    let requestedUrl = ''
    let requestedInit: WebPageFetchInit | undefined
    const fetchDocument = createWebDocumentFetcher({
      fetchImpl: async (url, init) => {
        requestedUrl = url
        requestedInit = init
        return new Response('<html><body>Hello</body></html>', {
          headers: { 'content-type': 'text/html; charset=utf-8' },
        })
      },
    })

    assert.deepEqual(await fetchDocument('https://example.com/page#part', activeSignal), {
      kind: 'text',
      requestedUrl: 'https://example.com/page',
      finalUrl: 'https://example.com/page',
      contentType: 'text/html',
      text: '<html><body>Hello</body></html>',
    })
    assert.equal(requestedUrl, 'https://example.com/page')
    const accept = new Headers(requestedInit?.headers).get('accept') ?? ''
    assert.match(accept, /^text\/markdown/)
    assert.match(accept, /application\/json/)
    assert.match(accept, /application\/xml/)
    assert.equal(requestedInit?.method, 'GET')
    assert.equal(requestedInit?.credentials, 'omit')
    assert.equal(requestedInit?.cache, 'no-store')
    assert.equal(requestedInit?.redirect, 'manual')
    assert.equal(requestedInit?.referrerPolicy, 'no-referrer')
    assert.equal(requestedInit?.bypassCustomProtocolHandlers, true)
  })

  it('按响应类型读取 API、源码、表格、配置与订阅，文本中的 PDF 标记不触发导入', async () => {
    const text = '{"example":"%PDF-1.7"}'
    for (const type of [
      'application/json', 'application/vnd.github+json', 'text/json', 'application/xml', 'application/atom+xml',
      'application/rss+xml', 'image/svg+xml', 'text/csv', 'text/tab-separated-values', 'text/x-diff', 'text/css',
      'text/javascript', 'application/javascript', 'application/x-javascript', 'application/yaml', 'application/x-yaml',
      'application/toml', 'application/x-ndjson', 'application/ndjson', 'text/plain',
    ]) {
      const reader = createWebDocumentFetcher({
        fetchImpl: async () => new Response(text, { headers: { 'content-type': type.toUpperCase() + '; charset=utf-8' } }),
      })
      const document = await reader('https://example.com/resource.pdf', activeSignal)
      assert.equal(document.contentType, type)
      assert.equal(document.kind === 'text' && document.text, text)
    }
  })

  it('重定向沿用请求开始时的线路，下一次读取使用新线路', async () => {
    let route = 'system'
    const fetchDocument = createWebDocumentFetcher({
      get fetchImpl() {
        const selected = route
        return async (url: string) => {
          if (url.endsWith('/start')) {
            route = 'direct'
            return Response.redirect('http://127.0.0.1/final')
          }
          return new Response(selected)
        }
      },
    })
    const redirected = await fetchDocument('http://service.lan/start', activeSignal)
    assert.equal(redirected.finalUrl, 'http://127.0.0.1/final')
    assert.equal(redirected.kind === 'text' && redirected.text, 'system')
    const next = await fetchDocument('http://localhost/page', activeSignal)
    assert.equal(next.kind === 'text' && next.text, 'direct')
  })

  it('允许本机和内网地址，逐跳拒绝非 HTTP(S)、内嵌凭据和 HTTPS 降级', async () => {
    const fetchDocument = createWebDocumentFetcher({
      fetchImpl: async url => new Response(url),
    })
    for (const url of ['http://localhost:3000/', 'http://[::1]/', 'http://192.168.1.2/', 'http://intranet/']) {
      const document = await fetchDocument(url, activeSignal)
      assert.equal(document.kind === 'text' && document.text, url)
    }
    for (const location of ['file:///secret', 'https://user:pass@example.com/', 'http://example.com/']) {
      let calls = 0
      const redirect = createWebDocumentFetcher({
        fetchImpl: async () => { calls++; return Response.redirect(location) },
      })
      await assert.rejects(redirect('https://example.com/', activeSignal), /只支持|不安全的 HTTP/)
      assert.equal(calls, 1)
    }
  })

  it('拒绝不支持的二进制类型，对文本按实际字节保留前缀', async () => {
    for (const type of ['application/octet-stream', 'image/png', 'application/zip', 'text/event-stream']) {
      let cancelled = false
      const unsupported = createWebDocumentFetcher({
        fetchImpl: async () => new Response(new ReadableStream({ cancel() { cancelled = true } }), {
          headers: { 'content-type': type },
        }),
      })
      await assert.rejects(unsupported('https://example.com/file', activeSignal), /暂不支持/)
      assert.equal(cancelled, true, type)
    }
    const declaredOversized = createWebDocumentFetcher({
      fetchImpl: async () => new Response('small', {
        headers: {
          'content-type': 'text/plain',
          'content-length': String(WEB_DOCUMENT_MAX_BYTES + 1),
        },
      }),
    })
    let cancelled = false
    const streamedOversized = createWebDocumentFetcher({
      fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(WEB_DOCUMENT_MAX_BYTES - 1).fill(65))
          controller.enqueue(new TextEncoder().encode('中文'))
        },
        cancel() { cancelled = true },
      }), {
        headers: { 'content-type': 'text/plain' },
      }),
    })

    const short = await declaredOversized('https://example.com/file', activeSignal)
    assert.ok(short.kind === 'text' && short.text === 'small' && !short.sourceTruncated)
    const partial = await streamedOversized('https://example.com/file', activeSignal)
    assert.ok(partial.kind === 'text' && partial.sourceTruncated)
    assert.equal(partial.text.length, WEB_DOCUMENT_MAX_BYTES - 1)
    assert.equal(partial.text.at(-1), 'A')
    assert.equal(cancelled, true)
  })

  it('按响应 charset 解码文本，并识别缺少类型的 HTML', async () => {
    const encoded = createWebDocumentFetcher({
      fetchImpl: async () => new Response(Uint8Array.from([0x63, 0x61, 0x66, 0xE9]), {
        headers: { 'content-type': 'text/plain; charset=windows-1252' },
      }),
    })
    const encodedDocument = await encoded('https://example.com/text', activeSignal)
    assert.equal(encodedDocument.kind, 'text')
    assert.equal(encodedDocument.kind === 'text' ? encodedDocument.text : null, 'café')

    const sniffedHtml = createWebDocumentFetcher({
      fetchImpl: async () => new Response(new TextEncoder().encode(
        '<!-- header --><html><body>content</body></html>',
      )),
    })
    assert.equal(
      (await sniffedHtml('https://example.com/no-content-type', activeSignal)).contentType,
      'text/html',
    )
  })

  it('XML 按 BOM、HTTP charset、XML 声明的顺序解码', async () => {
    const read = async (type: string, bytes: Uint8Array) => {
      const fetchDocument = createWebDocumentFetcher({
        fetchImpl: async () => new Response(Uint8Array.from(bytes), { headers: { 'content-type': type } }),
      })
      const document = await fetchDocument('https://example.com/feed', activeSignal)
      assert.ok(document.kind === 'text')
      return document.text
    }
    const xml = '<?xml version="1.0" encoding=\'windows-1252\'?>\n<title>café</title>'
    for (const type of ['application/xml', 'text/xml', 'application/atom+xml', 'application/xhtml+xml']) {
      assert.equal(await read(type, Buffer.from(xml, 'latin1')), xml)
    }
    assert.equal(await read('text/xml; charset=utf-8', Buffer.from(xml, 'utf8')), xml)
    assert.equal(await read('application/xml; charset=utf-8', Buffer.from('\uFEFF' + xml, 'utf16le')), xml)
    const utf16 = xml.replace('windows-1252', 'UTF-16BE')
    assert.equal(await read('application/xml', Buffer.from(utf16, 'utf16le').swap16()), utf16)
    const stylesheet = '<?xml-stylesheet encoding="windows-1252"?>\n<title>café</title>'
    assert.equal(await read('text/xml', Buffer.from(stylesheet)), stylesheet)
    await assert.rejects(read('text/xml', Buffer.from(xml.replace('windows-1252', 'unknown-encoding'))), /XML.*字符编码/)
  })

  it('Markdown 替代页遇到错误、伪装 HTML、超限、跨站跳转或超时时沿用 HTML', async () => {
    const page = 'https://example.com/guide'
    for (const response of [
      new Response('unavailable', { status: 404 }),
      new Response('<!--cached error--><!doctype html><title>Login</title>', { headers: { 'content-type': 'text/markdown' } }),
      new Response('  ', { headers: { 'content-type': 'text/markdown' } }),
      new Response('%PDF-1.4', { headers: { 'content-type': 'text/plain' } }),
      new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }),
      new Response('large', { headers: { 'content-type': 'text/plain', 'content-length': String(WEB_DOCUMENT_MAX_BYTES + 1) } }),
      Response.redirect('https://other.example.com/guide.md'),
      Response.redirect('http://127.0.0.1/guide.md'),
      Response.redirect(page),
    ]) {
      let calls = 0
      const fallback = await fetchLinkedMarkdown(page + '.md', page, {
        fetchImpl: async () => { calls++; return response },
      }, activeSignal)
      assert.equal(fallback, null)
      assert.equal(calls, 1)
    }
    assert.equal(await fetchLinkedMarkdown(page + '.md', page, {
      timeoutMs: 5,
      fetchImpl: (_url, { signal }) => new Promise((_resolve, reject) => {
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
      }),
    }, activeSignal), null)
  })

  it('在可选 Markdown 请求期间停止会传递取消', async () => {
    const controller = new AbortController()
    const page = 'https://example.com/guide'
    await assert.rejects(fetchLinkedMarkdown(page + '.md', page, {
      fetchImpl: async (_url, init) => {
        controller.abort()
        init.signal?.throwIfAborted()
        return assert.fail()
      },
    }, controller.signal), /已取消/)
  })

  it('替代页的每一跳都在请求前核对原文路径和查询参数', async () => {
    const page = 'https://example.com/article?id=1'
    const linked = 'https://example.com/article.md?id=1'
    const canonical = 'https://example.com/article/index.md?id=1'
    for (const other of ['https://example.com/other.md?id=1', linked + '&id=2']) {
      const calls: string[] = []
      const network = {
        fetchImpl: async (url: string) => {
          calls.push(url)
          if (url === linked) return Response.redirect(canonical)
          if (url === canonical) return Response.redirect(other)
          return new Response('# Different article', { headers: { 'content-type': 'text/markdown' } })
        },
      }
      assert.equal(await fetchLinkedMarkdown(linked, page, network, activeSignal), null)
      assert.deepEqual(calls, [linked, canonical])
      assert.equal(await fetchLinkedMarkdown(other, page, network, activeSignal), null)
      assert.deepEqual(calls, [linked, canonical])
    }
  })

  it('Markdown 中的 HTML 片段可原样读取，误标的整份 HTML 仍交给正文提取', async () => {
    const page = 'https://example.com/guide'
    const mixed = '<div align="center">Guide</div>\n\n# Configuration\n\n`request_timeout` and `%PDF-1.7`'
    let body = mixed
    const network = {
      fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/markdown' } }),
    }
    const fetchDocument = createWebDocumentFetcher(network)
    const direct = await fetchDocument(page, activeSignal)
    assert.ok(direct.kind === 'text' && direct.contentType === 'text/markdown')
    assert.equal(direct.text, mixed)
    assert.equal((await fetchLinkedMarkdown(page + '.md', page, network, activeSignal))?.text, mixed)
    body = '<!-- gateway --><html><body>HTML response</body></html>'
    assert.equal((await fetchDocument(page, activeSignal)).contentType, 'text/html')
  })

  it('识别并按 PDF 的既有 50 MB 边界返回原始字节', async () => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\nremote document')
    const fetchDocument = createWebDocumentFetcher({
      fetchImpl: async (_url, init) => {
        assert.match(new Headers(init.headers).get('accept') ?? '', /^application\/pdf/)
        return new Response(pdfBytes, { headers: { 'content-type': 'application/pdf' } })
      },
    })

    const document = await fetchDocument('https://example.com/report.pdf', activeSignal)
    assert.equal(document.kind, 'pdf')
    assert.equal(document.contentType, 'application/pdf')
    assert.deepEqual(document.kind === 'pdf' ? document.bytes : null, pdfBytes)

    const oversizedPdf = createWebDocumentFetcher({
      fetchImpl: async () => new Response('%PDF-1.7', {
        headers: {
          'content-type': 'application/pdf',
          'content-length': String(WEB_PDF_MAX_BYTES + 1),
        },
      }),
    })
    await assert.rejects(
      oversizedPdf('https://example.com/oversized.pdf', activeSignal),
      /超过安全大小限制/,
    )
  })

  it('缺少类型时区分开头的 PDF 文件头和正文中的 PDF 标记', async () => {
    const read = (body: string, type?: string) => createWebDocumentFetcher({
      fetchImpl: async () => new Response(new TextEncoder().encode(body), {
        headers: type ? { 'content-type': type } : {},
      }),
    })('https://example.com/download.pdf', activeSignal)
    const pdf = '%PDF-1.7\n1 0 obj'
    const example = 'File signature: %PDF-1.7'
    assert.equal((await read(pdf)).kind, 'pdf')
    const prefixed = 'print-job:' + pdf + '\nendobj\n%%EOF\n'
    assert.equal((await read(prefixed)).kind, 'possible-pdf')
    assert.equal((await read(prefixed, 'application/octet-stream')).kind, 'pdf')
    assert.equal((await read(example)).kind, 'text')
    assert.equal((await read(prefixed, 'text/plain')).kind, 'text')
  })
})
