import headless, { type IBuffer, type Terminal } from '@xterm/headless'
import { COMMAND_TERMINAL_SIZE } from './constants.ts'
import { terminalText, type ScreenPreview } from './terminal-output.ts'

const MAX_QUEUED_CHARS = 64 * 1024

// 先拼接自动折行，再去掉终端填充。不同位置的同名行和仍可见的提示都按原顺序保留。
function visibleScreen(buffer: IBuffer) {
  const lines: string[] = []
  for (let row = buffer.baseY; row < buffer.length; row++) {
    const line = buffer.getLine(row)!
    const text = line.translateToString(false)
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
  private redrawEnd = -1

  get closed() { return !this.terminal }

  write(raw: string, redrawn: boolean, end: number): Promise<void> | undefined {
    if (redrawn) this.redrawEnd = end
    const size = raw.length
    this.queued += size
    this.rendered = new Promise<void>(resolve => this.terminal!.write(raw, () => {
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

  async snapshot(offset: number, maxBytes: number): Promise<ScreenPreview | undefined> {
    const terminal = this.terminal
    // 将采样排在已提交的数据之后。后续到达的输出不能进入这个游标对应的画面。
    const redrawn = this.redrawEnd > offset
    let screen = this.last
    if (terminal && this.queued) {
      this.rendered = new Promise<void>(resolve => terminal.write('', () => {
        screen = visibleScreen(terminal.buffer.active)
        resolve()
      }))
      await this.rendered
    } else if (terminal) screen = visibleScreen(terminal.buffer.active)
    if (Buffer.byteLength(screen.text) > maxBytes) return undefined
    return { ...screen, redrawn }
  }
}
