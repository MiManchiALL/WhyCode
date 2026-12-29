import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { prepareDocumentDrafts, restoredDocumentDrafts, type DocumentDraft } from './document-draft.ts'

describe('PDF 草稿传输', () => {
  it('只通过路径或当前会话不透明 ID 传给 Main', () => {
    const pathDraft: DocumentDraft = {
      id: 'path',
      kind: 'path',
      name: 'guide.pdf',
      path: 'E:\\guide.pdf',
      byteLength: 10,
    }
    assert.deepEqual(prepareDocumentDrafts([pathDraft]), [{ kind: 'path', path: 'E:\\guide.pdf' }])

    const attachment = {
      id: '22222222-2222-4222-8222-222222222222',
      sessionId: '11111111-1111-4111-8111-111111111111',
      name: 'queued.pdf',
      ref: 'D1',
      storageName: '22222222-2222-4222-8222-222222222222.pdf',
      mediaType: 'application/pdf' as const,
      sha256: 'a'.repeat(64),
      byteLength: 123,
      pageCount: 7,
    }
    const [restored] = restoredDocumentDrafts({
      id: 'input-1',
      text: '恢复 PDF',
      pdfAttachments: [attachment],
    }, 'pdf')
    assert.ok(restored?.kind === 'stored')
    assert.equal(restored.pageCount, 7)
    assert.deepEqual(prepareDocumentDrafts([restored]), [{
      kind: 'stored',
      attachmentId: attachment.id,
    }])
  })
})

it('目录草稿明确传递目录选择，队列取回后沿用附件 ID，零字节文件仍是文件', () => {
  const path = 'E:\\资料.pdf'
  const base = { kind: 'path' as const, id: path, name: '资料.pdf', path }
  assert.deepEqual(prepareDocumentDrafts([{ ...base, byteLength: null }, { ...base, byteLength: 0 }]), [
    { kind: 'path', path, directory: true }, { kind: 'path', path },
  ])
  const restored = restoredDocumentDrafts({
    id: 'queued', text: '', fileAttachments: [{ kind: 'local', id: 'folder', name: base.name, path, byteLength: null }],
  }, 'file')
  assert.equal(restored[0]?.byteLength, null)
  assert.deepEqual(prepareDocumentDrafts(restored), [{ kind: 'stored', attachmentId: 'folder' }])
})
