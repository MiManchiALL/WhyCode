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
    const measure = () => {
      const rect = stage.getBoundingClientRect()
      const width = Math.min(stage.clientWidth, surface.offsetWidth), height = Math.min(stage.clientHeight, surface.offsetHeight)
      const covered = !!document.querySelector('body > [data-radix-popper-content-wrapper], body > [role="dialog"], body > [role="alertdialog"], body > .wc-dialog-overlay')
      const bounds = width && height ? {
        x: Math.max(0, Math.round(rect.left)), y: Math.max(0, Math.round(rect.top)), width, height, covered,
        contentWidth: surface.offsetWidth, contentHeight: surface.offsetHeight,
        scrollLeft: Math.max(0, Math.round(stage.scrollLeft)), scrollTop: Math.max(0, Math.round(stage.scrollTop)),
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
    const size = new ResizeObserver(measure)
    size.observe(stage); size.observe(surface)
    const layers = new MutationObserver(measure)
    layers.observe(document.body, { childList: true })
    const slot = surface.closest('[data-browser-slot]')
    if (slot) layers.observe(slot, { attributes: true, attributeFilter: ['style'] })
    stage.addEventListener('scroll', measure)
    measure()
    return () => {
      size.disconnect(); layers.disconnect(); stage.removeEventListener('scroll', measure)
      clear(); send(null)
    }
  }, [id, active, stage, feedback])
  return <div ref={element} aria-label="网页内容" className="absolute inset-y-0 left-0 bg-size-[100%_100%] bg-no-repeat"
    style={{ width: agent ? BROWSER_VIEWPORT.width : '100%' }} />
}
