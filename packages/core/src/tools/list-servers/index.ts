import { z } from 'zod'
import type { SshAgentWorkspace } from '../../agent/ssh.ts'
import { sshServers } from '../../workspace/ssh.ts'
import { buildTool } from '../tool.ts'

export const LIST_SERVERS_TOOL_NAME = 'ListServers'

export function listServersTool(workspace: SshAgentWorkspace) {
  return buildTool({
    name: LIST_SERVERS_TOOL_NAME,
    description: '查看本会话关联的服务器和连接状态',
    prompt: '仅在需要时查看用户为本会话选择的服务器名称、项目目录和当前连接状态。只读本机连接记录，不探测、不连接服务器。',
    inputSchema: z.strictObject({}),
    isReadOnly: true,
    kind: 'read',
    async execute() {
      const statuses = await workspace.statuses()
      const data = sshServers(workspace.current()).map(({ target, label, workingDirectory }) => ({
        server: label, projectDir: workingDirectory, status: statuses.get(target) ?? '未配置',
      }))
      return { data: JSON.stringify(data), isError: false }
    },
  })
}
