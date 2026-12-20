import headless, { type IBuffer, type Terminal } from '@xterm/headless'
import { COMMAND_TERMINAL_SIZE } from './constants.ts'
import { terminalText, type ScreenPreview } from './terminal-output.ts'

const MAX_QUEUED_CHARS = 64 * 1024

// 先拼接自动折行，再去掉终端填充。不同位置的同名行和仍可见的提示都按原顺序保留。
function visibleScreen(buffer: IBuffer) {
  const lines: string[] = []
  for (let row = buffer.baseY; row < buffer.length; row++) {
    const line = buffer.getLine(row)!
    const next = buffer.getLine(row + 1)
    const lastColumn = line.length - 1
    // 双列字符放不下时，xterm 留一个空单元再换行。实际输入的空格有字符码。
    const last = line.getCell(lastColumn)
    const gap = next?.isWrapped && next.getCell(0)?.getWidth() === 2 && last?.getWidth() === 1 && last.getCode() === 0
    const text = line.translateToString(false, 0, gap ? lastColumn : line.length)
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text
    else lines.push(text)
  }
  return { text: lines.map(line => line.trimEnd()).join('\n').trimEnd(), alternate: buffer.type === 'alternate' }
}

/** 每个 PTY 只读取当前画面。进程退出时保留最后一屏，历史输出由日志负责。 */
export class TerminalScreen {
  private terminal?: Terminal = new headless.Terminal({
    ...COMMAND_TERMINAL_SIZE, allowProposedApi: true, scrollback: 0, logLevel: 'off',
  })
  readonly decode = terminalText()
  private last = { text: '', alternate: false }
  private queued = 0
  private rendered?: Promise<void>
  private revision = 0
  private lastRedraw = { end: -1, revision: 0 }
  private erased = false

  constructor() {
    // 普通命令也常清理行尾。交给 xterm 执行前先看擦除区域是否真的有文字。
    this.terminal!.parser.registerCsiHandler({ final: 'K' }, ([mode]) => {
      const buffer = this.terminal!.buffer.active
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
    return alternate || this.lastRedraw.end > offset
  }

  write(raw: string, redrawn: boolean, end: number): Promise<void> | undefined {
    const revision = ++this.revision
    const size = raw.length
    this.queued += size
    this.rendered = new Promise<void>(resolve => this.terminal!.write(raw, () => {
      if (redrawn || this.erased) this.lastRedraw = { end, revision }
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
    // 将采样排在已提交的数据之后。后续到达的输出不能进入这个游标对应的画面。
    let redraw = this.lastRedraw
    let screen = this.last
    if (terminal && this.queued) {
      this.rendered = new Promise<void>(resolve => terminal.write('', () => {
        screen = visibleScreen(terminal.buffer.active)
        redraw = this.lastRedraw
        resolve()
      }))
      await this.rendered
    } else if (terminal) screen = visibleScreen(terminal.buffer.active)
    if (Buffer.byteLength(screen.text) > maxBytes) return undefined
    // 擦除等控制序列可能只改变画面，不推进文本日志的字节游标。
    const redrawn = sinceRevision === undefined ? redraw.end > offset : redraw.revision > sinceRevision
    return { ...screen, redrawn }
  }
}
