import { useState } from 'react'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import type { SshConnection } from '../../shared/ssh.ts'
import type { SshReleaseOptions } from '../../shared/ssh-skills.ts'
import { SettingsButton } from './settings-layout.tsx'

export interface SshReleaseDialogState {
  connection: SshConnection
  error?: string
  modifiedSkills?: string[]
}

function releasePrompt({ connection, modifiedSkills, error }: SshReleaseDialogState) {
  if (!connection.fingerprint) return {
    title: '删除此连接？', action: '确认',
    description: '此连接尚未验证。仅删除本机配置，不会访问服务器。',
  }
  if (modifiedSkills) return {
    title: '选择要清理的 Skill 副本', action: '继续删除',
    description: '以下副本在服务器上有修改或未同步完成。继续删除连接时，未勾选的副本会保留。',
  }
  if (error) return {
    title: '远端清理未完成', action: '重试',
    description: '连接配置已保留。仅删除本地配置会保留尚未清理的远端文件。',
  }
  return {
    title: '删除此连接？', action: '删除连接',
    description: <>
      将清理远端组件、Office 环境和此账号已同步的 Skill，再删除本地配置。
      <span className="block">共用组件的连接会断开，相关命令和终端将停止。</span>
      <span className="mt-2 block">保留项目、会话记录、远端临时文件和服务器原有的 Skill。</span>
    </>,
  }
}

export function SshReleaseDialog({ state, onClose, onConfirm, onRemoveLocal }: {
  state: SshReleaseDialogState; onClose: () => void
  onConfirm: (options: SshReleaseOptions) => void; onRemoveLocal: () => void
}) {
  const { connection, modifiedSkills, error } = state
  const { title, action, description } = releasePrompt(state)
  const failed = error && !modifiedSkills
  const [allowModified, setAllowModified] = useState<string[]>([])
  const confirm = () => {
    if (!connection.fingerprint) return onRemoveLocal()
    onConfirm(modifiedSkills ? { allowModified, keepModified: modifiedSkills.filter(id => !allowModified.includes(id)) } : {})
  }
  return <AlertDialog.Root open onOpenChange={open => { if (!open) onClose() }}><AlertDialog.Portal>
    <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
    <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] max-h-[90vh] w-[min(92vw,540px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto p-5 outline-none">
      <AlertDialog.Title className="text-base font-semibold">{title}</AlertDialog.Title>
      <AlertDialog.Description className="mt-2 break-words text-sm leading-6 text-[var(--wc-muted)]">
        {connection.name} · {connection.username}@{connection.host}:{connection.port}
        <span className="mt-3 block">{description}</span>
      </AlertDialog.Description>
      {failed && <p role="alert" className="mt-3 break-words text-sm text-[var(--wc-danger)]">{error}</p>}
      {modifiedSkills && <div className="wc-scrollbar mt-3 max-h-48 space-y-2 overflow-y-auto rounded-xl border border-[var(--wc-line)] p-3 text-sm">
        {modifiedSkills.map(id => <label key={id} className="flex items-start gap-2">
          <input type="checkbox" className="mt-1" checked={allowModified.includes(id)}
            onChange={event => setAllowModified(old => event.target.checked ? [...old, id] : old.filter(value => value !== id))} />
          <span className="min-w-0 break-all">{id}</span>
        </label>)}
      </div>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <AlertDialog.Cancel asChild><SettingsButton>取消</SettingsButton></AlertDialog.Cancel>
        {failed && <AlertDialog.Action asChild><SettingsButton onClick={onRemoveLocal}>仅删除本地配置</SettingsButton></AlertDialog.Action>}
        <AlertDialog.Action asChild><SettingsButton variant="primary" onClick={confirm}>{action}</SettingsButton></AlertDialog.Action>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Portal></AlertDialog.Root>
}
