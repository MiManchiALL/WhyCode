import type { ModelMessage, ToolCallPart, ToolSet } from 'ai'
import type { ToolSteering } from '../tools/tool.ts'
import type { CoreEvent } from '../events.ts'
import {
  pendingToolCalls,
  TOOL_NOT_STARTED,
  TOOL_OUTCOME_UNKNOWN,
  toolResultMessage,
} from '../session/tool-execution.ts'

export type ToolEndEvent = Extract<CoreEvent, { type: 'tool-end' }> & { result: string }

export interface StepTool {
  definition: ToolSet[string]
  sshView?: (input: unknown) => import('../workspace/ssh.ts').SshServerView | undefined
  /** 校验和审批可以合并准备；返回的执行函数只由批次调度器派发。 */
  prepare: (input: unknown, toolCallId: string) => Promise<PreparedToolCall>
}

export interface PreparedToolCall {
  isReadOnly: boolean
  execute: (steering?: ToolSteering) => Promise<string>
}

export type StepToolSet = Record<string, StepTool>
const MAX_PARALLEL_TOOL_CALLS = 10
export const TOOL_SKIPPED_ON_STEER = '用户插话，本次调用未执行。仍有需要时可重新调用。'

/** 模型先生成完整调用，再由宿主执行；供应商推理签名和调用参数一起写稳后才允许副作用。 */
export function toolsForModel(tools: StepToolSet | undefined): ToolSet | undefined {
  if (!tools) return undefined
  return Object.fromEntries(Object.entries(tools).map(([name, tool]) => [name, tool.definition]))
}

interface ToolExecutionOptions {
  messages: readonly ModelMessage[]
  abort: AbortController
  emit: (event: CoreEvent) => void
  recordStart: (toolCallId: string) => Promise<void>
  recordResult: (message: ModelMessage, event: ToolEndEvent) => Promise<void>
}

export class ToolExecutionBatch {
  private readonly options: ToolExecutionOptions
  private readonly calls: Map<string, ToolCallPart>
  private readonly started = new Set<string>()
  private readonly completed = new Set<string>()
  private writeQueue: Promise<void> = Promise.resolve()

  constructor(options: ToolExecutionOptions) {
    this.options = options
    this.calls = new Map(pendingToolCalls(options.messages).map((call) => [call.toolCallId, call]))
  }

  recordStart(toolCallId: string): Promise<void> {
    return this.options.recordStart(toolCallId)
  }

  /** 登记写盘期间仍可能收到插话，只有实际进入工具才允许后面的读取继续。 */
  markStarted(toolCallId: string): void {
    this.started.add(toolCallId)
  }

  finish(event: ToolEndEvent): Promise<string> {
    const call = this.calls.get(event.toolUseId)
    if (!call) throw new Error(`未登记的工具调用：${event.toolUseId}`)
    const write = this.writeQueue.then(async () => {
      const message = toolResultMessage(call, event.result, event.isError)
      await this.options.recordResult(message, event)
      this.completed.add(event.toolUseId)
      this.options.emit(event)
    })
    this.writeQueue = write
    return write.then(() => event.result, (error) => {
      this.options.abort.abort('tool-persistence-failure')
      throw error
    })
  }

  async run(tools: StepToolSet | undefined, onPrepared?: () => ToolSteering): Promise<void> {
    const calls = [...this.calls.values()]
    const prepared = await Promise.all(calls.map((call) => this.prepare(call, tools?.[call.toolName])))
    const steering = onPrepared?.()
    const { signal } = this.options.abort
    const running = new Set<Promise<void>>()
    let failure: { error: unknown } | undefined
    let next = 0
    while (next < calls.length && !signal.aborted && !failure) {
      const call = calls[next]!
      const preparedCall = prepared[next]!
      if (!preparedCall.isReadOnly) {
        // 屏障前的读取全部结算后，独占调用才能进入；后面的读取不能越过它。
        await Promise.all(running)
        if (signal.aborted || steering?.signal.aborted || failure) break
      } else if (running.size >= MAX_PARALLEL_TOOL_CALLS) {
        await Promise.race(running)
        continue
      }
      const execution = this.invoke(call, preparedCall.execute, preparedCall.isReadOnly ? undefined : steering).catch((error) => {
        failure ??= { error }
        this.options.abort.abort('tool-execution-failure')
      }).finally(() => running.delete(execution))
      running.add(execution)
      next++
      if (!preparedCall.isReadOnly) {
        await execution
        // 独占调用可能仍在等待项目写锁。未开始就遇到插话时，后续读取也不能越过它。
        if (steering?.signal.aborted && !this.started.has(call.toolCallId)) break
      }
    }
    await Promise.all(running)
    if (failure) throw failure.error
    const skipped = signal.aborted ? signal.reason === 'interrupt' : steering?.signal.aborted
    for (const call of calls.slice(next)) {
      await this.finish({ type: 'tool-end', toolUseId: call.toolCallId, result: skipped ? TOOL_SKIPPED_ON_STEER : TOOL_NOT_STARTED, isError: true })
    }
    await this.writeQueue
  }

  private async prepare(call: ToolCallPart, tool: StepTool | undefined): Promise<PreparedToolCall> {
    const ssh = tool?.sshView?.(call.input)
    this.options.emit({ type: 'tool-start', toolUseId: call.toolCallId, toolName: call.toolName, input: call.input, ...(ssh && { ssh }) })
    try {
      if (!tool) throw new Error(`工具不存在：${call.toolName}`)
      return await tool.prepare(call.input, call.toolCallId)
    } catch (error) {
      return {
        isReadOnly: false,
        execute: () => this.finish({
          type: 'tool-end', toolUseId: call.toolCallId, isError: true,
          result: `工具未执行：准备失败。${error instanceof Error ? error.message : String(error)}`,
        }),
      }
    }
  }

  private async invoke(call: ToolCallPart, execute: PreparedToolCall['execute'], steering?: ToolSteering): Promise<void> {
    try {
      await execute(steering)
    } catch (error) {
      // 持久化失败不能伪造成工具错误，也不能让后续调用继续产生副作用。
      await this.writeQueue
      if (this.completed.has(call.toolCallId)) throw error
      const started = this.started.has(call.toolCallId)
      const skipped = !started && steering?.signal.aborted && !this.options.abort.signal.aborted
        && (error === steering.signal.reason || (error instanceof Error && error.name === 'AbortError'))
      await this.finish({
        type: 'tool-end', toolUseId: call.toolCallId, isError: true,
        result: skipped ? TOOL_SKIPPED_ON_STEER
          : `${started ? TOOL_OUTCOME_UNKNOWN : TOOL_NOT_STARTED}\n${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }
}
