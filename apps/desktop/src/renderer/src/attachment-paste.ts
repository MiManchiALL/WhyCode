interface ClipboardItemLike {
  kind: string
  getAsFile(): File | null
}

export function collectPastedFiles(data: { items: ArrayLike<ClipboardItemLike>; files: ArrayLike<File> }): File[] {
  const files = Array.from(data.items).flatMap(item => {
    const file = item.kind === 'file' ? item.getAsFile() : null
    return file ? [file] : []
  })
  return files.length ? files : Array.from(data.files)
}
