import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { IPC } from '../shared/ipc.ts'
import type { RuntimeWorkspace } from '../shared/workspace.ts'
import type { DesktopSessionRuntime } from './desktop-session-runtime.ts'
import { TerminalSessions, type TerminalPty } from './terminal-sessions.ts'

export function registerTerminalIpc(
  terminals: TerminalSessions,
  viewForId: (id: string) => { runtime: DesktopSessionRuntime; workspace: RuntimeWorkspace },
  prepareDirectory: (runtime: DesktopSessionRuntime, viewId: string) => Promise<string>,
  spawnForWorkspace?: (workspace: RuntimeWorkspace) => ((cwd: string) => Promise<TerminalPty>) | undefined,
): void {
  ipcMain.handle(IPC.createTerminal, (event, runtimeId: unknown) => {
    const window = terminalWindow(event)
    if (!window || typeof runtimeId !== 'string' || !runtimeId) {
      throw new Error('无效的终端请求')
    }
    const { runtime, workspace } = viewForId(runtimeId)
    return terminals.create(
      { windowId: window.id, runtimeId: runtime.runtimeId, sessionId: runtime.sessionId,
        target: workspace.mode === 'ssh' ? workspace.target : undefined },
      () => prepareDirectory(runtime, runtimeId),
      (output) => event.sender.send(IPC.terminalEvent, output),
      (terminalId) => {
        if (!event.sender.isDestroyed()) event.sender.send(IPC.terminalClosed, terminalId)
      },
      spawnForWorkspace?.(workspace),
    )
  })
  ipcMain.handle(IPC.closeTerminal, (event, terminalId: unknown) => {
    const window = terminalWindow(event)
    if (window && typeof terminalId === 'string') terminals.close(window.id, terminalId)
  })
  ipcMain.on(IPC.terminalControl, (event, control: unknown) => {
    const window = terminalWindow(event)
    if (!window) return
    try {
      terminals.control(window.id, control)
    } catch (error) {
      console.warn('终端操作失败：', error)
    }
  })
}

function terminalWindow(event: IpcMainEvent | IpcMainInvokeEvent): BrowserWindow | null {
  if (event.sender.isDestroyed() || event.senderFrame !== event.sender.mainFrame) return null
  return BrowserWindow.fromWebContents(event.sender)
}
