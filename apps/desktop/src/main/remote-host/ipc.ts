import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { join } from 'node:path'
import { IPC } from '../../shared/ipc.ts'
import { remoteHostRequestSchema, type RemoteHostResult } from '../../shared/remote-hosts.ts'
import type { RemoteHosts } from './hosts.ts'
import type { ProjectStore } from '../project-store.ts'

export function registerRemoteHostIpc(hosts: RemoteHosts, projects: ProjectStore, assertIdle: (id: string) => void): void {
  ipcMain.handle(IPC.remoteHosts, async (event, value: unknown): Promise<RemoteHostResult> => {
    try {
      const window = BrowserWindow.fromWebContents(event.sender)
      if (!window || event.senderFrame !== event.sender.mainFrame) throw new Error('仅主页面可管理远端主机')
      const request = remoteHostRequestSchema.parse(value)
      switch (request.action) {
        case 'list': return { ok: true, hosts: await hosts.list() }
        case 'export': {
          const result = await dialog.showSaveDialog(window, { title: '导出 Windows 连接包', defaultPath: join(app.getPath('downloads'), 'WhyCodeRemote.zip'), filters: [{ name: 'ZIP 连接包', extensions: ['zip'] }] })
          if (result.canceled || !result.filePath) return { ok: true, exported: false }
          await hosts.exportBundle(request.input, result.filePath); return { ok: true, exported: true }
        }
        case 'connect': await hosts.connect(request.id); break
        case 'update': assertIdle(request.id); await hosts.update(request.id, request.input); break
        case 'disconnect': await hosts.disconnect(request.id); break
        case 'forget': assertIdle(request.id); await hosts.forget(request.id); break
        case 'cleanup': assertIdle(request.id); await hosts.cleanup(request.id, request.keepWorkspaces); break
        case 'project': return { ok: true, project: await projects.addHost(await hosts.select(request.id, request.directory)) }
      }
      return { ok: true }
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) } }
  })
}
