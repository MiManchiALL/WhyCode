import { useLayoutEffect, useRef } from 'react'
import { BROWSER_VIEWPORT } from '../../shared/browser-agent.ts'
import type { BrowserPopupLayout } from '../../shared/browser.ts'
import { useConversationFeedback } from './conversation-feedback.tsx'

interface Props {
  id: string; active: boolean; agent: boolean; stage: HTMLElement | null
}

/** 原生视图始终在 DOM 之上。弹层出现时暂存一帧，把真实子页移回后台。 */
export function BrowserPopup({ id, active, agent, stage }: Props) {
  const element = useRef<HTMLDivElement>(null)
  const feedback = useConversationFeedback()
  useLayoutEffect(() => {
    const surface = element.current
    if (!active || !stage || !surface) return
    const send = (bounds: BrowserPopupLayout | null) => {
      void window.whycode.browserCommand(id, { type: 'layout', bounds }).catch(error => feedback('error', String(error)))
    }
    let previous = ''
    let preview: string | undefined
    let pending: Promise<Uint8Array<ArrayBuffer> | null> | undefined
    const clear = () => {
      pending = undefined
      if (preview) {
        surface.style.backgroundImage = ''
        URL.revokeObjectURL(preview)
        preview = undefined
      }
    }
    // 原生视图使用窗口逻辑像素。显示器 DPI 已由 Electron 处理，只换算主界面缩放。
    let zoom: number
    const toDip = (value: number) => Math.max(0, Math.round(value * zoom))
    const measure = () => {
      const rect = stage.getBoundingClientRect()
      const x = toDip(rect.left), y = toDip(rect.top)
      // 普通页按两端对齐，避免小数宽度重复取整。Agent 页需从裁剪范围扣除滚动条。
      const width = agent ? Math.min(toDip(stage.clientWidth), BROWSER_VIEWPORT.width) : toDip(rect.right) - x
      const height = agent ? toDip(stage.clientHeight) : toDip(rect.bottom) - y
      const covered = !!document.querySelector(
        'body > :is([data-radix-popper-content-wrapper], [role="dialog"], [role="alertdialog"], .wc-dialog-overlay, [data-attachment-drop])',
      )
      const bounds = width && height ? {
        x, y, width, height, covered,
        contentWidth: agent ? BROWSER_VIEWPORT.width : width,
        contentHeight: agent ? Math.max(BROWSER_VIEWPORT.height, height) : height,
        scrollLeft: toDip(stage.scrollLeft), scrollTop: toDip(stage.scrollTop),
      } : null
      const key = JSON.stringify(bounds)
      if (key === previous) return
      previous = key
      if (!covered) clear()
      else if (!pending && !preview) {
        const request = pending = window.whycode.browserPopupPreview(id)
        void request.then(bytes => {
          if (!bytes || request !== pending) return
          preview = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
          surface.style.backgroundImage = `url(${preview})`
        }, error => { if (request === pending) feedback('error', String(error)) })
      }
      send(bounds)
    }
    const resize = () => {
      zoom = window.whycode.getBrowserHostZoom()
      // Agent 的网页视口固定，滚动范围在主界面中按相反比例占位。
      surface.style.width = agent ? `${BROWSER_VIEWPORT.width / zoom}px` : '100%'
      surface.style.minHeight = agent ? `${BROWSER_VIEWPORT.height / zoom}px` : '0'
      measure()
    }
    resize()
    const size = new ResizeObserver(measure)
    size.observe(stage)
    const layers = new MutationObserver(measure)
    layers.observe(document.body, { childList: true })
    const slot = surface.closest('[data-browser-slot]')
    if (slot) layers.observe(slot, { attributes: true, attributeFilter: ['style'] })
    stage.addEventListener('scroll', measure)
    window.addEventListener('resize', resize)
    return () => {
      size.disconnect(); layers.disconnect(); stage.removeEventListener('scroll', measure)
      window.removeEventListener('resize', resize)
      clear(); send(null)
    }
  }, [id, active, agent, stage, feedback])
  return <div ref={element} aria-label="网页内容" className="min-h-0 flex-1 bg-size-[100%_100%] bg-no-repeat" />
}
