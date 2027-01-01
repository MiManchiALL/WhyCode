import { useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { Check, Crown, FolderOpen, Layers, Plus, X } from 'lucide-react'
import type { SshConnectionSnapshot, SshGroup, SshGroupInput, SshSelection } from '../../shared/ssh.ts'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { prepareMembers } from './ssh-actions.tsx'
import { connectionFor } from './use-ssh-workspace-connection.ts'
import { SshDirectoryPicker } from './ssh-directory-picker.tsx'
import { SshConnectionEditor } from './ssh-connection-editor.tsx'
import { SettingsButton } from './settings-layout.tsx'
import { SshStatusDot } from './ssh-status.tsx'

export type ServerDialog =
  | { kind: 'save'; group?: SshGroupInput; saved: (groups: SshGroup[], name: string) => void }
  | { kind: 'add'; submit: (members: SshSelection[]) => Promise<void> }

interface Props {
  dialog: ServerDialog
  groups?: readonly SshGroup[]
  connections: readonly SshConnectionSnapshot[]
  existing?: readonly SshSelection[]
  onClose: () => void
}

export function SshServerDialog({ dialog, groups = [], connections, existing = [], onClose }: Props) {
  const saving = dialog.kind === 'save'
  const group = saving ? dialog.group : undefined
  const [name, setName] = useState(group?.name ?? '')
  const [members, setMembers] = useState<SshSelection[]>(group?.members ?? [])
  const [primaryTarget, setPrimaryTarget] = useState<string>()
  const [browsingId, setBrowsingId] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const feedback = useConversationFeedback()
  const linked = new Set(existing.map(item => item.target))
  const available = connections.filter(item => !item.target || !linked.has(item.target))
  const browsing = available.find(host => host.id === browsingId)
  const browsingTarget = browsing?.target
  const editing = members.find(member => member.target === browsingTarget)
  const templates = groups.filter(group => group.members.some(member => !linked.has(member.target)))
  const missing = members.filter(member => !connectionFor(connections, member.target))
  const primary = members.find(member => member.target === primaryTarget) ?? members[0]
  const title = !saving ? '添加服务器' : group?.id ? '编辑服务器组' : group ? '保存服务器组' : '新建服务器组'

  const change = (next: SshSelection[]) => { setMembers(next); setError('') }
  const remove = (target: string) => {
    if (primaryTarget === target) setPrimaryTarget(undefined)
    change(members.filter(item => item.target !== target))
  }
  const browse = (host: SshConnectionSnapshot) => {
    if (host.status === 'connected') setBrowsingId(host.id)
    else if (host.status === 'connecting') feedback('info', '正在连接，请稍后选择', true)
    else feedback('info', '请先连接服务器', true)
  }
  const submit = async () => {
    setError('')
    setBusy(true)
    try {
      // 编辑时保留勾选顺序，取消主服务器后由最早选中的剩余成员接任。
      const ordered = primary && primary !== members[0] ? [primary, ...members.filter(item => item !== primary)] : members
      const selection = prepareMembers(ordered, connections, existing)
      if (dialog.kind === 'save') {
        const result = await window.whycode.ssh({ action: 'group-save', group: { id: group?.id, name, members: selection } })
        if (!result.ok) throw new Error(result.error)
        dialog.saved(result.groups!, name.trim())
      } else await dialog.submit(selection)
      onClose()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setBusy(false) }
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[85] bg-black/20 backdrop-blur-[1px]" />
      <Dialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[86] flex max-h-[88vh] w-[min(92vw,460px)] -translate-x-1/2 -translate-y-1/2 flex-col outline-none"
        onEscapeKeyDown={event => { if (event.isComposing) event.preventDefault() }}>
        <header className="shrink-0 px-5 pt-5 pb-3">
          <Dialog.Title className="text-base font-semibold">{title}</Dialog.Title>
          <Dialog.Description className="sr-only">
            点击服务器选择工作目录，确认后加入。点击已选目录可修改。{saving && '选中多台后，点击皇冠可设置主服务器。'}
          </Dialog.Description>
          {saving && <input className="wc-settings-input mt-3" aria-label="服务器组名称" placeholder="服务器组名称" maxLength={100}
            value={name} onChange={event => { setName(event.target.value); setError('') }} disabled={busy} autoFocus />}
          {!saving && templates.length > 0 && <div className="wc-scrollbar mt-3 flex gap-1.5 overflow-x-auto">
            {templates.map(group => <button key={group.id} type="button" disabled={busy} title={group.name}
              className="wc-focus-ring flex max-w-52 shrink-0 items-center gap-1.5 rounded-full bg-[var(--wc-hover)] px-3 py-1 text-xs text-[var(--wc-muted)] hover:bg-[var(--wc-selected)]"
              onClick={() => change(group.members.filter(member => !linked.has(member.target)))}>
              <Layers size={13} className="shrink-0" /><span className="truncate">{group.name}</span>
            </button>)}
          </div>}
        </header>
        <div className="wc-scrollbar mx-5 min-h-0 overflow-y-auto rounded-xl border border-[var(--wc-line)] p-1">
          <fieldset disabled={busy} className="min-w-0">
            {missing.map(member => <div key={member.target} className="flex h-10 items-center justify-between gap-2 rounded-lg px-2 text-xs text-[var(--wc-danger)]">
              <span className="truncate">{member.label} · 原连接已删除</span>
              <button type="button" className="wc-icon-button size-7" aria-label={`移除 ${member.label}`} onClick={() => remove(member.target)}><X size={14} /></button>
            </div>)}
            {available.map(host => {
              const member = members.find(item => item.target === host.target)
              const canSetPrimary = saving && member && members.length > 1
              const isPrimary = member === primary
              return <div key={host.id} className="group/server flex h-10 min-w-0 items-center gap-1 rounded-lg pr-1 hover:bg-[var(--wc-hover)]">
                <button type="button" className={`wc-focus-ring flex h-full min-w-0 items-center gap-2.5 rounded-lg pl-2.5 text-left disabled:opacity-60 ${canSetPrimary ? '' : 'flex-1'}`}
                  role="checkbox" aria-label={host.name} aria-checked={!!member}
                  title={`${host.name} · ${host.username}@${host.host}:${host.port}`}
                  onClick={() => member ? remove(member.target) : browse(host)}>
                  <span className={`flex size-4 shrink-0 items-center justify-center rounded-[5px] border ${member
                    ? 'border-transparent bg-[var(--wc-sage-ink)] text-white' : 'border-[var(--wc-line-strong)] bg-[var(--wc-surface-strong)]'}`}>
                    {member && <Check size={12} strokeWidth={3} />}
                  </span>
                  <SshStatusDot status={host.status} />
                  <span className="truncate text-sm font-medium">{host.name}</span>
                </button>
                {canSetPrimary && <button type="button"
                  className={`wc-icon-button size-7 ${isPrimary ? '' : 'opacity-0 group-hover/server:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100'}`}
                  aria-label={`将 ${host.name} 设为主服务器`} aria-pressed={isPrimary}
                  title={isPrimary ? '主服务器 · 提供 Skill 和项目 MCP 配置' : '设为主服务器'}
                  onClick={() => setPrimaryTarget(member.target)}>
                  <Crown size={14} className={isPrimary ? 'fill-current text-[var(--wc-sage-ink)]' : ''} />
                </button>}
                {member && <button type="button" className="wc-focus-ring ml-auto flex h-7 min-w-0 max-w-[48%] shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-[var(--wc-muted)] hover:bg-[var(--wc-selected)] hover:text-[var(--wc-ink)]"
                  aria-label={`选择 ${host.name} 的工作目录`} title={`选择工作目录 · ${member.selectedDirectory}`}
                  onClick={() => browse(host)}>
                  <FolderOpen size={14} className="shrink-0" /><span className="truncate">{member.selectedDirectory}</span>
                </button>}
              </div>
            })}
          </fieldset>
          {!available.length && <p className="py-4 text-center text-sm text-[var(--wc-muted)]">没有其他可选的 SSH 连接</p>}
          <button type="button" className="wc-focus-ring inline-flex h-9 items-center gap-2 rounded-lg px-2.5 text-xs text-[var(--wc-muted)] hover:bg-[var(--wc-hover)]"
            disabled={busy} onClick={() => setAdding(true)}><Plus size={15} />添加 SSH 连接</button>
        </div>
        <footer className="shrink-0 px-5 pt-4 pb-5">
          {error && <p role="alert" className="mb-3 break-words text-xs text-[var(--wc-danger)]">{error}</p>}
          <div className="flex items-center justify-end gap-2">
            <span aria-live="polite" className="mr-auto text-xs text-[var(--wc-muted)]">{saving && members.length < 2 ? '至少选择 2 台' : `已选 ${members.length} 台`}</span>
            <SettingsButton disabled={busy} onClick={onClose}>取消</SettingsButton>
            <SettingsButton variant="primary" disabled={busy || members.length < (saving ? 2 : 1) || !!missing.length || (saving && !name.trim())}
              onClick={() => void submit()}>{busy ? '处理中…' : saving ? '保存' : '添加到会话'}</SettingsButton>
          </div>
        </footer>
      </Dialog.Content>
    </Dialog.Portal>
    {browsing && browsingTarget && <SshDirectoryPicker connection={browsing} initialPath={editing?.selectedDirectory}
      onClose={() => setBrowsingId(null)} onDirectory={selectedDirectory => change(editing
        ? members.map(item => item === editing ? { ...item, selectedDirectory } : item)
        : [...members, { target: browsingTarget, selectedDirectory }])} />}
    {adding && <SshConnectionEditor onClose={() => setAdding(false)} onSaved={() => {
      setAdding(false)
      feedback('info', '请先连接服务器', true)
    }} />}
  </Dialog.Root>
}
