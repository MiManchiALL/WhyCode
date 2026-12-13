// 终端控制序列可跨块，窗口标题等控制字符串也没有固定长度。只保留解析位置，不缓存控制内容或模拟屏幕重绘。
export function terminalText() {
  let state: 'text' | 'escape' | 'csi' | 'string' | 'terminator' = 'text'
  return (chunk: string): string => {
    let text = ''
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      const code = chunk.charCodeAt(i)
      if (state === 'text') {
        if (code >= 0xa0 || (code >= 0x20 && code < 0x7f) || code === 9 || code === 10 || code === 13) continue
        text += chunk.slice(start, i)
        if (code === 0x1b) state = 'escape'
        else if (code === 0x9b) state = 'csi'
        else if (code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f)) state = 'string'
      } else if (state === 'escape') {
        if (chunk[i] === '[') state = 'csi'
        else if (']PX^_'.includes(chunk[i]!)) state = 'string'
        else if (code >= 0x30) state = 'text'
      } else if (state === 'csi') {
        if (code >= 0x40 && code <= 0x7e) state = 'text'
      } else if (code === 7 || code === 0x9c || (state === 'terminator' && chunk[i] === '\\')) {
        state = 'text'
      } else {
        state = code === 0x1b ? 'terminator' : 'string'
      }
      start = i + 1
    }
    return text + chunk.slice(start)
  }
}
