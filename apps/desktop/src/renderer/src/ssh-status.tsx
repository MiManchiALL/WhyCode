import { LoaderCircle, Plug, Server, Unplug } from 'lucide-react'
import type { SshConnectionSnapshot, SshConnectionStatus } from '../../shared/ssh.ts'
import { useSshActions } from './ssh-actions.tsx'

const statusNames = {
  connected: '已连接', connecting: '连接中', disconnected: '未连接', interrupted: '连接中断', releasing: '清理中',
}

export function SshStatusDot({ status, corner = false }: { status?: SshConnectionStatus; corner?: boolean }) {
  const label = status ? statusNames[status] : '未配置'
  return <span role="img" aria-label={label} title={label}
    className={`size-1.5 shrink-0 rounded-full ${corner ? 'absolute -right-px -bottom-px ring-[1.5px] ring-[var(--wc-surface)]' : ''}
      ${status === 'connected' ? 'bg-[var(--wc-status-running)]' : 'bg-[var(--wc-status-warning)]'}`} />
}

export function SshProjectIcon({ status, size = 15 }: { status?: SshConnectionStatus; size?: number }) {
  return <span className="relative inline-flex shrink-0">
    <Server size={size} aria-hidden="true" />
    <SshStatusDot status={status} corner />
  </span>
}

export function SshConnectionButton({ host, name, onAction }: {
  host: SshConnectionSnapshot; name: string; onAction?: () => void
}) {
  const { connect, disconnect } = useSshActions()
  const connected = host.status === 'connected'
  const connecting = host.status === 'connecting'
  const releasing = host.status === 'releasing'
  const action = connected ? '断开' : connecting ? '取消连接' : releasing ? '清理中' : '连接'
  return <button type="button" className="wc-icon-button size-7" aria-label={`${action} ${name}`}
    title={!host.target && !connected && !connecting && !releasing ? '连接并确认服务器指纹后可选择' : action}
    disabled={releasing} onClick={() => {
      onAction?.()
      if (connected || connecting) disconnect(host)
      else connect(host)
    }}>
    {connecting || releasing ? <LoaderCircle size={15} className="animate-spin" />
      : connected ? <Unplug size={15} /> : <Plug size={15} />}
  </button>
}
