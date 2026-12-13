export interface SearchFileResult {
  path: string
  lines?: string[]
}

/** 只折叠本页连续文件的路径，正文和计数不参与目录识别或长度比较。 */
export function groupSearchFiles(files: SearchFileResult[]): SearchFileResult[] {
  if (files.length < 3) return files
  const grouped: SearchFileResult[] = []
  function group(start: number, end: number, base: number, depth: number, heading: string) {
    let insideChild = false
    for (let i = start; i < end;) {
      const file = files[i]!
      const path = file.path
      const slash = path.indexOf('/', base)
      const prefix = slash < 0 ? '' : path.slice(0, slash + 1)
      let next = i + 1
      let shared = path.lastIndexOf('/') + 1
      while (prefix && next < end && files[next]!.path.startsWith(prefix)) {
        const neighbor = files[next++]!.path
        let same = prefix.length
        while (same < shared && path[same] === neighbor[same]) same++
        shared = path.lastIndexOf('/', same - 1) + 1
      }
      if (next - i > 1) {
        const title = '#'.repeat(depth + 1) + ' ' + path.slice(base, shared)
        grouped.push({ path: title })
        group(i, next, shared, depth + 1, title)
        insideChild = true
      } else {
        if (insideChild) grouped.push({ path: heading })
        grouped.push(base ? { ...file, path: path.slice(base) } : file)
        insideChild = false
      }
      i = next
    }
  }
  group(0, files.length, 0, 0, '# ./')
  const bytes = (rows: SearchFileResult[]) => rows.reduce((total, row) => total + Buffer.byteLength(row.path) + 1, 0)
  // 仅省几个字符时，完整路径更容易直接使用。
  return bytes(grouped) <= bytes(files) * 0.9 ? grouped : files
}
