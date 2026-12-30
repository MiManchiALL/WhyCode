import { useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Check, FolderOpen, Layers, Plus, X } from 'lucide-react'
import { sshServerNameSchema } from '@whycode/core/ssh'
import { sshConnectionBusy, type SshConnectionSnapshot, type SshGroup, type SshGroupInput, type SshSelection } from '../../shared/ssh.ts'
import { useSshActions } from './ssh-actions.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'
import { SshDirectoryPicker } from './ssh-directory-picker.tsx'
import { SshConnectionEditor } from './ssh-connection-editor.tsx'
import { SettingsButton } from './settings-layout.tsx'

export type ServerDialog =
  | { kind: 'save'; group?: SshGroupInput; saved?: (groups: SshGroup[]) => void }
  | { kind: 'start' | 'add'; group?: SshGroup; submit: (members: SshSelection[]) => Promise<boolean> }

interface Props {
  dialog: ServerDialog
  groups: readonly SshGroup[]
  connections: readonly SshConnectionSnapshot[]
  existing?: readonly SshSelection[]
  onClose: () => void
}

export function SshServerDialog({ dialog, groups, connections, existing = [], onClose }: Props) {
  const saving = dialog.kind === 'save'
  const [name, setName] = useState(dialog.group?.name ?? '')
  const [members, setMembers] = useState<SshSelection[]>(dialog.group?.members ?? [])
  const [browsing, setBrowsing] = useState<SshConnectionSnapshot | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const { run, connect } = useSshActions()
  const linked = new Set(existing.map(item => item.target))
  const available = connections.filter(item => !item.target || !linked.has(item.target))
  const templates = groups.filter(group => group.members.some(member => !linked.has(member.target)))
  const missing = members.filter(member => !connectionFor(connections, member.target))
  const minimum = dialog.kind === 'add' ? 1 : 2
  const title = saving ? dialog.group?.id ? '编辑服务器组' : '保存服务器组'
    : dialog.kind === 'add' ? '添加服务器' : '多服务器会话'
  const action = saving ? '保存' : dialog.kind === 'add' ? '添加到会话' : '开始会话'

  const change = (next: SshSelection[]) => { setMembers(next); setError('') }
  const update = (target: string, fields: Partial<SshSelection>) =>
    change(members.map(item => item.target === target ? { ...item, ...fields } : item))
  const remove = (target: string) => change(members.filter(item => item.target !== target))
  const submit = async () => {
    setError('')
    setBusy(true)
    try {
      const names = [...existing, ...members].map(item => {
        const name = sshServerNameSchema.safeParse(item.label)
        if (!name.success) throw new Error(name.error.issues[0]?.message)
        return name.data
      })
      if (new Set(names).size !== names.length) throw new Error('名称重复，请为服务器设置不同的会话名称。')
      if (dialog.kind === 'save') {
        const result = await window.whycode.ssh({ action: 'group-save', group: { id: dialog.group?.id, name, members } })
        if (!result.ok) throw new Error(result.error)
        dialog.saved?.(result.groups!)
      } else {
        for (const member of members) {
          const host = connectionFor(connections, member.target)
          if (!host) throw new Error('连接配置已删除，请重新选择服务器')
          if (host.status !== 'connected' && !await run(host, { action: 'connect', id: host.id }, true)) return
        }
        if (!await dialog.submit(members)) return
      }
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(false) }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[85] bg-black/20 backdrop-blur-[1px]" />
      <Dialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[86] flex max-h-[88vh] w-[min(92vw,540px)] -translate-x-1/2 -translate-y-1/2 flex-col outline-none">
        <header className="shrink-0 px-5 pt-5 pb-4">
          <Dialog.Title className="text-base font-semibold">{title}</Dialog.Title>
          <Dialog.Description className="mt-1 text-sm text-[var(--wc-muted)]">{saving
            ? '保存服务器名称和工作目录。首台选中的服务器为主服务器。'
            : dialog.kind === 'add' ? '模型按名称选择服务器。工作目录留空时使用用户主目录。'
            : '首台选中的服务器接收上传的文件。工作目录留空时使用用户主目录。'}</Dialog.Description>
          {saving && <input className="wc-settings-input mt-4" aria-label="服务器组名称" placeholder="服务器组名称" maxLength={100}
            value={name} onChange={event => setName(event.target.value)} disabled={busy} autoFocus />}
          {!saving && templates.length > 0 && <div className="wc-scrollbar mt-3 flex gap-1.5 overflow-x-auto">
            {templates.map(group => <button key={group.id} type="button" disabled={busy} title={group.name}
              className="wc-focus-ring flex max-w-52 shrink-0 items-center gap-1.5 rounded-full bg-[var(--wc-hover)] px-3 py-1 text-xs text-[var(--wc-muted)] hover:bg-[var(--wc-selected)]"
              onClick={() => change(group.members.filter(member => !linked.has(member.target)))}>
              <Layers size={13} className="shrink-0" /><span className="truncate">{group.name}</span>
            </button>)}
          </div>}
        </header>
        <div className="wc-scrollbar min-h-0 overflow-y-auto px-5 pb-1">
          <fieldset disabled={busy} className="min-w-0 space-y-1.5">
            {missing.map(member => <div key={member.target} className="flex items-center justify-between gap-2 rounded-xl bg-[var(--wc-rollback)] px-3 py-2 text-xs">
              <span className="truncate">{member.label} · 原连接已删除</span>
              <button type="button" className="wc-icon-button size-6" aria-label={`移除 ${member.label}`} onClick={() => remove(member.target)}><X size={14} /></button>
            </div>)}
            {available.map(host => {
              const member = members.find(item => item.target === host.target)
              return <div key={host.id} className={`rounded-xl border ${member
                ? 'border-[var(--wc-focus)] bg-[color-mix(in_srgb,var(--wc-sage)_30%,transparent)]'
                : 'border-[var(--wc-line)] hover:bg-[var(--wc-hover)]'}`}>
                <div className="flex items-center gap-2 pr-3">
                  <button type="button" className="wc-focus-ring flex min-w-0 flex-1 items-center gap-3 rounded-xl px-3 py-2.5 text-left"
                    role="checkbox" aria-label={host.name} aria-checked={!!member} disabled={!host.target || sshConnectionBusy(host.status)}
                    onClick={() => {
                      if (member) remove(member.target)
                      else if (host.target) change([...members, { target: host.target, label: host.name, selectedDirectory: '' }])
                    }}>
                    <span className={`flex size-4 shrink-0 items-center justify-center rounded-[5px] border ${member
                      ? 'border-transparent bg-[var(--wc-sage-ink)] text-white' : 'border-[var(--wc-line-strong)] bg-[var(--wc-surface-strong)]'}`}>
                      {member && <Check size={12} strokeWidth={3} />}
                    </span>
                    <span className="min-w-0">
                      <span className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">{host.name}</span>
                        {dialog.kind !== 'add' && member && member === members[0] && <PrimaryServer />}
                      </span>
                      <span className="block truncate text-xs text-[var(--wc-muted)]">{host.username}@{host.host}:{host.port}</span>
                    </span>
                  </button>
                  <SshStatus host={host} onConnect={() => connect(host)} />
                </div>
                {member && <div className="flex min-w-0 items-center gap-2 px-3 pb-3">
                  <input className="wc-settings-input min-w-0 flex-[2]" placeholder="服务器名称" title="模型使用的服务器名称" aria-label={`${host.name} 的会话名称`}
                    maxLength={100} value={member.label} onChange={event => update(member.target, { label: event.target.value })} />
                  <div className="relative min-w-0 flex-[4]">
                    <input className="wc-settings-input !pr-9" placeholder="用户主目录" title="工作目录" aria-label={`${host.name} 的工作目录`}
                      value={member.selectedDirectory} onChange={event => update(member.target, { selectedDirectory: event.target.value })} />
                    <button type="button" className="wc-icon-button absolute top-1/2 right-1 size-7 -translate-y-1/2" aria-label={`浏览 ${host.name} 的文件夹`}
                      disabled={host.status !== 'connected'} title={host.status === 'connected' ? '浏览文件夹' : '连接后可浏览文件夹'} onClick={() => setBrowsing(host)}>
                      <FolderOpen size={15} />
                    </button>
                  </div>
                </div>}
              </div>
            })}
          </fieldset>
          {!available.length && <p className="py-4 text-center text-sm text-[var(--wc-muted)]">没有其他可选的 SSH 连接</p>}
          <button type="button" className="wc-focus-ring mt-1 inline-flex items-center gap-1.5 rounded-lg px-2 py-2 text-xs text-[var(--wc-muted)] hover:bg-[var(--wc-hover)]"
            disabled={busy} onClick={() => setAdding(true)}><Plus size={14} />添加 SSH 连接</button>
        </div>
        <footer className="shrink-0 px-5 pt-2 pb-5">
          {error && <p role="alert" className="mb-3 break-words text-xs text-[var(--wc-danger)]">{error}</p>}
          <div className="flex items-center justify-end gap-2">
            <span aria-live="polite" className="mr-auto text-xs text-[var(--wc-muted)]">{members.length ? `已选 ${members.length} 台` : minimum === 2 ? '至少选择 2 台' : ''}</span>
            <SettingsButton disabled={busy} onClick={onClose}>取消</SettingsButton>
            <SettingsButton variant="primary" disabled={busy || members.length < minimum || !!missing.length || (saving && !name.trim())}
              onClick={() => void submit()}>{busy ? '处理中…' : action}</SettingsButton>
          </div>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
    {browsing?.target && <SshDirectoryPicker connection={browsing} initialPath={members.find(item => item.target === browsing.target)?.selectedDirectory}
      onClose={() => setBrowsing(null)} onDirectory={selectedDirectory => update(browsing.target!, { selectedDirectory })} />}
    {adding && <SshConnectionEditor onClose={() => setAdding(false)} onSaved={host => { setAdding(false); connect(host) }} />}
  </Dialog.Root>
}

export function PrimaryServer() {
  return <span className="shrink-0 text-xs text-[var(--wc-muted)]" title="首台服务器用于接收上传的文件，提供项目 Skill 和 MCP 配置">主服务器</span>
}

export function SshStatus({ host, onConnect }: { host: SshConnectionSnapshot | null; onConnect: () => void }) {
  if (host && (host.status === 'disconnected' || host.status === 'interrupted')) {
    return <button type="button" className="wc-focus-ring rounded-lg px-2 py-1 text-xs text-[var(--wc-blue-ink)] hover:bg-[var(--wc-blue)]"
      title={host.target ? '连接服务器' : '连接并确认服务器指纹后可选择'} onClick={onConnect}>连接</button>
  }
  const connected = host?.status === 'connected'
  return <span className="flex shrink-0 items-center gap-1.5 text-xs text-[var(--wc-muted)]">
    <span className={`size-1.5 rounded-full ${connected ? 'bg-[var(--wc-success)]' : 'bg-[var(--wc-faint)]'}`} />
    {connected ? '已连接' : !host ? '未配置' : host.status === 'releasing' ? '清理中' : '连接中'}
  </span>
}
