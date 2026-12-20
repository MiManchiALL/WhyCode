export const MANAGE_COMMAND_TOOL_NAME = 'ManageCommand'
export const DEFAULT_READ_BYTES = 32 * 1024
export const MAX_RETAINED_TERMINAL_TASKS = 16
export const MAX_COMMAND_STOP_REASON_CHARS = 120
// Windows 远端组件在 terminal_windows.go 中使用相同的 ConPTY 尺寸。
export const COMMAND_TERMINAL_SIZE = { cols: 120, rows: 30 } as const
