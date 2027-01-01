import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { $getRoot, $getSelection, $isRangeSelection, createEditor } from 'lexical'
import { serverReferenceSource, serverReferenceText } from '@whycode/core/ssh'
import { findServerTrigger } from './composer-picker.ts'
import { ComposerReferenceNode } from './composer-reference-node.ts'
import { pathReferenceText } from './path-reference.ts'
import { $appendPathReference, $composerCursor, $composerSelectionText, $composerText, $insertServerReference, $replaceComposerText, $selectComposerOffset } from './composer-input-state.ts'

const reference = { name: '需求 [最终].md', path: '/home/Lin/project/需求 [最终].md', kind: 'file' } as const
const source = pathReferenceText(reference)

function withEditor(run: () => void) {
  const editor = createEditor({ nodes: [ComposerReferenceNode], onError: error => { throw error } })
  editor.update(run, { discrete: true })
  return editor
}

describe('输入框行内引用', () => {
  it('在中文后和行中匹配 @，忽略邮箱、SSH 地址、路径和非折叠选区', () => {
    assert.deepEqual(findServerTrigger('比较@Rank0 和', 8), { start: 2, query: 'rank0' })
    assert.deepEqual(findServerTrigger('开始\n@', 4), { start: 3, query: '' })
    for (const text of ['user@host', 'foo+bar@example.org', '/tmp/@srv', '@a b', '@@', '包/@scope']) {
      assert.equal(findServerTrigger(text, text.length), null)
    }
    assert.equal(findServerTrigger('@', null), null)
  })

  it('在光标处插入两台服务器，保留后文和路径，草稿、复制与整段删除只操作所选标签', () => {
    const a = { label: '16root' }
    const b = { label: '25root', scratchId: crypto.randomUUID() }
    withEditor(() => {
      $replaceComposerText(`帮我比较@16和@25 上的训练结果。\n${source}`)
      $selectComposerOffset(7)
      $insertServerReference(4, a)
      assert.equal(serverReferenceText($composerText()), `帮我比较 server: "16root" 和@25 上的训练结果。\n${source}`)
      const start = $composerText().indexOf('@25')
      $selectComposerOffset(start + 3)
      $insertServerReference(start, b)
      const draft = $composerText()
      assert.equal(serverReferenceText(draft), `帮我比较 server: "16root" 和 server: "25root" 上的训练结果。\n${source}`)
      $replaceComposerText(draft)
      const tokens = $getRoot().getAllTextNodes().filter(node => node instanceof ComposerReferenceNode)
      assert.deepEqual(tokens.map(node => node.getTextContent()), [a.label, b.label, reference.name])
      const token = tokens[1]!
      const selection = token.select(0, token.getTextContentSize())
      assert.equal($composerSelectionText(selection), serverReferenceSource(b))
      selection.removeText()
      assert.equal($composerText(), draft.replace(serverReferenceSource(b), ''))
    })
  })

  it('恢复草稿、追加引用和正文往返保持同一发送文本', () => {
    withEditor(() => {
      $replaceComposerText('请检查\n第二行')
      $appendPathReference(reference)
      assert.equal($composerText(), `请检查\n第二行 ${source} `)
      const stored = $composerText()
      $replaceComposerText(stored)
      assert.equal($composerText(), stored)
      assert.equal($getRoot().getAllTextNodes().filter(node => node instanceof ComposerReferenceNode).length, 1)
    })
  })

  it('引用前后及换行后的光标偏移使用真实路径文本，斜杠菜单可正确删除触发词', () => {
    withEditor(() => {
      const text = `说明 ${source}\n/MCP`
      $replaceComposerText(text)
      for (const offset of [0, 3, 3 + source.length, text.length - 4, text.length]) {
        $selectComposerOffset(offset)
        assert.equal($composerCursor(), offset)
      }
    })
  })

  it('复制和剪切保留完整路径，引用边界的纯文本选区不多带一个引用', () => {
    withEditor(() => {
      $replaceComposerText(`前文 ${source} 后文`)
      const root = $getRoot()
      const nodes = root.getAllTextNodes()
      const token = nodes[1]!
      root.select(0, root.getChildrenSize())
      let selection = $getSelection()
      assert($isRangeSelection(selection))
      assert.equal($composerSelectionText(selection), `前文 ${source} 后文`)
      token.select(token.getTextContentSize(), token.getTextContentSize())
      selection = $getSelection()
      assert($isRangeSelection(selection))
      selection.focus.set(nodes[2]!.getKey(), 3, 'text')
      assert.equal($composerSelectionText(selection), ' 后文')
      token.select(0, token.getTextContentSize())
      selection = $getSelection()
      assert($isRangeSelection(selection))
      assert.equal($composerSelectionText(selection), source)
      selection.removeText()
      assert.equal($composerText(), '前文  后文')
    })
  })
})
