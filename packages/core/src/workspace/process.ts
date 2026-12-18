import type { ChildProcess } from 'node:child_process'
import type { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'
import { terminateProcessTree } from '../tools/run-command/process-termination.ts'

/** true 表示已确认终止，false 表示未确认。terminal-only 仅请求关闭终端，无法确认整棵进程树。 */
export type WorkspaceStopResult = boolean | 'terminal-only'

/** Both local and remote processes publish spawn/error/close, with close after output. */
export interface WorkspaceProcess extends EventEmitter {
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  exitCode: number | null
  signalCode: NodeJS.Signals | number | null
  terminate(): Promise<WorkspaceStopResult>
}

export async function stopWorkspaceProcess(child: ChildProcess | WorkspaceProcess): Promise<WorkspaceStopResult> {
  return 'terminate' in child ? child.terminate() : terminateProcessTree(child)
}
