import { z } from 'zod'
import type { SidebarProject } from './projects.ts'

export const DEFAULT_HOST_RELAY = 'tcp://easytier-us.slarker.me:11010'
export const remoteHostInputSchema = z.object({
  name: z.string().trim().min(1).max(100),
  address: z.string().trim().max(253).regex(/^[^\s/@\\]*$/u).default(''),
  relay: z.string().trim().max(500).refine(value => value === '' || /^tcp:\/\/[^\s/@]+:\d{1,5}$/u.test(value), '请输入 tcp://主机:端口').default(DEFAULT_HOST_RELAY),
  port: z.number().int().min(1024).max(65535).default(48221),
})
export type RemoteHostInput = z.infer<typeof remoteHostInputSchema>
export type RemoteHostStatus = 'disconnected' | 'connecting' | 'connected' | 'cleaning'
export interface RemoteHostSnapshot extends RemoteHostInput { id: string; status: RemoteHostStatus }
export const remoteHostRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('export'), input: remoteHostInputSchema }),
  z.object({ action: z.literal('update'), id: z.string().uuid(), input: remoteHostInputSchema }),
  z.object({ action: z.enum(['connect', 'disconnect', 'forget']), id: z.string().uuid() }),
  z.object({ action: z.literal('cleanup'), id: z.string().uuid(), keepWorkspaces: z.boolean() }),
  z.object({ action: z.literal('project'), id: z.string().uuid(), directory: z.string().max(4096) }),
])
export type RemoteHostRequest = z.infer<typeof remoteHostRequestSchema>
export type RemoteHostResult = { ok: false; error: string } | { ok: true; hosts?: RemoteHostSnapshot[]; project?: SidebarProject; exported?: boolean }
export function remoteHostUnavailableReason(status: RemoteHostStatus | undefined): string | null {
  if (status === 'connected') return null
  if (status === 'connecting') return '远端主机正在连接，请稍候再发送'
  if (status === 'cleaning') return '远端主机正在清理，请稍候'
  return '远端主机未连接，请先在设置中连接'
}
