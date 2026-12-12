import { promisify } from 'node:util'
import { deflate, inflateSync } from 'node:zlib'
import { truncateVisibleToolOutput } from '../events.ts'
import { SessionCorruptError, sessionEntrySchema, type SessionEntry } from './types.ts'

const MIN_COMPRESS_BYTES = 8 * 1024
const MAX_COMPRESS_BYTES = 16 * 1024 * 1024
const MIN_REFERENCE_CHARS = 256
const MAX_SOURCES = 32
const compress = promisify(deflate)

interface TextSource {
  ref: string
  type: 'text-delta' | 'thinking-delta' | 'tool-end'
  text: string
  toolUseId?: string
}

/** 每行独立压缩，保留 LF 提交边界。小记录和压缩后不省空间的记录直接写 JSON。 */
async function packLine(value: unknown): Promise<string> {
  let json = JSON.stringify(value)
  const size = Buffer.byteLength(json)
  if (size >= MIN_COMPRESS_BYTES && size <= MAX_COMPRESS_BYTES) {
    const compressed = await compress(json, { level: 1, chunkSize: 64 * 1024 })
    // 先计入 Base64 和外层 JSON 的开销，避免为不可压缩的记录再分配一个大字符串。
    if (4 * Math.ceil(compressed.length / 3) + '{"deflate":""}'.length < size) {
      json = JSON.stringify({ deflate: compressed.toString('base64') })
    }
  }
  return json + '\n'
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unpack(value: unknown): unknown {
  if (!isObject(value) || !('deflate' in value)) return value
  const { deflate } = value
  if (typeof deflate !== 'string' || deflate.length > MAX_COMPRESS_BYTES || Object.keys(value).length !== 1) {
    throw new Error('压缩记录格式无效')
  }
  const compressed = Buffer.from(deflate, 'base64')
  if (compressed.toString('base64') !== deflate) throw new Error('压缩记录的 Base64 编码无效')
  // @types/node 24 未区分 info: true 的返回值。每行只允许一个完整的 zlib 流。
  const result: unknown = inflateSync(compressed, {
    info: true, chunkSize: 64 * 1024, maxOutputLength: MAX_COMPRESS_BYTES,
  })
  if (!isObject(result) || !Buffer.isBuffer(result.buffer)
    || !isObject(result.engine) || result.engine.bytesWritten !== compressed.length) {
    throw new Error('压缩记录未被完整读取')
  }
  return JSON.parse(result.buffer.toString('utf8'))
}

/** 模型消息先于可见步骤落盘。只有完全相同的展示文本才能引用本步已提交的正文。 */
export class TranscriptCodec {
  private readonly sources: TextSource[] = []

  committed(entry: SessionEntry): void {
    if (entry.type === 'turn-end' || entry.type === 'snapshot' || entry.type === 'view-events') {
      this.sources.length = 0
    }
    if (entry.type !== 'messages') return
    for (const [i, message] of entry.messages.entries()) {
      if (message.role !== 'assistant' && message.role !== 'tool') continue
      const parts = typeof message.content === 'string'
        ? [{ type: 'text' as const, text: message.content }] : message.content
      for (const [j, part] of parts.entries()) {
        const ref = `${entry.uuid}/${i}/${j}`
        if (part.type === 'text' || part.type === 'reasoning') {
          this.remember({ ref, type: part.type === 'text' ? 'text-delta' : 'thinking-delta', text: part.text })
        } else if (part.type === 'tool-result' && (part.output.type === 'text' || part.output.type === 'error-text')) {
          this.remember({ ref, type: 'tool-end', toolUseId: part.toolCallId, text: truncateVisibleToolOutput(part.output.value) })
        }
      }
    }
  }

  private remember(source: TextSource): void {
    if (source.text.length < MIN_REFERENCE_CHARS) return
    if (this.sources.length === MAX_SOURCES) this.sources.shift()
    this.sources.push(source)
  }

  encodeLine(entry: SessionEntry): Promise<string> {
    if (entry.type !== 'view-events' || !this.sources.length) return packLine(entry)
    const events = entry.events.map(item => {
      if (item.type !== 'core-event') return item
      const { event } = item
      if (event.type !== 'tool-end' && event.type !== 'text-delta' && event.type !== 'thinking-delta') return item
      const field = event.type === 'tool-end' ? 'result' : 'text'
      const text = event.type === 'tool-end' ? event.result : event.text
      const source = this.sources.findLast(s => s.type === event.type && s.text === text
        && (event.type !== 'tool-end' || s.toolUseId === event.toolUseId))
      if (!source) return item
      return { type: item.type, event: { ...event, [field]: undefined, textFrom: source.ref } }
    })
    return packLine({ ...entry, events })
  }

  decode(value: unknown, line: number): SessionEntry {
    try {
      const data = unpack(value)
      if (isObject(data) && data.type === 'view-events' && Array.isArray(data.events)) {
        for (const item of data.events as unknown[]) {
          if (!isObject(item) || item.type !== 'core-event' || !isObject(item.event)) continue
          const event = item.event
          if (!('textFrom' in event)) continue
          const source = this.sources.find(s => s.ref === event.textFrom)
          const field = event.type === 'tool-end' ? 'result' : 'text'
          if (!source || source.type !== event.type || field in event
            || (event.type === 'tool-end' && event.toolUseId !== source.toolUseId)) {
            throw new Error('展示文本引用无效')
          }
          event[field] = source.text
        }
      }
      const entry = sessionEntrySchema.parse(data)
      this.committed(entry)
      return entry
    } catch (cause) {
      throw new SessionCorruptError(`会话记录第 ${line} 行结构无效`, { cause })
    }
  }
}
