import type { ModelMessage } from 'ai'
import { unicodeSafePrefix } from '../../text.ts'
import type { CommandTaskTerminalNotification } from './types.ts'
import { MANAGE_COMMAND_TOOL_NAME } from './constants.ts'
import { additionalFailureReason, commandPreview } from './list.ts'

const MAX_FAILURE_REASON_CHARS = 2_000
export const COMMAND_TASK_NOTIFICATION_OPEN =
  '<task-notification source="background-command" version="1">'
export const COMMAND_TASK_NOTIFICATION_CLOSE = '</task-notification>'

export function isCommandTaskNotificationText(text: string): boolean {
  const trimmed = text.trim()
  return trimmed.startsWith(`${COMMAND_TASK_NOTIFICATION_OPEN}\n`)
    && trimmed.endsWith(`\n${COMMAND_TASK_NOTIFICATION_CLOSE}`)
}

/** 只携带权威终态与读取入口；完整日志由 ManageCommand 的 read 操作按需提供。 */
export function createCommandTaskNotificationMessage(
  notification: CommandTaskTerminalNotification,
): ModelMessage {
  const { task } = notification
  const reason = additionalFailureReason(task)
  const payload = {
    task_id: task.id,
    server: task.server?.label,
    status: task.status,
    exit_code: task.exitCode ?? undefined,
    command: commandPreview(task),
    output_bytes: task.outputBytes,
    failure_reason: reason && reason !== '用户主动停止'
      ? unicodeSafePrefix(reason, MAX_FAILURE_REASON_CHARS)
      : undefined,
  }
  return {
    role: 'user',
    content: [
      COMMAND_TASK_NOTIFICATION_OPEN,
      serializePayload(payload),
      task.status === 'stopped'
        ? '用户已手动停止该后台命令。'
        : `后台命令已结束。可用 ${MANAGE_COMMAND_TOOL_NAME} 的 read 读取尚未查看的日志。`,
      COMMAND_TASK_NOTIFICATION_CLOSE,
    ].join('\n'),
  }
}

/** JSON 放进 XML 文本节点前转义三个标记字符，避免命令文本伪造通知边界。 */
function serializePayload(payload: object): string {
  return JSON.stringify(payload)
    .replaceAll('&', '\\u0026')
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
}
