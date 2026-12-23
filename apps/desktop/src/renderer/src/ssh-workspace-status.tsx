import type { SshConnectionSnapshot } from '../../shared/ssh.ts'
import { useSshActions } from './ssh-actions.tsx'

/** 历史可离线阅读；状态查询不连接服务器，重连由用户操作发起。 */
export function SshWorkspaceStatus({ connection, loading }: { connection: SshConnectionSnapshot | null; loading: boolean }) {
  const { connect } = useSshActions()
  const connected = connection?.status === 'connected'
  const label = loading ? 'SSH' : connection?.status === 'connecting' ? 'SSH · 连接中' : connected
    ? 'SSH · 已连接' : connection?.status === 'releasing' ? 'SSH · 清理中' : connection ? 'SSH · 未连接' : 'SSH · 未配置'
  return <button type="button" className={`wc-focus-ring shrink-0 rounded-lg px-2 py-1 wc-type-tiny disabled:cursor-default ${connected
    ? 'bg-[var(--wc-sage)] text-[var(--wc-sage-ink)]' : 'bg-[var(--wc-blue)] text-[var(--wc-blue-ink)]'}`}
    disabled={loading || !connection || (connection.status !== 'disconnected' && connection.status !== 'interrupted')}
    aria-label={connected ? 'SSH 已连接' : connection?.status === 'connecting' ? 'SSH 连接中' : '连接 SSH'}
    title={connected ? connection.name : connection ? '连接服务器' : '原连接已删除，可在设置中重新添加原服务器'}
    onClick={() => connection && connect(connection)}>{label}</button>
}
