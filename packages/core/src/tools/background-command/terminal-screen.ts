import headless, { type IBuffer, type Terminal } from '@xterm/headless'
import { COMMAND_TERMINAL_SIZE } from './constants.ts'
import { terminalText, type ScreenPreview } from './terminal-output.ts'

interface Frame {
  from: number
  to: number
  alternate: boolean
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
  if (buffer.type === 'alternate') {
    for (let i = 0; i < lines.length; i++) lines[i] = lines[i]!.trimEnd()
  }
  while (lines.length && !lines.at(-1)!.trim()) lines.pop()
  return lines
}

function matchesScreen(text: string, screen: string) {
  return text.replace(/\s/g, '') === screen.replace(/\s/g, '')
}

// ConPTY 可以用横向定位代替空格。普通首屏只有正文和换行完全对上时才按列还原。
function initialColumns(frame: Frame, bytes: Buffer): ScreenPreview | undefined {
  const text = bytes.toString('utf8').replace(/\r+\n/g, '\n')
  const content = text.trimEnd()
  const screen = frame.lines.join('\n').trimEnd()
  if (screen.length > content.length && screen.replaceAll(' ', '') === content.replaceAll(' ', '')) {
    return { text: screen + text.slice(content.length), restored: true }
  }
}

function previewLines(frame: Frame, text: string) {
  const screen = frame.lines.join('\n')
  if (matchesScreen(text, screen)) {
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
  return formatScreen(previous.lines, earlier)
}

// 备用屏幕会把整段内容移到别的行。每条已有行只能抵消一次，保留同屏的同名条目。
function addedRows(before: string[], after: string[]) {
  const remaining = new Map<string, number>()
  for (const line of before) remaining.set(line, (remaining.get(line) ?? 0) + 1)
  return after.filter(line => {
    const count = remaining.get(line)
    if (!count) return true
    remaining.set(line, count - 1)
    return false
  })
}

// 同一帧内回车后直接覆写的提示只存在于日志。相邻的相同刷新只在同一行内合并。
function overwrittenRows(text: string) {
  const rows: string[] = []
  for (const line of text.split('\n')) {
    const writes = line.split(/\r+/).filter(Boolean)
    for (let i = 1; i < writes.length; i++) {
      if (writes[i - 1] !== writes[i]) rows.push(writes[i - 1]!)
    }
  }
  return rows
}

function renderAlternate(frames: Frame[], before: string[], bytes: Buffer, offset: number) {
  const final = frames.at(-1)!.lines
  const current = addedRows(before, final)
  const retained = [...before, ...current]
  const earlier: string[] = []
  let previous: string[] = []
  for (const frame of frames) {
    const text = bytes.toString('utf8', frame.from - offset, frame.to - offset)
    const transient = addedRows(retained, [...overwrittenRows(text), ...frame.lines])
    // 进度动画常只覆写一个字符。只保留本段完整写出、后来被覆盖的提示。
    const written = text.replace(/\s/g, '')
    for (const line of addedRows(previous, transient)) {
      if (!line || !written.includes(line.replace(/\s/g, ''))) continue
      const row = frame.lines.indexOf(line)
      if (row >= 0 && row === frame.lines.lastIndexOf(line) && final[row]?.startsWith(line)) continue
      earlier.push(line)
    }
    previous = transient
  }
  return formatScreen(current, earlier) || '（终端画面无新增内容）'
}

function formatScreen(lines: string[], earlier: string[]) {
  const screen = lines.join('\n')
  if (!screen.trim()) return earlier.join('\n')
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
  private start: number | undefined = 0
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
        this.retain(this.frame(boundary))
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
    const buffer = this.terminal!.buffer.active
    const lines = screenLines(buffer)
    if (!lines.length) return
    const size = lines.reduce((bytes, line) => bytes + Buffer.byteLength(line) + 1, 0)
    return { from: this.start, to, alternate: buffer.type === 'alternate', lines, size }
  }

  private retain(frame: Frame | undefined): void {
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
    this.retain(this.frame(this.bytes))
    this.terminal!.dispose()
    this.terminal = undefined
  }

  async preview(bytes: Buffer, offset: number): Promise<ScreenPreview | undefined> {
    await this.rendered
    const end = offset + bytes.length
    const current = this.terminal && !this.queued && this.bytes === end ? this.frame(end) : undefined
    // 下一次可能只移动光标改一个字，并不回到屏首。先保留该游标对应的画面，再读取淘汰后的缓存。
    if (current?.alternate) {
      this.retain(current)
      this.start = end
    }
    const frames = this.frames.filter(frame => frame.from >= offset && frame.to <= end)
    if (current && !current.alternate && current.from >= offset) frames.push(current)
    const initial = frames[0]
    if (offset === 0 && initial?.from === 0 && initial.to === end && !initial.alternate) {
      return initialColumns(initial, bytes)
    }
    let result = ''
    let restored = false
    let position = offset
    for (let i = 0; i < frames.length;) {
      const first = i++
      const frame = frames[first]!
      while (i < frames.length && frames[i]!.from === frames[i - 1]!.to && frames[i]!.alternate === frame.alternate) i++
      const group = frames.slice(first, i)
      const before = frame.alternate ? this.frames.findLast(item => item.to === frame.from && item.alternate)?.lines : undefined
      // 从普通终端进入备用屏幕时没有上次的画面，先确认首屏文字都在本次窗口内。
      const useScreen = frame.alternate && (before !== undefined || offset === 0
        || matchesScreen(bytes.toString('utf8', frame.from - offset, frame.to - offset), frame.lines.join('\n')))
      const preview = useScreen
        ? renderAlternate(group, before ?? [], bytes, offset)
        : renderFrames(group, bytes, offset)
      if (!preview) continue
      restored ||= useScreen
      const from = frame.from
      const to = frames[i - 1]!.to
      result += bytes.toString('utf8', position - offset, from - offset)
      if (result && !result.endsWith('\n')) result += '\n'
      result += preview
      if (to < end && bytes[to - offset] !== 10 && bytes[to - offset] !== 13) result += '\n'
      position = to
    }
    if (position > offset) return { text: result + bytes.toString('utf8', position - offset), restored }
  }
}
