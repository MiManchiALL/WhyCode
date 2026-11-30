import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { collectPastedFiles } from './attachment-paste.ts'

const png = { name: 'image.png', type: 'image/png' } as File
const pdf = { name: 'guide.pdf', type: 'application/pdf' } as File
const text = { name: 'notes.txt', type: 'text/plain' } as File

describe('剪贴板附件', () => {
  it('保留剪贴板中的所有文件', () => {
    const files = collectPastedFiles({
      items: [
        { kind: 'string', getAsFile: () => null },
        { kind: 'file', getAsFile: () => text },
        { kind: 'file', getAsFile: () => png },
      ],
      files: [],
    })
    assert.deepEqual(files, [text, png])
  })

  it('item 不提供文件时回退到 FileList，普通文本粘贴返回空', () => {
    assert.deepEqual(collectPastedFiles({ items: [], files: [png] }), [png])
    assert.deepEqual(collectPastedFiles({ items: [{ kind: 'string', getAsFile: () => null }], files: [] }), [])
  })

  it('同一个文件出现在 items 和 files 时只添加一次', () => {
    const data = {
      items: [{ kind: 'file', getAsFile: () => pdf }],
      files: [pdf],
    }
    assert.deepEqual(collectPastedFiles(data), [pdf])
  })
})
