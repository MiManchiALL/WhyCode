import { useState } from 'react'
import { Layers, MoreHorizontal, Plus } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import type { SshConnectionSnapshot, SshGroup } from '../../shared/ssh.ts'
import { SettingsButton, SettingsPanel, SettingsSection } from './settings-layout.tsx'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { useSshActions, useStartSshGroup, type StartSshSession } from './ssh-actions.tsx'
import { useSshGroups } from './ssh-groups.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'
import { SshServerDialog, type ServerDialog } from './ssh-server-dialog.tsx'

export function SshGroupSettings({ connections, onStart }: {
  connections: SshConnectionSnapshot[]
  onStart: StartSshSession
}) {
  const { groups, setGroups } = useSshGroups(true)
  const [dialog, setDialog] = useState<ServerDialog | null>(null)
  const { ask } = useSshActions()
  const feedback = useConversationFeedback()
  const edit = (group?: SshGroup) => setDialog({ kind: 'save', group, saved: setGroups })
  const { start, starting } = useStartSshGroup(connections, onStart)
  const remove = (group: SshGroup) => ask({
    kind: 'confirm', title: `删除服务器组“${group.name}”？`, action: '删除',
    description: '已创建的会话、SSH 连接和远端文件都会保留。',
    run: () => {
      void window.whycode.ssh({ action: 'group-remove', id: group.id }).then(result => {
        if (!result.ok) throw new Error(result.error)
        setGroups(result.groups!)
      }).catch(error => feedback('error', String(error), true))
    },
  })
  if (!connections.length && !groups.length) return null
  return <SettingsSection title="服务器组" description="保存常用的服务器和工作目录，在同一会话中使用。"
    actions={<SettingsButton disabled={!!starting} onClick={() => edit()}><Plus size={15} />新建组</SettingsButton>}>
    {!!groups.length && <SettingsPanel padded={false}>
      {groups.map(group => <div key={group.id} className="flex items-center gap-3 border-b border-[var(--wc-line)] p-4 last:border-b-0">
        <Layers size={20} className="shrink-0 text-[var(--wc-muted)]" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium">{group.name}</div>
          <div className="truncate text-xs text-[var(--wc-muted)]">{group.members.map(member => connectionFor(connections, member.target)?.name ?? member.label).join('、')}</div>
        </div>
        <SettingsButton disabled={!!starting} onClick={() => void start(group)}>{starting === group.id ? '正在打开…' : '新建会话'}</SettingsButton>
        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button className="wc-icon-button size-8" disabled={!!starting} aria-label={`${group.name} 的更多选项`}><MoreHorizontal size={18} /></button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal><DropdownMenu.Content className="wc-menu-content" align="end" sideOffset={5}>
            <DropdownMenu.Item className="wc-menu-item" onSelect={() => edit(group)}>编辑服务器组</DropdownMenu.Item>
            <DropdownMenu.Item className="wc-menu-item" onSelect={() => remove(group)}>删除服务器组</DropdownMenu.Item>
          </DropdownMenu.Content></DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>)}
    </SettingsPanel>}
    {dialog && <SshServerDialog dialog={dialog} connections={connections} onClose={() => setDialog(null)} />}
  </SettingsSection>
}
