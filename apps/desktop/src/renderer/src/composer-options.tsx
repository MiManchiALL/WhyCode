import { useLayoutEffect, useRef, type ReactNode } from 'react'

export function ComposerOptions({ id, label, activeIndex, children }: {
  id: string
  label: string
  activeIndex: number
  children: ReactNode
}) {
  const listRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const list = listRef.current
    const active = list?.querySelector<HTMLElement>(`[data-menu-index="${activeIndex}"]`)
    if (!list || !active) return
    // 只移动选项列表，避免 scrollIntoView 连带滚动输入框和会话外壳。
    const bounds = list.getBoundingClientRect()
    const item = active.getBoundingClientRect()
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom
  }, [activeIndex, children])
  return <div ref={listRef} id={id} role="listbox" aria-label={label} className="wc-slash-options wc-scrollbar">
    {children}
  </div>
}

export function ComposerOption({ id, index, activeIndex, disabled, title, onActivate, onSelect, children }: {
  id: string
  index: number
  activeIndex: number
  disabled?: boolean
  title: string
  onActivate: (index: number) => void
  onSelect: () => void
  children: ReactNode
}) {
  return <button
    id={`${id}-${index}`}
    data-menu-index={index}
    type="button"
    role="option"
    tabIndex={-1}
    aria-selected={index === activeIndex}
    disabled={disabled}
    title={title}
    className="wc-slash-option"
    onPointerMove={event => {
      if (!disabled && event.pointerType !== 'touch' && (event.movementX || event.movementY)) onActivate(index)
    }}
    onMouseDown={event => event.preventDefault()}
    onClick={onSelect}
  >{children}</button>
}
