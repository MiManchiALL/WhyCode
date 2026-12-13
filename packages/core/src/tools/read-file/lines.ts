import type { Readable } from 'node:stream'
import { StringDecoder } from 'node:string_decoder'

/** 保留开头的短块直到探测完前 512 字节，即使只请求一行也不会漏掉 NUL。 */
async function* decodeText(stream: Readable): AsyncGenerator<string | null> {
  const decoder = new StringDecoder('utf8')
  let remaining = 512
  let prefix = ''
  for await (const bytes of stream) {
    if (remaining > 0) {
      if (bytes.subarray(0, remaining).includes(0)) { yield null; return }
      remaining -= bytes.length
      prefix += decoder.write(bytes)
      if (remaining > 0) continue
      yield prefix
      prefix = ''
    } else yield decoder.write(bytes)
  }
  yield prefix + decoder.end()
}

/** 同一逻辑行可随 UTF-8 解码流分多段交付，读取方无需等待超长行结束。 */
export async function* lineParts(source: Readable | string, offset: number): AsyncGenerator<{ number: number; text: string } | null> {
  // 远端窗口已从目标行开始，流式读取仅为目标行及之后的内容生成片段。
  const positioned = typeof source === 'string'
  let number = positioned ? offset : 1
  let lastLine = 0
  let skipLf = false
  for await (const text of positioned ? [source] : decodeText(source)) {
    if (text === null) { yield null; return }
    if (text.length === 0) continue
    let start = skipLf && text.startsWith('\n') ? 1 : 0
    skipLf = text.endsWith('\r')
    const breaks = /\r\n?|\n/gu
    breaks.lastIndex = start
    let match: RegExpExecArray | null
    while ((match = breaks.exec(text)) !== null) {
      lastLine = number
      if (number >= offset) yield { number, text: text.slice(start, match.index) }
      number++
      start = breaks.lastIndex
    }
    if (start < text.length) {
      lastLine = number
      if (number >= offset) yield { number, text: text.slice(start) }
    }
  }
  // 越过 EOF 时仍报告准确行数，末尾的换行符不产生额外空行。
  if (lastLine && lastLine < offset) yield { number: lastLine, text: '' }
}
