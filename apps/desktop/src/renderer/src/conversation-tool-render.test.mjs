import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseHTML } from 'linkedom'
import { act, createElement, useCallback, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'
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
  const items = ['bash', 'powershell', 'sh'].map(shell => ({
    toolCallId: shell, toolName: 'RunCommand', input: { command, shell }, reason: '需要确认',
  }))
  const render = approval => renderToStaticMarkup(createElement(ApprovalCard, { approval, onRespond() {} }))
  const single = render(items[0])
  assert.match(single, /请求执行：RunCommand · Bash/)
  assert.match(single, /echo &quot;\$HOME&quot;/)
  assert.match(render({ items }), /RunCommand · Bash.*RunCommand · PowerShell.*RunCommand · sh/s)
  assert.doesNotMatch(render({ ...items[0], toolName: 'Other' }), /Bash/)
})

test('折叠时可定位到回滚工具，复用批次后仍更新入口、状态和操作', async t => {
  const vite = await startVite(t)
  const { ToolBatchGroup } = await vite.ssrLoadModule('/tool-batch-group.tsx')
  const { window, document } = parseHTML('<html><body></body></html>')
  let frame
  const globals = {
    window, document, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: callback => { frame = callback; return 1 },
    cancelAnimationFrame: () => { frame = undefined },
  }
  for (const [key, value] of Object.entries(globals)) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    })
  }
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
