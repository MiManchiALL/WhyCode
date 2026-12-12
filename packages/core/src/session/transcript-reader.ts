import { appendFile, open } from 'node:fs/promises'
import { TranscriptCodec } from './transcript-codec.ts'
import { SessionCorruptError, type SessionEntry } from './types.ts'

export async function readTranscript(path: string, options?: { repairTail: boolean }): Promise<SessionEntry[]> {
  const entries: SessionEntry[] = []
  for await (const entry of readTranscriptEntries(path, options?.repairTail)) entries.push(entry)
  if (!entries.length) throw new SessionCorruptError('会话记录为空或完全损坏')
  return entries
}

/** 按 LF 字节切分，跨块的 UTF-8 字符只在整行齐备后解码。U+2028 和 U+2029 都是正文。 */
export async function* readTranscriptEntries(path: string, repairTail = false): AsyncGenerator<SessionEntry> {
  const file = await open(path, 'r')
  try {
    const codec = new TranscriptCodec()
    const parts: Buffer[] = []
    let offset = 0
    let line = 0
    let hasEntries = false
    const stream: AsyncIterable<Buffer> = file.createReadStream({ autoClose: false, highWaterMark: 128 * 1024 })
    for await (const chunk of stream) {
      let start = 0
      let end: number
      while ((end = chunk.indexOf(10, start)) !== -1) {
        line++
        const bytes = chunk.subarray(start, end)
        const record = parts.length ? Buffer.concat([...parts, bytes]) : bytes
        parts.length = 0
        start = end + 1
        offset += record.length + 1
        const text = record.toString('utf8').trim()
        if (!text) continue
        yield codec.decode(parseLine(text, line), line)
        hasEntries = true
      }
      if (start < chunk.length) parts.push(chunk.subarray(start))
    }
    if (!parts.length) return
    const tail = Buffer.concat(parts).toString('utf8').trim()
    if (tail) {
      const value = parseLine(tail, line + 1, repairTail && hasEntries)
      if (value === undefined) {
        const writer = await open(path, 'r+')
        try {
          await writer.truncate(offset)
          await writer.sync()
        } finally {
          await writer.close()
        }
        return
      }
      yield codec.decode(value, line + 1)
      hasEntries = true
    }
    if (repairTail && hasEntries) await appendFile(path, '\n', { flush: true })
  } finally {
    await file.close()
  }
}

/** 只有缺少 LF 且 JSON 未写完的末行可以丢弃。解压和 schema 错误必须上报。 */
function parseLine(text: string, line: number, allowPartial = false): unknown {
  try {
    return JSON.parse(text)
  } catch (cause) {
    if (allowPartial) return undefined
    throw new SessionCorruptError(`会话记录第 ${line} 行损坏`, { cause })
  }
}
