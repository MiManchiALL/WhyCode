import { COMMAND_TERMINAL_SIZE } from './constants.ts'

const { rows: ROWS } = COMMAND_TERMINAL_SIZE

export interface ScreenPreview {
  text: string
  alternate: boolean
  redrawn: boolean
}

export function terminalPreview(output: string, screen: ScreenPreview | undefined, continuesCRLF: boolean): string {
  // 前一页的 CR 已显示为换行。只省去与它配对的 LF，日志和字节游标保持原样。
  const log = (continuesCRLF ? output.slice(1) : output).replace(/\r+\n?/g, '\n')
  let text = log
  if (screen?.alternate) text = screen.text
  else if (screen) {
    const content = log.trimEnd()
    // ConPTY 可以用横向定位代替空格，保留日志末尾的换行和提示符后的空格。
    if (screen.text.length > content.length && screen.text.replaceAll(' ', '') === content.replaceAll(' ', '')) {
      text = screen.text + log.slice(content.length)
    } else if (screen.redrawn && (!content || !screen.text.endsWith(content))) {
      // 新增输出已被改写时，使用终端渲染后的文字，包括普通终端已滚出的行。
      text = screen.text
    }
  }
  if (!text && screen?.redrawn) return '（当前屏幕为空）'
  if (text && !/\S/.test(text)) return '（仅有空白输出）'
  return text.replace(/(^|\n)(?:[ \t]*\n){3,}/g, '$1')
}

// 控制序列可能跨块。日志保留可读原文，覆盖已有内容时由终端模拟器提供画面。
export function terminalText() {
  let state: 'text' | 'escape' | 'csi' | 'string' | 'terminator' = 'text'
  let row = 1
  let params = ''
  let carriageReturn = false
  return (chunk: string) => {
    let text = ''
    let start = 0
    let redrawn = false
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i)
      if (state === 'text') {
        if (code >= 0xa0 || (code >= 0x20 && code < 0x7f) || code === 9) {
          if (carriageReturn) redrawn = true
          carriageReturn = false
          continue
        }
        // 回车与下一段文字之间可能还有颜色等控制序列。
        if (code === 10 || code === 13) {
          carriageReturn = code === 13
          if (code === 10) row = Math.min(ROWS, row + 1)
          continue
        }
        if (code === 8) redrawn = true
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
          if ('JXPGDAF'.includes(op) || ('Hfd'.includes(op) && next <= row)
            || ('hl'.includes(op) && /^\?(?:47|1047|1049)$/.test(params))) redrawn = true
          if (next > row) {
            text += '\r\n'.repeat(next - row)
            carriageReturn = false
          }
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
    return { text: text + chunk.slice(start), redrawn }
  }
}
