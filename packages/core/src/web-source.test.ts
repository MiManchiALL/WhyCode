import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatWebSource, normalizeSourceUrl } from './web-source.ts'

describe('网页来源', () => {
  it('工具来源保留原始标题和完整地址，无标题时只列地址', () => {
    const url = 'https://example.com/docs?q=whycode'
    assert.equal(formatWebSource(url, 'Guide [v2]'), '[Guide [v2]] https://example.com/docs?q=whycode')
    assert.equal(formatWebSource(url), url)
  })

  it('规范化完整 URL 并拒绝凭据和非网页协议', () => {
    assert.equal(normalizeSourceUrl('https://EXAMPLE.com:443/a?q=1#part'), 'https://example.com/a?q=1#part')
    for (const url of ['https://user:secret@example.com', 'https://user@example.com', 'file:///a', 'javascript:alert(1)', 'not-url', undefined]) {
      assert.equal(normalizeSourceUrl(url), null)
    }
  })
})
