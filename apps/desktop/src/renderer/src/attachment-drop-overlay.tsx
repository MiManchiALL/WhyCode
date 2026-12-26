import { createPortal } from 'react-dom'

/** 与对话框放在同一层，便于原生浏览器视图在拖入期间让出位置。 */
export function AttachmentDropOverlay({ children }: { children: string }) {
  return createPortal(
    <div data-attachment-drop="" className="pointer-events-none fixed inset-3 z-[70] flex items-center justify-center rounded-[24px_20px_25px_21px] border-2 border-dashed border-[#8d9a8f] bg-[var(--wc-sage)]/90 text-sm font-medium text-[var(--wc-sage-ink)] shadow-lg backdrop-blur-sm">
      {children}
    </div>,
    document.body,
  )
}
