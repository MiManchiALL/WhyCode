import type { ModelMessage, ToolResultPart } from 'ai'
import { prepareCompaction } from './compact-boundary.ts'
import { compactionConversation } from './compact-context.ts'
import { withoutProviderUsage } from './provider-usage.ts'
import { fileReadKind } from '../file-read.ts'
import { READ_FILE_TOOL_NAME } from '../tools/read-file/prompt.ts'

export const TOOL_RESULT_MAX_CHARS = 8192
export const TOOL_RESULT_HEAD_CHARS = 4096
export const TOOL_RESULT_TAIL_CHARS = 1024
export const TOOL_RESULT_PRUNED = '\n\n[... tool result middle pruned ...]\n\n'
export const MIN_MICROCOMPACT_SAVINGS = 20_000

/** 生成剪枝候选，调用方根据模型请求投影的净节省量决定是否提交。 */
export function proposeMicrocompaction(messages: ModelMessage[], keepRecentTokens: number): ModelMessage[] | null {
  const protectedResults = new Set<string>()
  if (keepRecentTokens > 0) {
    const preparation = prepareCompaction(compactionConversation(messages), keepRecentTokens)
    if (!preparation) return null
    // 摘要投影会替换部分工具消息，按调用 ID 对应回活动历史。
    for (const message of preparation.tail) {
      if (message.role !== 'tool') continue
      for (const part of message.content) {
        if (part.type === 'tool-result') protectedResults.add(part.toolCallId)
      }
    }
  }
  for (const message of messages) {
    if (message.role !== 'assistant' || typeof message.content === 'string') continue
    for (const part of message.content) {
      if (part.type !== 'tool-call' || part.toolName !== READ_FILE_TOOL_NAME) continue
      const input = part.input as { path?: unknown } | null
      if (typeof input?.path === 'string' && fileReadKind(input.path) !== 'text') protectedResults.add(part.toolCallId)
    }
  }
  let changed = false
  const compacted = messages.map(message => {
    if (message.role !== 'tool') return changed ? withoutProviderUsage(message) : message
    let changedMessage = false
    const content = message.content.map(part => {
      if (part.type !== 'tool-result' || protectedResults.has(part.toolCallId)) return part
      const output = pruneOutput(part.output)
      if (output === part.output) return part
      changed = changedMessage = true
      return { ...part, output }
    })
    return changedMessage ? { ...message, content } : message
  })
  return changed ? compacted : null
}

function pruneText(text: string): string {
  if (text.length <= TOOL_RESULT_MAX_CHARS) return text
  // 按 Unicode 码点判定阈值并记录头部边界，无需展开整份命令输出。
  let headEnd = 0
  let offset = 0
  for (let count = 0; count < TOOL_RESULT_MAX_CHARS && offset < text.length; count++) {
    if (count === TOOL_RESULT_HEAD_CHARS) headEnd = offset
    offset += text.codePointAt(offset)! > 0xffff ? 2 : 1
  }
  if (offset === text.length) return text
  let tailStart = text.length
  for (let count = 0; count < TOOL_RESULT_TAIL_CHARS; count++) {
    tailStart -= text.codePointAt(tailStart - 2)! > 0xffff ? 2 : 1
  }
  // 一次拼接，避免短切片继续引用剪掉的长字符串。
  return [text.slice(0, headEnd), TOOL_RESULT_PRUNED, text.slice(tailStart)].join('')
}

function pruneOutput(output: ToolResultPart['output']): ToolResultPart['output'] {
  if (output.type === 'text' || output.type === 'error-text') {
    const value = pruneText(output.value)
    return value === output.value ? output : { ...output, value }
  }
  if (output.type !== 'content' || output.value.some(item => item.type !== 'text')) return output
  // 多个纯文本块共享一次结果预算；包含图片、文件或其它非文本块时整份结果豁免。
  const text = output.value.map(item => item.type === 'text' ? item.text : '').join('')
  const pruned = pruneText(text)
  return text === pruned ? output : { ...output, value: [{ type: 'text', text: pruned }] }
}
