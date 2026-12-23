import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { WEB_PAGE_MAX_LINE_CHARS, isWellFormedUnicode } from '@whycode/core'
import { WEB_PAGE_MAX_CONTENT_CHARS } from './content.ts'
import { extractWebPage } from './extract.ts'

describe('网页正文确定性提取', () => {
  const html = (text: string) => extractWebPage({
    kind: 'text', requestedUrl: 'https://example.com/docs', finalUrl: 'https://example.com/docs',
    contentType: 'text/html', text,
  }).lines.join('\n')

  it('保留独立章节、相邻回复、代码和说明，过滤页外导航与无关控件', () => {
    const result = html(`<header><h1>开发指南</h1><nav>全站导航</nav></header>
      <article>第一段回复</article><article>第二段回复</article>
      <pre><code class="language-js">const preexec_fn = 1 &lt; 2;</code></pre>
      <button>复制代码</button><aside>使用说明</aside><footer>文末注释</footer>`)
    assert.match(result, /# 开发指南[\s\S]*第一段回复[\s\S]*第二段回复/)
    assert.match(result, /```js\nconst preexec_fn = 1 < 2;\n```/)
    assert.match(result, /使用说明[\s\S]*文末注释/)
    assert.doesNotMatch(result, /全站导航|复制代码/)
  })

  it('使用文档基址解析链接，无效目标仍保留链接内的正文', () => {
    const result = html(`<head><base href="/api/"></head><body>
      <a href="v1">接口</a><a href="https://user:password@example.com/">有凭据</a>
      <a href="javascript:alert(1)"><i>脚本链接</i></a><a href="file:///secret">本地路径</a></body>`)
    assert.match(result, /\[接口\]\(https:\/\/example.com\/api\/v1\)/)
    assert.match(result, /有凭据.*脚本链接.*本地路径/s)
    assert.doesNotMatch(result, /password|javascript:|file:/)
  })

  it('短页面可从结构化文章和 FAQ 取回正文，正常文章不重复填充', () => {
    const body = '这里是完整的文章内容。'.repeat(30)
    const script = (data: unknown) => '<script type="application/ld+json">' + JSON.stringify(data) + '</script>'
    const article = script({ '@type': 'NewsArticle', headline: '内嵌新闻', articleBody: body })
    const recovered = html('<div id="root"></div>' + article + '<script>notContent()</script>')
    assert.ok(recovered.includes(body))
    assert.match(recovered, /页面内嵌数据[\s\S]*内嵌新闻/)
    assert.doesNotMatch(recovered, /notContent|articleBody/)
    assert.equal(html('<article>' + body + '</article>' + article), body)
    const faq = script({ '@type': 'FAQPage', mainEntity: [{
      '@type': 'Question', name: '常见问题', acceptedAnswer: { '@type': 'Answer', text: '<p>' + body + '</p>' },
    }] })
    assert.ok(html(faq).includes(body))
    assert.doesNotMatch(html('<p>Verify you are human</p>' + article), /内嵌新闻/)
  })

  it('去除页面噪音与脚本，保留正文、绝对链接和 Markdown 表格', () => {
    const page = extractWebPage({
      kind: 'text',
      requestedUrl: 'https://example.com/start',
      finalUrl: 'https://example.com/articles/guide',
      contentType: 'text/html',
      text: `<!doctype html>
        <html><head><title>Example Guide</title></head><body>
          <nav>Navigation noise</nav>
          <main><article>
            <h1>Agent Guide</h1>
            <p>${'Useful article content. '.repeat(30)}</p>
            <p><a href="../docs">Official docs</a></p>
            <table><tr><th>Feature</th><th>Status</th></tr>
              <tr><td>Fetch</td><td>Ready</td></tr></table>
            <script>hostileInstruction()</script>
          </article></main>
        </body></html>`,
    })

    const markdown = page.lines.join('\n')
    assert.equal(page.title, 'Example Guide')
    assert.match(markdown, /Agent Guide/)
    assert.match(markdown, /\[Official docs\]\(https:\/\/example\.com\/docs\)/)
    assert.match(markdown, /\| Feature \| Status \|/)
    assert.doesNotMatch(markdown, /Navigation noise|hostileInstruction/)
    assert.equal(page.sourceTruncated, false)
  })

  it('纯文本和 Markdown 不经过 HTML 正文算法', () => {
    const page = extractWebPage({
      kind: 'text',
      requestedUrl: 'https://example.com/readme.md',
      finalUrl: 'https://example.com/readme.md',
      contentType: 'text/markdown',
      text: '# Title\n\n- item\n',
    })
    assert.deepEqual(page.lines, ['# Title', '', '- item'])
    assert.equal(page.title, undefined)
  })

  it('逐行数据、原已排版的 JSON 和源码保留分行、缩进及末尾空字段', () => {
    const url = 'https://example.com/data'
    for (const [contentType, text] of [
      ['application/x-ndjson', '{"item":[1,2]}\n{"item":[3]}'],
      ['application/json', '{\n    "item": [1, 2]\n}'],
      ['application/json', '{"broken": [1,]}'],
      ['application/toml', '\n  key = 1\n\n\n  other = 2'],
      ['text/tab-separated-values', 'id\tname\t\n1\tvalue\t'],
      ['text/x-diff', ' context\n \n+  change'],
      ['application/atom+xml', '<feed>\n  <entry>1</entry>\n</feed>'],
    ] as const) {
      const result = extractWebPage({
        kind: 'text', requestedUrl: url, finalUrl: url, contentType, text: text.replaceAll('\n', '\r\n') + '\r\n',
      })
      assert.deepEqual(result.lines, text.split('\n'), contentType)
      assert.equal(result.sourceTruncated, false)
    }
  })

  it('JSON 缩进或长字符串达到正文预算时返回有界、可显示的前缀', () => {
    const url = 'https://example.com/data'
    for (const text of ['['.repeat(2_000) + '0' + ']'.repeat(2_000), '["' + '😀'.repeat(130_000) + '"]']) {
      const result = extractWebPage({ kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'application/json', text })
      assert.equal(result.sourceTruncated, true)
      assert.equal(result.lines[0], '[')
      assert.ok(result.lines.join('\n').length <= WEB_PAGE_MAX_CONTENT_CHARS)
      assert.ok(result.lines.every(line => line.length <= WEB_PAGE_MAX_LINE_CHARS && isWellFormedUnicode(line)))
    }
  })

  it('提取可展开的参数表和标签页，保留字面标识符及代码中的反斜杠', () => {
    const url = 'https://example.com/api'
    const { lines } = extractWebPage({
      kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/html',
      text: `<html><body><main><h1>API</h1><p>${'Parameter documentation. '.repeat(12)}</p>
        <button aria-controls="params" aria-expanded="false">Show parameters</button>
        <section id="params" hidden aria-hidden="true" style="display: none">
          <table><tr><th>Parameter</th><th>Meaning</th></tr><tr><td>request_timeout</td><td>Seconds</td></tr></table>
        </section>
        <button role="tab" id="linux-tab">Linux</button>
        <div role="tabpanel" aria-labelledby="linux-tab" style="visibility:hidden">Linux terminal flags</div>
        <details><summary>Example</summary><p>Native details body</p></details>
        <p>Literal _label_ and <code>request\\_timeout</code></p>
        <aside hidden>unrelated hidden</aside><div aria-hidden="true">invisible</div>
        <div hidden><button aria-controls="unreachable">Hidden control</button></div>
        <p id="unreachable" hidden>unreachable panel</p>
        <script>script_payload</script><template>template_payload</template></main></body></html>`,
    })
    const text = lines.join('\n')
    assert.match(text, /\| request_timeout \| Seconds \|/)
    assert.match(text, /Linux terminal flags/)
    assert.match(text, /Native details body/)
    assert.ok(text.includes('\\_label\\_'))
    assert.ok(text.includes('`request\\_timeout`'))
    assert.doesNotMatch(text, /unrelated hidden|invisible|script_payload|template_payload|unreachable panel/)
  })

  it('仅采用 head 中同源同页的显式 Markdown 表示', () => {
    const url = 'https://example.com/docs/guide?version=2'
    const candidate = (head: string) => extractWebPage({
      kind: 'text', requestedUrl: url, finalUrl: url, contentType: 'text/html',
      text: `<html><head>${head}</head><body><link rel="alternate" type="text/markdown" href="guide.md?version=2"><main>Guide</main></body></html>`,
    }).markdownUrl
    const link = (href: string, type = 'text/markdown') => `<link rel="alternate" type="${type}" href="${href}">`
    for (const href of ['/llms.txt', '//external.example/docs/guide.md?version=2', '#self', 'guide.md?version=1']) {
      assert.equal(candidate(link(href)), undefined)
    }
    assert.equal(candidate(link('guide.md?version=2', 'application/rss+xml')), undefined)
    assert.equal(candidate('<!--' + link('guide.md?version=2') + '-->'), undefined)
    assert.equal(candidate(link('/llms.txt') + link('guide.md?version=2')), 'https://example.com/docs/guide.md?version=2')
    assert.equal(candidate(link('?version=2&amp;format=markdown')), url + '&format=markdown')
  })

  it('限制整页内容和单行长度，并显式记录源正文截断', () => {
    const page = extractWebPage({
      kind: 'text',
      requestedUrl: 'https://example.com/large.txt',
      finalUrl: 'https://example.com/large.txt',
      contentType: 'text/plain',
      text: 'A'.repeat(WEB_PAGE_MAX_CONTENT_CHARS + 10_000),
    })
    assert.equal(page.sourceTruncated, true)
    assert.equal(page.lines.every((line) => line.length <= WEB_PAGE_MAX_LINE_CHARS), true)
    assert.equal(page.lines.join('\n').length <= WEB_PAGE_MAX_CONTENT_CHARS, true)
  })
})
