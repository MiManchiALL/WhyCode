import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseHTML } from 'linkedom'
import { act, createElement, useCallback, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
import { applyCoreEvent, createConversationState } from '../../shared/conversation-state.ts'
import { codeReferenceMessage } from './code-reference.ts'
import { ComposerSubmissions, composerSubmissionPreview, presentPendingInputs } from './composer-submissions.ts'
import { useCheckpointRestoreNavigation } from './checkpoint-restore-navigation.ts'
import { presentToolBatches } from './conversation-tool-batches.ts'

async function startVite(t) {
  const vite = await createServer({
    root: import.meta.dirname, configFile: false, esbuild: { jsx: 'automatic' },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  t.after(() => vite.close())
  return vite
}

test('单条和批量命令审批分别标明解释命令的 Shell，保留命令原文', async t => {
  const vite = await startVite(t)
  const { ApprovalCard } = await vite.ssrLoadModule('/approval-card.tsx')
  const command = 'echo "$HOME"'
  const items = ['bash', 'powershell', 'zsh', 'sh'].map(shell => ({
    toolCallId: shell, toolName: 'RunCommand', input: { command, shell }, reason: '需要确认',
  }))
  const render = approval => renderToStaticMarkup(createElement(ApprovalCard, { approval, onRespond() {} }))
  const single = render(items[0])
  assert.match(single, /请求执行：RunCommand · Bash/)
  assert.match(single, /echo &quot;\$HOME&quot;/)
  assert.match(render({ items }), /RunCommand · Bash.*RunCommand · PowerShell.*RunCommand · Zsh.*RunCommand · sh/s)
  assert.doesNotMatch(render({ ...items[0], toolName: 'Other' }), /Bash/)
})

test('运行中的工具保留进度图标，插话气泡保留附件和引用，正式交付时接替预览', async t => {
  const vite = await startVite(t)
  const { BlockView } = await vite.ssrLoadModule('/conversation-block.tsx')
  const { PendingUserMessage } = await vite.ssrLoadModule('/pending-user-message.tsx')
  const { ConversationFeedbackContext } = await vite.ssrLoadModule('/conversation-feedback.tsx')
  const input = {
    id: 'urgent', deliveryTurnId: 'turn',
    text: codeReferenceMessage('先核对这里', [{
      path: '/demo/sample.ts', workspace: '/demo', version: '当前文件', line: 3, endLine: 3, text: 'const value = 1',
    }]),
    fileAttachments: [{ id: 'file', name: 'notes.txt', byteLength: 100 }],
    pdfAttachments: [{ id: 'pdf', name: 'spec.pdf', pageCount: 1, byteLength: 128 }],
    skills: [{ id: 's', name: 'review', scope: 'user' }],
  }
  let view = applyCoreEvent(createConversationState(), {
    type: 'tool-start', toolUseId: 'run', toolName: 'RunCommand', input: { command: 'build' },
  })
  view = applyCoreEvent(view, { type: 'message-queued', ...input })
  const render = () => {
    const { inline } = presentPendingInputs(view.blocks, [input], true)
    const content = createElement('div', null,
      view.blocks.map(block => createElement(BlockView, { key: block.id, block, runtimeId: 'runtime', busy: true })),
      inline.map(item => createElement(PendingUserMessage, { key: item.id, input: item, runtimeId: 'runtime' })))
    const markup = renderToStaticMarkup(createElement(ConversationFeedbackContext, { value() {} }, content))
    const { document } = parseHTML(markup)
    assert.equal(document.querySelectorAll('.wc-user-message-bubble').length, 1)
    assert.equal(document.querySelector('.wc-user-message-bubble').textContent, '先核对这里')
    for (const text of ['notes.txt', 'spec.pdf', 'review', '选中代码']) assert.ok(markup.includes(text), text)
    return document
  }
  assert.equal(presentToolBatches(view.blocks)[0].sealed, false)
  assert.ok(render().querySelector('.wc-tool-summary .animate-spin'))
  view = applyCoreEvent(view, { type: 'tool-end', toolUseId: 'run', result: '完成', isError: false })
  view = applyCoreEvent(view, { type: 'message-injected', ...input })
  assert.equal(presentToolBatches(view.blocks)[0].sealed, true)
  assert.equal(render().querySelector('.animate-spin'), null)
})

test('阅读旧历史时，从提交到交付只显示一条插话预览，回答和插话都不提供队列操作', async t => {
  const vite = await startVite(t)
  const { HistoryInputPreviews } = await vite.ssrLoadModule('/queued-message-card.tsx')
  const submissions = new ComposerSubmissions()
  const draft = { text: '先不要写', images: [], pdfs: [], skills: [] }
  const pending = { runtimeId: 'runtime', previousInputIds: new Set(), draft, queueAtSubmit: false }
  const input = { id: 'urgent', deliveryTurnId: 'turn', text: draft.text, fileAttachments: [{ id: 'file', name: '说明.txt', byteLength: 18 }] }
  const answer = { id: 'answer', deliveryTurnId: 'turn', text: '已选择', questionIds: ['q'] }
  const queue = [{ id: 'ordinary', text: '下轮运行' }]
  let view = createConversationState()
  const preview = () => {
    const { inline } = presentPendingInputs(view.blocks, queue, true)
    const submitting = composerSubmissionPreview(pending, view.blocks, queue)?.draft
    const html = renderToStaticMarkup(createElement(HistoryInputPreviews, { inputs: inline, submitting }))
    assert.doesNotMatch(html, /排队|重新编辑|丢弃|马上发送|下轮运行/)
    return html
  }
  submissions.start(pending)
  assert.match(preview(), /正在提交 · 先不要写/)
  submissions.receiveEvent('runtime', { type: 'message-queued', ...input })
  queue.push(input, answer)
  const received = preview()
  assert.equal(received.match(/先不要写/g)?.length, 1)
  assert.match(received, /已提交插话 · 先不要写/)
  assert.match(received, /说明.txt/)
  assert.match(received, /已提交回答 · 已选择/)
  for (const item of [input, answer]) view = applyCoreEvent(view, { type: 'message-injected', ...item })
  assert.equal(preview(), '')
})

function setupDocument(t, extraGlobals = {}) {
  const { window, document } = parseHTML('<html><body></body></html>')
  const globals = { window, document, IS_REACT_ACT_ENVIRONMENT: true, ...extraGlobals }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
  return document
}

test('单条 Markdown 渲染异常只显示本条原文，流式追加不重复报错，定稿恢复排版', async t => {
  const vite = await startVite(t)
  const { MarkdownContent } = await vite.ssrLoadModule('/markdown-content.tsx')
  const { ResponseSourcesContext } = await vite.ssrLoadModule('/response-presentation.ts')
  const document = setupDocument(t)
  const errors = []
  const root = createRoot(document.body, { onCaughtError: error => errors.push(error) })
  const failure = new Error('模拟来源组件渲染失败')
  const broken = { get sources() { throw failure } }
  const render = (text, streaming) => act(() => root.render(createElement('main', null,
    createElement(MarkdownContent, { text: '# 其他消息' }),
    createElement(ResponseSourcesContext, { value: streaming ? broken : null },
      createElement(MarkdownContent, { text, streaming })))))
  const source = '[资料](https://example.org/ "whycode:source") <em>原文</em>'
  const full = source + '\n\n**补充**'
  try {
    await render(source, true)
    assert.equal(document.querySelector('h1')?.textContent, '其他消息')
    assert.ok(document.body.textContent.endsWith(source))
    assert.equal(document.querySelector('em'), null)
    await render(full, true)
    assert.ok(document.body.textContent.endsWith(full))
    assert.deepEqual(errors, [failure])
    await render(full, false)
    assert.equal(document.querySelector('[role="status"]'), null)
    assert.equal(document.querySelector('[data-streamdown="strong"]')?.textContent, '补充')
  } finally {
    await act(() => root.unmount())
  }
})

test('折叠时可定位到回滚工具，复用批次后仍更新入口、状态和操作', async t => {
  const vite = await startVite(t)
  const { ToolBatchGroup } = await vite.ssrLoadModule('/tool-batch-group.tsx')
  let frame
  const document = setupDocument(t, {
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: callback => { frame = callback; return 1 },
    cancelAnimationFrame: () => { frame = undefined },
  })
  const root = createRoot(document.body)
  const tool = (id, status = 'done') => ({
    kind: 'tool', id, call: { id, name: 'ReadFile', input: { path: id }, status, result: '结果', progress: '' },
  })
  const props = { runtimeId: 'runtime', skills: [], busy: false, projectDir: null }
  let target
  function Fixture({ activity, anchors, pending }) {
    const [expanded, setExpanded] = useState(() => new Set())
    const onToggle = useCallback(id => setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    }), [])
    const navigate = useCheckpointRestoreNavigation({
      runtimeId: props.runtimeId, sectionId: 'work', activity, anchors, expandedIds: expanded,
      onToggle,
      onNavigate: element => { target = element.dataset.checkpointRestore },
    })
    const items = expanded.has('work') ? presentToolBatches(activity, true) : []
    return createElement('section', { ref: navigate.ref },
      createElement('button', { id: 'reveal', onClick: navigate.navigate }, '定位'),
      items.map(item => createElement(ToolBatchGroup, {
        ...props, key: item.id, batch: item.batch, expandedIds: expanded, checkpointRestoreAnchorIds: anchors,
        checkpointRestoreToolUseId: pending, onToggle,
      })))
  }
  const activity = [tool('first'), tool('last')]
  const render = (id, pending = null) => act(() => root.render(createElement(Fixture, {
    activity: [...activity], anchors: new Set([id]), pending,
  })))
  const anchor = () => document.querySelector('[data-checkpoint-restore]')
  try {
    await render('last')
    assert.equal(document.querySelector('.wc-tool-row'), null)
    await act(() => document.querySelector('#reveal').click())
    await act(() => frame())
    assert.equal(target, 'last')
    assert.equal(document.querySelectorAll('.wc-tool-row').length, 2)
    await render('first')
    assert.equal(anchor().dataset.checkpointRestore, 'first')
    await render('first', 'first')
    assert.equal(anchor().querySelector('button').getAttribute('aria-busy'), 'true')
    activity[1] = tool('last', 'error')
    await render('first', 'first')
    assert.equal(document.querySelector('.wc-tool-batch-item:last-child').dataset.error, 'true')
    await act(() => document.querySelector('.wc-tool-batch-item:last-child button').click())
    assert.ok(document.querySelector('.wc-tool-details'))
    await act(() => document.querySelector('.wc-tool-batch-summary').click())
    assert.equal(document.querySelector('.wc-tool-row'), null)
  } finally {
    await act(() => root.unmount())
  }
})
