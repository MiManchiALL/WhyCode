import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { classifyAttachmentFiles, collectDroppedFiles, isFileDrag } from './attachment-drop.ts'

describe('附件拖放', () => {
  it('只接管包含文件的拖放，不阻止普通文本拖放', () => {
    assert.equal(isFileDrag({ types: ['text/plain', 'Files'] }), true)
    assert.equal(isFileDrag({ types: ['text/plain'] }), false)
  })

  it('保持 DataTransfer 中的文件顺序', () => {
    const first = new File([], 'first.png')
    const second = new File([], 'second.webp')
    const { files, directories } = collectDroppedFiles({
      files: [first, second] as unknown as FileList,
      items: [
        { kind: 'string' },
        { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }) },
        { kind: 'file', webkitGetAsEntry: () => null },
      ] as unknown as DataTransferItemList,
    })

    assert.deepEqual(files, [first, second])
    assert.deepEqual(classifyAttachmentFiles(files, directories), { files: [first], images: [second], pdfs: [] })
  })

  it('把混合拖放拆成图片、PDF 与普通文件', () => {
    const image = { name: 'screen.PNG', type: '' } as File
    const pdf = { name: 'manual', type: 'application/pdf' } as File
    const other = { name: 'archive.zip', type: 'application/zip' } as File
    assert.deepEqual(classifyAttachmentFiles([image, pdf, other]), {
      images: [image],
      pdfs: [pdf],
      files: [other],
    })
  })
})
