import headless, { type IBuffer, type Terminal } from '@xterm/headless'
import { COMMAND_TERMINAL_SIZE } from './constants.ts'
import { terminalText } from './terminal-output.ts'

interface Frame {
  from: number
  to: number
  lines: string[]
  size: number
}

// 只为最近的完整重绘保留屏幕。其余范围始终可以按原字节位置读日志。
const HISTORY_BYTES = 64 * 1024
const MAX_FRAMES = 128
const MAX_QUEUED_CHARS = 64 * 1024

function screenLines(buffer: IBuffer): string[] {
  const lines: string[] = []
  for (let row = buffer.baseY; row < buffer.length; row++) {
    const line = buffer.getLine(row)!
    const text = line.translateToString(true)
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text
    else lines.push(text)
  }
  while (lines.length && !lines.at(-1)!.trim()) lines.pop()
  return lines
}

function previewLines(frame: Frame, text: string) {
  const screen = frame.lines.join('\n')
  if (text.replace(/\s/g, '') === screen.replace(/\s/g, '')) {
    return { lines: frame.lines, visibleRows: frame.lines }
  }
  // 局部刷新只展示本段日志。回车前的提示可能已被擦除，用最后写入的文字定位。
  const lines = text.split(/\r?\n/, COMMAND_TERMINAL_SIZE.rows + 1)
  const visibleRows = lines.map((line, row) => {
    const lastWrite = line.slice(line.lastIndexOf('\r') + 1)
    const visible = frame.lines[row]
    if (!lastWrite.trim() || !visible?.includes(lastWrite)) return
    if (screen.indexOf(lastWrite) === screen.lastIndexOf(lastWrite)) return visible
  })
  return { lines, visibleRows }
}

/** 只合并相邻画面中能定位到同一行的重复内容。 */
function renderFrames(frames: Frame[], bytes: Buffer, offset: number): string | undefined {
  const earlier: string[] = []
  let repeated = false
  let previous: ReturnType<typeof previewLines> | undefined
  for (const frame of frames) {
    const text = bytes.toString('utf8', frame.from - offset, frame.to - offset)
    const current = previewLines(frame, text)
    if (current.lines.length > COMMAND_TERMINAL_SIZE.rows) return
    if (previous) {
      for (const [row, line] of previous.lines.entries()) {
        if (!line.trim()) continue
        const visible = current.visibleRows[row]
        if (line === current.lines[row] && visible && visible === previous.visibleRows[row]) repeated = true
        else earlier.push(line)
      }
    }
    previous = current
  }
  if (!repeated || !previous) return
  const screen = previous.lines.join('\n')
  return earlier.length ? `（重绘前）\n${earlier.join('\n')}\n（终端画面）\n${screen}` : screen
}

/** 一个 PTY 对应一个无界面终端。屏幕只参与预览，日志和读取游标都使用清洗后的原文。 */
export class TerminalScreen {
  private terminal?: Terminal = new headless.Terminal({
    ...COMMAND_TERMINAL_SIZE, allowProposedApi: true, scrollback: 0, logLevel: 'off',
  })
  private readonly clean = terminalText()
  private readonly frames: Frame[] = []
  private retainedBytes = 0
  private start?: number
  private bytes = 0
  private queued = 0
  private rendered?: Promise<void>

  constructor() {
    // 发生滚屏后，当前画面已容纳不下这段输出，整段交由日志展示。
    this.terminal!.onScroll(() => { this.start = undefined })
  }

  async write(raw: string): Promise<string> {
    const terminal = this.terminal!
    let index = 0
    const marks: { index: number; length: number }[] = []
    const text = this.clean(raw, (at, length) => marks.push({ index: at, length }))
    let offset = this.bytes
    let previous = 0
    for (const mark of marks) {
      offset += Buffer.byteLength(text.slice(previous, mark.length))
      previous = mark.length
      const boundary = offset
      // CSI 可以跨块。把最后一个字符交给下一段，确保在清屏或移动光标之前读屏。
      terminal.write(raw.slice(index, mark.index), () => {
        this.finishFrame(boundary)
        this.start = boundary
      })
      index = mark.index
    }
    this.bytes = offset + Buffer.byteLength(text.slice(previous))
    // xterm 按事件循环批量解析。小块不逐个等待定时器，读屏、关闭和到达背压上限时才等待。
    const size = raw.length
    this.queued += size
    this.rendered = new Promise<void>(resolve => terminal.write(raw.slice(index), () => {
      this.queued -= size
      resolve()
    }))
    if (this.queued >= MAX_QUEUED_CHARS) await this.rendered
    return text
  }

  private frame(to: number): Frame | undefined {
    if (this.start === undefined || this.start >= to || to - this.start > HISTORY_BYTES) return
    const lines = screenLines(this.terminal!.buffer.active)
    if (!lines.length) return
    const size = lines.reduce((bytes, line) => bytes + Buffer.byteLength(line) + 1, 0)
    return { from: this.start, to, lines, size }
  }

  private finishFrame(to: number): void {
    const frame = this.frame(to)
    if (!frame) return
    this.frames.push(frame)
    // 光标回到左上角后可能只改一个字符，仍需计入整个画面的大小。
    this.retainedBytes += frame.size
    while (this.frames.length > MAX_FRAMES || this.retainedBytes > HISTORY_BYTES) {
      this.retainedBytes -= this.frames.shift()!.size
    }
  }

  async dispose(): Promise<void> {
    await this.rendered
    this.finishFrame(this.bytes)
    this.terminal!.dispose()
    this.terminal = undefined
  }

  async preview(bytes: Buffer, offset: number): Promise<string | undefined> {
    await this.rendered
    const end = offset + bytes.length
    const frames = this.frames.filter(frame => frame.from >= offset && frame.to <= end)
    if (this.terminal && !this.queued && this.bytes === end) {
      const current = this.frame(end)
      if (current && current.from >= offset) frames.push(current)
    }
    if (frames.length < 2) return
    let result = ''
    let position = offset
    for (let i = 0; i < frames.length;) {
      const first = i++
      while (i < frames.length && frames[i]!.from === frames[i - 1]!.to) i++
      if (i - first < 2) continue
      const preview = renderFrames(frames.slice(first, i), bytes, offset)
      if (!preview) continue
      const from = frames[first]!.from
      const to = frames[i - 1]!.to
      result += bytes.toString('utf8', position - offset, from - offset)
      if (result && !result.endsWith('\n')) result += '\n'
      result += preview
      if (to < end && bytes[to - offset] !== 10 && bytes[to - offset] !== 13) result += '\n'
      position = to
    }
    if (position > offset) return result + bytes.toString('utf8', position - offset)
  }
}
