import { COMMAND_TERMINAL_SIZE } from './constants.ts'

const { rows: ROWS } = COMMAND_TERMINAL_SIZE

export interface ScreenPreview {
  text: string
  restored: boolean
}

export function terminalPreview(output: string, screen: ScreenPreview | undefined, continuesCRLF: boolean, maxBytes: number): string {
  function normalize(text: string) {
    if (text && !/\S/.test(text)) return '（仅有空白输出）'
    // 前一页的 CR 已显示为换行。只省去与它配对的 LF，日志和字节游标保持原样。
    if (continuesCRLF && text.startsWith('\n')) text = text.slice(1)
    return text.replace(/\r+\n?/g, '\n').replace(/(^|\n)(?:[ \t]*\n){3,}/g, '$1')
  }
  const log = normalize(output)
  if (!screen) return log
  const rendered = normalize(screen.text)
  // 还原光标定位留下的空格或局部更新后的整行，结果可能比日志长。
  const size = Buffer.byteLength(rendered)
  return (screen.restored ? size <= maxBytes : size < Buffer.byteLength(log)) ? rendered : log
}

// 日志始终记录可读文本。重绘边界同时给出原始串和日志串的位置，两者都可能跨块。
export function terminalText() {
  let state: 'text' | 'escape' | 'csi' | 'string' | 'terminator' = 'text'
  let row = 1
  let params = ''
  return (chunk: string, repaint: (index: number, textLength: number) => void): string => {
    let text = ''
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i)
      if (state === 'text') {
        if (code === 10) row = Math.min(ROWS, row + 1)
        if (code >= 0xa0 || (code >= 0x20 && code < 0x7f) || code === 9 || code === 10 || code === 13) continue
        text += chunk.slice(start, i)
        if (code === 0x1b) state = 'escape'
        else if (code === 0x9b) state = 'csi'
        else if (code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f)) state = 'string'
      } else if (code === 0x18 || code === 0x1a) {
        // CAN / SUB 取消尚未结束的控制序列。
        state = 'text'
      } else if (state === 'escape') {
        if (chunk[i] === '[') state = 'csi'
        else if (']PX^_'.includes(chunk[i]!)) state = 'string'
        else if (code >= 0x30) state = 'text'
      } else if (state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) {
          // ConPTY 可以用光标定位代替连续换行。只补向下跨过的行，避免重复已有的 LF。
          const op = chunk[i]!
          const n = Math.min(ROWS, Number(params.match(/^\d+/)?.[0]) || 1)
          let next = row
          if ('Hfd'.includes(op)) next = n
          else if ('BE'.includes(op)) next = Math.min(ROWS, row + n)
          else if ('AF'.includes(op)) next = Math.max(1, row - n)
          const home = 'Hf'.includes(op) && /^0*1?(?:;0*1?)?$/.test(params)
          if (home || (next === 1 && row > 1 && 'AFd'.includes(op)) || (op === 'J' && params === '2')) {
            repaint(i, text.length)
          } else if ('hl'.includes(op) && /^\?(?:47|1047|1049)$/.test(params)) {
            // 切换缓冲区会触发滚屏事件。进入后开始计，退出前保留最后一屏。
            repaint(op === 'h' ? i + 1 : i, text.length)
          }
          if (next > row) text += '\r\n'.repeat(next - row)
          row = next
          state = 'text'
        } else if (params.length < 32) params += chunk[i]
      } else if (code === 7 || code === 0x9c || (state === 'terminator' && chunk[i] === '\\')) {
        state = 'text'
      } else {
        state = code === 0x1b ? 'terminator' : 'string'
      }
      if (state === 'text') params = ''
      start = i + 1
    }
    return text + chunk.slice(start)
  }
}
