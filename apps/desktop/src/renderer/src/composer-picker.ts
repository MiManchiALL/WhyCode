import type { Dispatch, SetStateAction } from 'react'

export function findServerTrigger(text: string, cursor: number | null) {
  if (!cursor) return null
  const start = text.lastIndexOf('@', cursor - 1)
  // 中文可以紧接 @，邮箱、user@host、路径和连续 @ 保持普通文字。
  if (start < 0 || (start > 0 && /[\w@+.%/\\-]/u.test(text[start - 1]!))) return null
  const query = text.slice(start + 1, cursor)
  return /[\s/\\]/u.test(query) ? null : { start, query: query.toLocaleLowerCase() }
}

export function handlePickerKey<T>(event: KeyboardEvent, options: {
  items: readonly T[]
  disabled?: (item: T) => boolean
  activeIndex: number
  setActiveIndex: Dispatch<SetStateAction<number>>
  select: (item: T) => void
  close: () => void
  tab?: boolean
}): boolean {
  if (event.isComposing) return false
  if (event.key === 'Escape') {
    event.preventDefault()
    options.close()
    return true
  }
  const move = event.key === 'ArrowDown' || event.key === 'ArrowUp'
  const accept = (event.key === 'Enter' || (options.tab && event.key === 'Tab')) && !event.shiftKey && !event.ctrlKey
  if (!move && !accept) return false
  const selectable = options.items.flatMap((item, index) => options.disabled?.(item) ? [] : [index])
  if (!selectable.length) return false
  event.preventDefault()
  if (move) {
    const delta = event.key === 'ArrowDown' ? 1 : -1
    options.setActiveIndex(current => {
      const position = selectable.indexOf(current)
      const origin = position >= 0 ? position : (delta > 0 ? -1 : 0)
      return selectable[(origin + delta + selectable.length) % selectable.length]!
    })
  } else {
    const index = selectable.includes(options.activeIndex) ? options.activeIndex : selectable[0]!
    options.select(options.items[index]!)
  }
  return true
}
