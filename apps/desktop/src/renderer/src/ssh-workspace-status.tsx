import { useEffect, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import { BookmarkPlus, Minus, Plus, ServerCog, Unplug } from 'lucide-react'
import { sshServers, type SshServer, type SshWorkspace } from '@whycode/core/ssh'
import type { SshConnectionSnapshot, SshSelection } from '../../shared/ssh.ts'
import { SettingsButton } from './settings-layout.tsx'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { useSshActions } from './ssh-actions.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'
import { PrimaryServer, SshServerDialog, SshStatus, type ServerDialog } from './ssh-server-dialog.tsx'
import { useSshGroups } from './ssh-group-settings.tsx'

export interface SshSessionProps {
  runtimeId: string
  workspace: SshWorkspace
  connections: readonly SshConnectionSnapshot[]
  loading: boolean
  onChanged: (workspace: SshWorkspace) => void
}

export function SshWorkspaceStatus({ workspace, connections, loading, runtimeId, onChanged }: SshSessionProps) {
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<ServerDialog | null>(null)
  const [removing, setRemoving] = useState<SshServer | null>(null)
  const { connect, disconnect } = useSshActions()
  const feedback = useConversationFeedback()
  const { groups } = useSshGroups(dialog?.kind === 'add')
  const servers = sshServers(workspace)
  const selected = servers.map(({ target, label, workingDirectory }) => ({ target, label, selectedDirectory: workingDirectory }))
  const connected = servers.filter(server => connectionFor(connections, server.target)?.status === 'connected').length
  const multi = servers.length > 1
  const first = connectionFor(connections, workspace.target)
  const quickConnect = !loading && !multi && first && (first.status === 'disconnected' || first.status === 'interrupted')
  const status = loading ? 'SSH' : multi ? `SSH · ${connected}/${servers.length}` : connected ? 'SSH · 已连接'
    : !first ? 'SSH · 未配置' : first.status === 'connecting' ? 'SSH · 连接中' : first.status === 'releasing' ? 'SSH · 清理中' : 'SSH · 未连接'
  const badge = `wc-focus-ring shrink-0 rounded-lg px-2 py-1 wc-type-tiny hover:brightness-95 ${connected === servers.length
    ? 'bg-[var(--wc-sage)] text-[var(--wc-sage-ink)]' : 'bg-[var(--wc-blue)] text-[var(--wc-blue-ink)]'}`

  const add = async (members: SshSelection[]) => {
    const result = await window.whycode.ssh({ action: 'session-add', runtimeId, members })
    if (!result.ok) throw new Error(result.error)
    onChanged(result.workspace!)
    return true
  }

  return <>
    {quickConnect && <button className={badge} aria-label="连接 SSH" title="连接服务器" onClick={() => connect(first)}>{status}</button>}
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button type="button" className={quickConnect ? 'wc-icon-button size-7 shrink-0' : badge}
          disabled={loading} title="管理会话服务器"
          aria-label={quickConnect ? '管理会话服务器' : status.replace(' · ', ' ')}>
          {quickConnect ? <ServerCog size={15} /> : status}
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="wc-menu-content w-[min(92vw,340px)]" align="start" sideOffset={8} collisionPadding={12} aria-label="会话服务器">
          <div className="flex items-center justify-between gap-3 px-2 pt-1 pb-2 text-xs">
            <span className="font-medium">会话服务器</span>
            <span className="text-[var(--wc-muted)]">{connected} / {servers.length} 已连接</span>
          </div>
          <div className="wc-scrollbar max-h-[45vh] overflow-auto">
            {servers.map(server => {
              const host = connectionFor(connections, server.target)
              return <div key={server.target} className="flex items-center gap-2 rounded-lg px-2 py-2 hover:bg-[var(--wc-hover)]">
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5">
                    <span className="truncate text-sm font-medium" title={server.label}>{server.label}</span>
                    {multi && server === servers[0] && <PrimaryServer />}
                  </span>
                  <span className="block truncate text-xs text-[var(--wc-muted)]" title={server.workingDirectory}>{server.workingDirectory}</span>
                </span>
                <SshStatus host={host} onConnect={() => { setOpen(false); if (host) connect(host) }} />
                {host?.status === 'connected' && <button className="wc-icon-button size-6 shrink-0" aria-label={`断开 ${server.label}`} title="断开连接"
                  onClick={() => { setOpen(false); disconnect(host) }}><Unplug size={14} /></button>}
                {multi && <button className="wc-icon-button size-6 shrink-0" aria-label={`移除 ${server.label}`} title="从会话移除"
                  onClick={() => { setOpen(false); setRemoving(server) }}><Minus size={15} /></button>}
              </div>
            })}
          </div>
          <div className="my-1 h-px bg-[var(--wc-line)]" />
          <button className="wc-menu-item w-full" onClick={() => {
            setOpen(false)
            setDialog({ kind: 'add', submit: add })
          }}><Plus size={15} />添加服务器</button>
          {multi && <button className="wc-menu-item w-full" onClick={() => {
            setOpen(false)
            setDialog({ kind: 'save', group: { name: '', members: selected }, saved: () => feedback('success', '服务器组已保存') })
          }}><BookmarkPlus size={15} />保存为服务器组</button>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
    {dialog && <SshServerDialog dialog={dialog} connections={connections} groups={groups}
      existing={dialog.kind === 'add' ? selected : []} onClose={() => setDialog(null)} />}
    {removing && <RemoveServer runtimeId={runtimeId} server={removing} onChanged={onChanged} onClose={() => setRemoving(null)} />}
  </>
}

function RemoveServer({ runtimeId, server, onClose, onChanged }: Pick<SshSessionProps, 'runtimeId' | 'onChanged'> & {
  server: SshServer; onClose: () => void
}) {
  const [usage, setUsage] = useState<{ tasks: number; terminals: number } | null>(null)
  const [error, setError] = useState('')
  const [cleanupFailed, setCleanupFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const target = server.target
  useEffect(() => {
    let active = true
    void window.whycode.ssh({ action: 'session-usage', runtimeId, target }).then(result => {
      if (!result.ok) throw new Error(result.error)
      if (active) setUsage(result.usage!)
    }).catch(cause => { if (active) setError(String(cause)) })
    return () => { active = false }
  }, [runtimeId, target])
  const remove = async (keepFiles?: boolean) => {
    setBusy(true)
    try {
      const result = await window.whycode.ssh({ action: 'session-remove', runtimeId, target, keepFiles })
      if (!result.ok) {
        setCleanupFailed(!!result.cleanupFailed)
        setError(result.error)
        return
      }
      onChanged(result.workspace!)
      onClose()
    } catch (cause) { setError(String(cause)) }
    finally { setBusy(false) }
  }
  const active = usage && [usage.tasks && `${usage.tasks} 个后台任务`, usage.terminals && `${usage.terminals} 个终端`].filter(Boolean).join('和 ')
  return <AlertDialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}><AlertDialog.Portal>
    <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
    <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] w-[min(92vw,460px)] -translate-x-1/2 -translate-y-1/2 p-5 outline-none">
      <AlertDialog.Title className="break-words text-base font-semibold">从当前会话移除 {server.label}？</AlertDialog.Title>
      <AlertDialog.Description className="mt-2 text-sm leading-6 text-[var(--wc-muted)]">
        {cleanupFailed ? '远端清理未完成。仅移除后，删除会话时会再次尝试清理。' : <>
          {active && <span className="block text-[var(--wc-ink)]">此服务器上仍有 {active}。移除时会一并停止。</span>}
          此服务器上属于本会话的临时文件和日志可能会一起删除。
        </>}
      </AlertDialog.Description>
      {error && <p role="alert" className="mt-2 break-words text-xs text-[var(--wc-danger)]">{error}</p>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <AlertDialog.Cancel asChild><SettingsButton disabled={busy}>取消</SettingsButton></AlertDialog.Cancel>
        {cleanupFailed && <SettingsButton disabled={busy} onClick={() => void remove(true)}>仅移除</SettingsButton>}
        <SettingsButton variant="danger" disabled={!usage || busy} onClick={() => void remove()}>{busy ? '正在移除…' : cleanupFailed ? '重试清理' : '移除'}</SettingsButton>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Portal></AlertDialog.Root>
}
