import { groupSearchFiles, searchFileLabel, type SearchFileResult } from './format-paths.ts'

export const MAX_PAGE_BYTES = 32 * 1024 - 256 // 为续页和未检索说明留出空间。

export function searchPagePrompt(limit: number): string {
  return `按 #、## 等目录标题逐级拼接路径。每页最多 ${limit} 条，过长时提前分页。有后续结果时按页末的 \`offset\` 继续。`
}

export class SearchPage {
  readonly offset: number
  readonly limit: number
  remainingSkip: number
  private readonly files: SearchFileResult[] = []
  private count = 0
  private bytes = 0
  private more = false

  constructor(offset: number, limit: number) {
    this.offset = offset
    this.limit = limit
    this.remainingSkip = offset
  }

  /** 返回 false 时，本条已证实有下一页，不属于本页。 */
  add(path: string, line?: string): boolean {
    if (this.remainingSkip > 0) { this.remainingSkip--; return true }
    const previous = this.files.at(-1)
    const lines = previous?.path === path ? previous.lines : undefined
    // 按完整路径预算。单条的冒号与多条的换行各占一个字节，折叠目录只会缩短结果。
    let bytes = this.count ? 1 : 0
    if (!lines) bytes += Buffer.byteLength(searchFileLabel(path))
    if (line !== undefined) bytes += Buffer.byteLength(line) + (lines ? 0 : 1)
    if (this.count >= this.limit || this.bytes + bytes > MAX_PAGE_BYTES) {
      if (!this.count) throw new Error('单条搜索结果超过 32 KiB，请缩小路径范围')
      this.more = true
      return false
    }
    this.bytes += bytes
    this.count++
    if (line === undefined) this.files.push({ path })
    else if (lines) lines.push(line)
    else this.files.push({ path, lines: [line] })
    return true
  }

  result(empty: string, incomplete?: string) {
    const lines: string[] = []
    for (const row of groupSearchFiles(this.files)) {
      if (typeof row === 'string') { lines.push(row); continue }
      const path = searchFileLabel(row.path)
      if (!row.lines) lines.push(path)
      else if (row.lines.length === 1) lines.push(`${path}:${row.lines[0]}`)
      else lines.push(path, ...row.lines)
    }
    if (!lines.length && !incomplete) lines.push(this.offset ? '（已到结果末尾）' : empty)
    if (this.more) lines.push(`[用 offset=${this.offset + this.count} 继续]`)
    if (incomplete) lines.push(`[${incomplete}]`)
    return { data: lines.join('\n'), isError: false }
  }
}
