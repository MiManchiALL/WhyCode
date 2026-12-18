import headless, { type IBuffer, type Terminal } from '@xterm/headless'
import { diffArrays } from 'diff'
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

/** 只比较相邻画面。已被覆盖的提示仍可见，同一屏内的重复行照常保留。 */
function renderFrames(frames: Frame[], bytes: Buffer, offset: number): string | undefined {
  const earlier: string[] = []
  let repeated = false
  let previous: string[] = []
  for (const frame of frames) {
    const text = bytes.toString('utf8', frame.from - offset, frame.to - offset)
    // 局部刷新会留下上一屏的行，也可能在一屏内擦掉提示。正文不同就只比较该段日志。
    const lines = text.replace(/\s/g, '') === frame.lines.join('').replace(/\s/g, '')
      ? frame.lines
      : text.split(/\r?\n/, COMMAND_TERMINAL_SIZE.rows + 1)
    if (lines.length > COMMAND_TERMINAL_SIZE.rows) return
    for (const change of diffArrays(previous, lines)) {
      if (change.removed) earlier.push(...change.value.filter(line => line.trim()))
      else if (!change.added && change.value.some(line => line.trim())) repeated = true
    }
    previous = lines
  }
  if (!repeated) return
  const screen = previous.join('\n')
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
