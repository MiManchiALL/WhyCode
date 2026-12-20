import headless, { type IBuffer, type Terminal } from '@xterm/headless'
import { COMMAND_TERMINAL_SIZE, DEFAULT_READ_BYTES } from './constants.ts'
import { terminalText, type ScreenPreview } from './terminal-output.ts'

const MAX_QUEUED_CHARS = 64 * 1024

// 自动折行的两段可能分处滚动区和当前屏幕，只有逻辑行结尾才去掉填充并换行。
function renderedLine(buffer: IBuffer, row: number) {
  const line = buffer.getLine(row)!
  const next = buffer.getLine(row + 1)
  if (!next?.isWrapped) return line.translateToString(true).trimEnd() + '\n'
  const lastColumn = line.length - 1
  // 双列字符放不下时，xterm 留一个空单元再换行。实际输入的空格有字符码。
  const last = line.getCell(lastColumn)
  const gap = next.getCell(0)?.getWidth() === 2 && last?.getWidth() === 1 && last.getCode() === 0
  return line.translateToString(false, 0, gap ? lastColumn : line.length)
}

function visibleScreen(buffer: IBuffer) {
  let text = ''
  for (let row = buffer.baseY; row < buffer.length; row++) text += renderedLine(buffer, row)
  return { text: text.trimEnd(), alternate: buffer.type === 'alternate' }
}

/** 只从 xterm 取刚滚出的那一行。完整历史和翻页始终由磁盘日志负责。 */
export class TerminalScreen {
  private terminal?: Terminal = new headless.Terminal({
    ...COMMAND_TERMINAL_SIZE, allowProposedApi: true, scrollback: 1, logLevel: 'off',
  })
  readonly decode = terminalText()
  private last = { text: '', alternate: false }
  private queued = 0
  private rendered?: Promise<void>
  private revision = 0
  private lastRedraw = { end: -1, revision: 0 }
  private erased = false
  private scrolled = false
  private lastScrollEnd = -1
  private history?: Buffer
  private historyBytes = 0

  constructor() {
    const terminal = this.terminal!
    terminal.onScroll(() => {
      const buffer = terminal.buffer.active
      if (buffer.type !== 'normal' || !buffer.baseY) return
      this.scrolled = true
      if (this.historyBytes > DEFAULT_READ_BYTES) return
      const line = renderedLine(buffer, buffer.baseY - 1)
      const start = this.historyBytes
      this.historyBytes += Buffer.byteLength(line)
      if (this.historyBytes > DEFAULT_READ_BYTES) {
        this.history = undefined
        return
      }
      this.history ??= Buffer.alloc(DEFAULT_READ_BYTES)
      this.history.write(line, start)
    })
    const resetHistory = () => {
      this.history = undefined
      this.historyBytes = 0
      this.scrolled = false
      this.lastScrollEnd = -1
    }
    terminal.buffer.onBufferChange(resetHistory)
    terminal.parser.registerCsiHandler({ final: 'J' }, ([mode]) => {
      const buffer = terminal.buffer.active
      if (mode === 2 || mode === 3 || (mode === 0 && !buffer.cursorX && !buffer.cursorY)) resetHistory()
      return false
    })
    // 普通命令也常清理行尾。交给 xterm 执行前先看擦除区域是否真的有文字。
    terminal.parser.registerCsiHandler({ final: 'K' }, ([mode]) => {
      const buffer = terminal.buffer.active
      const line = buffer.getLine(buffer.baseY + buffer.cursorY)
      const from = mode === 0 ? buffer.cursorX : 0
      const to = mode === 1 ? buffer.cursorX + 1 : undefined
      if (line?.translateToString(true, from, to).trim()) this.erased = true
      return false
    })
  }

  get closed() { return !this.terminal }
  get currentRevision() { return this.revision }

  async usesScreen(offset: number): Promise<boolean> {
    await this.rendered
    const alternate = this.terminal ? this.terminal.buffer.active.type === 'alternate' : this.last.alternate
    return alternate || (this.lastRedraw.end > offset && this.lastScrollEnd <= offset)
  }

  write(raw: string, redrawn: boolean, end: number): Promise<void> | undefined {
    const revision = ++this.revision
    const size = raw.length
    this.queued += size
    this.rendered = new Promise<void>(resolve => this.terminal!.write(raw, () => {
      if (redrawn || this.erased) this.lastRedraw = { end, revision }
      if (this.scrolled) this.lastScrollEnd = end
      this.scrolled = false
      this.erased = false
      this.queued -= size
      resolve()
    }))
    // xterm 异步批量解析，小块写入不逐个等待定时器。
    if (this.queued >= MAX_QUEUED_CHARS) return this.rendered
  }

  async dispose(): Promise<void> {
    await this.rendered
    this.last = visibleScreen(this.terminal!.buffer.active)
    this.terminal!.dispose()
    this.terminal = undefined
  }

  async snapshot(offset: number, maxBytes: number, sinceRevision?: number): Promise<ScreenPreview | undefined> {
    const terminal = this.terminal
    const sample = () => {
      const screen = terminal ? visibleScreen(terminal.buffer.active) : this.last
      // 擦除等控制序列可能只改变画面，不推进文本日志的字节游标。
      const redraw = this.lastRedraw
      const redrawn = sinceRevision === undefined ? redraw.end > offset : redraw.revision > sinceRevision
      let text = screen.text
      if (!screen.alternate && redrawn && this.lastScrollEnd > offset) {
        // 滚出屏幕时文字才定稿。从日志中段开始读取时，按字节定位以免带入起点之前的内容。
        if (offset > 0 || !this.history) return
        text = (this.history.toString('utf8', 0, this.historyBytes) + text).trimEnd()
      }
      if (Buffer.byteLength(text) <= maxBytes) return { text, alternate: screen.alternate, redrawn }
    }
    if (!terminal || !this.queued) return sample()
    // 将采样排在已提交的数据之后。后续到达的输出不能进入这个游标对应的画面。
    let result: ScreenPreview | undefined
    this.rendered = new Promise<void>(resolve => terminal.write('', () => {
      result = sample()
      resolve()
    }))
    await this.rendered
    return result
  }
}
