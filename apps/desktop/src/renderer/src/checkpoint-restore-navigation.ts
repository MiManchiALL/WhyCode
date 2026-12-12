import { useLayoutEffect, useRef } from 'react'
import type { Block } from '../../shared/conversation-state.ts'
import { presentToolBatches } from './conversation-tool-batches.ts'
import type { ConversationScrollAlignment } from './conversation-scroll.ts'

export function useCheckpointRestoreNavigation({
  runtimeId, sectionId, activity, anchors, expandedIds, onToggle, onNavigate,
}: {
  runtimeId: string
  sectionId: string
  activity: readonly Block[]
  anchors: ReadonlySet<string>
  expandedIds: ReadonlySet<string>
  onToggle: (id: string) => void
  onNavigate?: (target: HTMLElement, alignment: ConversationScrollAlignment) => void
}) {
  const ref = useRef<HTMLElement>(null)
  const release = useRef<(() => void) | null>(null)
  const anchor = anchors.size ? activity.find(block => block.kind === 'tool' && anchors.has(block.call.id)) : null
  const toolUseId = anchor?.kind === 'tool' ? anchor.call.id : null
  useLayoutEffect(() => () => { release.current?.(); release.current = null }, [runtimeId, toolUseId])

  const navigate = toolUseId && onNavigate ? () => {
    // 折叠的处理过程只需显示入口，点击定位时再查找所属批次。
    const segment = presentToolBatches(activity, true).find(item => item.kind === 'tool-segment'
      && item.batch.tools.some(block => block.call.id === toolUseId))
    if (segment?.kind !== 'tool-segment') return
    release.current?.()
    for (const id of [sectionId, segment.batch.id]) if (!expandedIds.has(id)) onToggle(id)
    // 展开和工具组封口先完成布局，再复用会话定位，避免使用折叠前的几何位置。
    const frame = window.requestAnimationFrame(() => {
      release.current = null
      const target = Array.from(ref.current?.querySelectorAll<HTMLElement>('[data-checkpoint-restore]') ?? [])
        .find(element => element.dataset.checkpointRestore === toolUseId && !element.closest('[inert]'))
      if (!target) return
      onNavigate(target, 'center')
      target.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true })
      release.current = highlightRestoreTarget(target)
    })
    release.current = () => window.cancelAnimationFrame(frame)
  } : undefined
  return { ref, navigate }
}

function highlightRestoreTarget(target: HTMLElement): () => void {
  const row = target.closest('.wc-tool-row')
  target.dataset.navigationHighlight = 'true'
  const timer = window.setTimeout(clear, 3_000)
  target.addEventListener('pointerleave', clear)
  row?.addEventListener('pointerleave', clear)
  row?.addEventListener('click', clear)
  function clear() {
    window.clearTimeout(timer)
    delete target.dataset.navigationHighlight
    target.removeEventListener('pointerleave', clear)
    row?.removeEventListener('pointerleave', clear)
    row?.removeEventListener('click', clear)
  }
  return clear
}
