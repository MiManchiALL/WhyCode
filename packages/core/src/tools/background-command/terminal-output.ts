// 本机、SSH 与 Windows 主机为后台命令分配的终端高度相同。
const ROWS = 30

// 控制序列可以跨块。只跟踪行号和 CSI 的首个参数，不缓存窗口标题或模拟屏幕重绘。
export function terminalText() {
  let state: 'text' | 'escape' | 'csi' | 'string' | 'terminator' = 'text'
  let row = 1
  let parameter = 0
  let first = true
  return (chunk: string): string => {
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
          const n = parameter || 1
          let next = row
          if ('Hfd'.includes(op)) next = n
          else if ('BE'.includes(op)) next = Math.min(ROWS, row + n)
          else if ('AF'.includes(op)) next = Math.max(1, row - n)
          if (next > row) text += '\r\n'.repeat(next - row)
          row = next
          state = 'text'
        } else if (first && code >= 0x30 && code <= 0x39) {
          parameter = Math.min(ROWS, parameter * 10 + code - 0x30)
        } else {
          first = false
        }
      } else if (code === 7 || code === 0x9c || (state === 'terminator' && chunk[i] === '\\')) {
        state = 'text'
      } else {
        state = code === 0x1b ? 'terminator' : 'string'
      }
      if (state === 'text') {
        parameter = 0
        first = true
      }
      start = i + 1
    }
    return text + chunk.slice(start)
  }
}
