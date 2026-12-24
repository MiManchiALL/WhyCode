import { unicodeSafePrefix } from '@whycode/core/text'
import { visit } from 'jsonc-parser'

export function formatCompactJson(source: string, maxChars: number, maxLines: number): { text: string; truncated: boolean } {
  const json = source.trim()
  if ((!json.startsWith('{') && !json.startsWith('[')) || /[\r\n]/u.test(json)) {
    return { text: source, truncated: false }
  }

  let text = ''
  let lines = 1
  let depth = 0
  let previous = ''
  let truncated = false
  // visit 是同步回调。达到正文预算或遇到语法错误时即可结束扫描。
  const stop = Symbol()
  function writeToken(offset: number, length: number): void {
    const first = json.charAt(offset)
    const closing = first === '}' || first === ']'
    const afterOpen = previous === '{' || previous === '['
    if (closing) depth--

    // 用原文区间保留数字字面量、转义写法以及重复键。
    let token = json.slice(offset, offset + length)
    const newLine = closing ? !afterOpen : afterOpen || previous === ','
    if (newLine) {
      if (lines === maxLines) {
        truncated = true
        throw stop
      }
      lines++
      token = '\n' + '  '.repeat(depth) + token
    } else if (previous === ':') token = ' ' + token
    const remaining = maxChars - text.length
    if (token.length > remaining) {
      text += unicodeSafePrefix(token, remaining)
      truncated = true
      throw stop
    }
    text += token
    if (first === '{' || first === '[') depth++
    previous = first
  }
  const writeValue = (_value: unknown, offset: number, length: number) => writeToken(offset, length)
  try {
    visit(json, {
      onObjectBegin: writeToken,
      onObjectEnd: writeToken,
      onArrayBegin: writeToken,
      onArrayEnd: writeToken,
      onObjectProperty: writeValue,
      onLiteralValue: writeValue,
      onSeparator: writeValue,
      onError() {
        text = source
        throw stop
      },
    }, { disallowComments: true })
  } catch (error) {
    if (error !== stop) throw error
  }
  return { text, truncated }
}
