import { useCallback, useRef, useState, type DragEvent } from 'react'

export function useAttachmentDropTarget(allowed: boolean, onFiles: (files: readonly File[], directories: ReadonlySet<File>) => void) {
  const [active, setActive] = useState(false)
  const depth = useRef(0)

  const reset = useCallback(() => {
    depth.current = 0
    setActive(false)
  }, [])

  const onDragEnter = useCallback((event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event.dataTransfer)) return
    event.preventDefault()
    depth.current++
    setActive(true)
  }, [])

  const onDragOver = useCallback((event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event.dataTransfer)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = allowed
      ? 'copy'
      : 'none'
  }, [allowed])

  const onDragLeave = useCallback((event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event.dataTransfer)) return
    event.preventDefault()
    depth.current = Math.max(0, depth.current - 1)
    if (depth.current === 0) reset()
  }, [reset])

  const onDrop = useCallback((event: DragEvent<HTMLElement>) => {
    if (!isFileDrag(event.dataTransfer)) return
    event.preventDefault()
    const { files, directories } = collectDroppedFiles(event.dataTransfer)
    reset()
    if (files.length) onFiles(files, directories)
  }, [onFiles, reset])

  return {
    active,
    handlers: { onDragEnter, onDragOver, onDragLeave, onDrop, onDragEnd: reset },
  }
}

export function classifyAttachmentFiles(files: readonly File[], directories?: ReadonlySet<File>): {
  images: File[]
  pdfs: File[]
  files: File[]
} {
  const result: { images: File[]; pdfs: File[]; files: File[] } = {
    images: [], pdfs: [], files: [],
  }
  for (const file of files) {
    if (directories?.has(file)) {
      result.files.push(file)
    } else if (file.type.toLowerCase() === 'application/pdf' || /\.pdf$/i.test(file.name)) {
      result.pdfs.push(file)
    } else if (
      ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'].includes(file.type.toLowerCase())
      || /\.(?:png|jpe?g|webp)$/i.test(file.name)
    ) {
      result.images.push(file)
    } else {
      result.files.push(file)
    }
  }
  return result
}

export function isFileDrag(dataTransfer: Pick<DataTransfer, 'types'>): boolean {
  return Array.from(dataTransfer.types).includes('Files')
}

export function collectDroppedFiles(
  dataTransfer: Pick<DataTransfer, 'files' | 'items'>,
) {
  const files = Array.from(dataTransfer.files)
  const directories = new Set<File>()
  const items = Array.from(dataTransfer.items).filter(item => item.kind === 'file')
  files.forEach((file, index) => {
    if (items[index]?.webkitGetAsEntry()?.isDirectory) directories.add(file)
  })
  return { files, directories }
}
