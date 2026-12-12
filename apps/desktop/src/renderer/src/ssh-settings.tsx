import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderPlus, MoreHorizontal, Plus, Server } from 'lucide-react'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { sshConnectionBusy, type SshConnection, type SshConnectionInput, type SshConnectionSnapshot, type SshRequest, type SshResult } from '../../shared/ssh.ts'
import type { StartWorkspaceRequest } from '../../shared/workspace.ts'
import { SettingsButton, SettingsPanel, SettingsSection } from './settings-layout.tsx'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { SshConnectionEditor } from './ssh-connection-editor.tsx'
import { SshDirectoryPicker } from './ssh-directory-picker.tsx'
import { SshSkillDialog } from './ssh-skill-dialog.tsx'
import { SshMcpDialog } from './ssh-mcp-dialog.tsx'
import { SshScratchDialog } from './ssh-scratch-dialog.tsx'
import { SshReleaseDialog, type SshReleaseDialogState } from './ssh-release-dialog.tsx'
import type { SshReleaseOptions } from '../../shared/ssh-skills.ts'

type ConnectionAction = 'connect' | 'disconnect' | 'cleanup' | 'remove' | 'remove-local'
interface ConnectionEditor {
  connection?: SshConnection
  resume?: { action: 'connect' | 'cleanup' | 'remove'; fingerprint?: string; options?: SshReleaseOptions }
}

export function SshSettings({ onSelectProject }: { onSelectProject: (workspace: StartWorkspaceRequest) => Promise<boolean> }) {
  const [connections, setConnections] = useState<SshConnectionSnapshot[]>([])
  const [editor, setEditor] = useState<ConnectionEditor | null>(null)
  const [picker, setPicker] = useState<SshConnection | null>(null)
  const [skillConnection, setSkillConnection] = useState<{ id: string; mode: 'sync' | 'clean' } | null>(null)
  const [release, setRelease] = useState<SshReleaseDialogState | null>(null)
  const [mcpConnectionId, setMcpConnectionId] = useState<string | null>(null)
  const [scratchConnectionId, setScratchConnectionId] = useState<string | null>(null)
  const [confirmation, setConfirmation] = useState<{ title: string; description: string; action: string; danger?: boolean; run: () => void } | null>(null)
  const feedback = useConversationFeedback()
  const generation = useRef(0)
  const mounted = useRef(true)
  const request = useCallback(async (request: SshRequest, onFailure?: (result: Extract<SshResult, { ok: false }>) => void): Promise<Extract<SshResult, { ok: true }> | null> => {
    try {
      const result = await window.whycode.ssh(request)
      if (!result.ok) {
        onFailure?.(result)
        throw new Error(result.error)
      }
      return result
    } catch (error) { feedback('error', error instanceof Error ? error.message : String(error), true); return null }
  }, [feedback])
  const refresh = useCallback(async () => {
    const current = ++generation.current
    try {
      const result = await window.whycode.ssh({ action: 'list' })
      if (current !== generation.current) return
      if (!result.ok) throw new Error(result.error)
      if (result.connections) setConnections(result.connections)
    } catch (error) {
      if (current === generation.current) feedback('error', error instanceof Error ? error.message : String(error))
    }
  }, [feedback])
  useEffect(() => {
    mounted.current = true
    const reload = () => { void refresh() }
    const unsubscribe = window.whycode.onSshChanged(reload)
    reload()
    window.addEventListener('focus', reload)
    return () => { mounted.current = false; generation.current++; unsubscribe(); window.removeEventListener('focus', reload) }
  }, [refresh])
  const run = async (connection: SshConnection, action: ConnectionAction, fingerprint?: string, options: SshReleaseOptions = {}) => {
    const result = await request(action === 'connect' ? { action, id: connection.id, fingerprint } : { action, id: connection.id, ...options }, failure => {
      if (!mounted.current) return
      if (failure.credentialsRequired && action !== 'disconnect' && action !== 'remove-local') setEditor({ connection, resume: { action, fingerprint, options } })
      else if (action === 'cleanup' || action === 'remove') setRelease({ connection, action, options, error: failure.error, modifiedSkills: failure.modifiedSkills })
    })
    if (result?.connect?.status === 'trust-required') {
      if (!mounted.current) { feedback('info', '请返回 SSH 设置确认服务器指纹后继续连接', true); return }
      const trust = result.connect
      setConfirmation({ title: '信任此服务器？', description: `${trust.host}\n服务器指纹：\n${trust.fingerprint}`, action: '信任并连接', run: () => void run(connection, 'connect', trust.fingerprint) })
    } else if (result) {
      const messages = { connect: 'SSH 已连接', disconnect: 'SSH 已断开', cleanup: '远端组件已清理，SSH 已断开', remove: 'SSH 连接已删除', 'remove-local': '连接配置已删除，远端文件保留' }
      const preserved = result.preservedSkills?.length ?? 0
      feedback('success', `${messages[action]}${preserved ? `；保留了 ${preserved} 个在远端修改过的 Skill` : options.cleanSkills ? '，已同步 Skill 已清理' : ''}`, true)
    }
  }
  const save = async (value: SshConnectionInput): Promise<void> => {
    const resume = editor?.resume
    const result = await request({ action: 'save', connection: value })
    if (!result) return
    setEditor(null)
    if (resume && result.connection) void run(result.connection, resume.action, resume.fingerprint, resume.options)
    else feedback('success', 'SSH 连接已保存')
  }
  const action = (connection: SshConnection, action: 'remove' | 'disconnect' | 'cleanup') => {
    if (action !== 'disconnect') { setRelease({ connection, action }); return }
    setConfirmation({ title: '断开 SSH 连接？', description: '停止此连接下正在运行的命令和终端。连接配置、远端组件和文件全部保留；再次点击“连接”后恢复使用。', action: '确认', run: () => void run(connection, action) })
  }
  const pruneComponents = (connection: SshConnection) => setConfirmation({
    title: '清理旧版远端组件？',
    description: `${connection.name} · ${connection.username}@${connection.host}:${connection.port}\n只清理比本机在用版本更早写入的 WhyCode 进程和搜索组件。保留连接、Office 环境、Skill、项目和会话临时文件。\n请先确认使用此账号的其他设备不再需要旧版组件。`,
    action: '清理旧版', danger: true,
    run: async () => {
      const result = await request({ action: 'prune-components', id: connection.id })
      if (result) feedback('success', result.removedComponents ? `已清理 ${result.removedComponents} 个旧版组件文件` : '没有可清理的旧版组件', true)
    },
  })
  const skillsFor = connections.find(connection => connection.id === skillConnection?.id)
  const mcpFor = connections.find(connection => connection.id === mcpConnectionId)
  const scratchFor = connections.find(connection => connection.id === scratchConnectionId)
  return <>
    <SettingsSection title="SSH 连接" description="连接后添加远端项目，像本地项目一样开始会话。新连接首次成功后自动同步内置及本地用户 Skill，Office 环境按需准备。"
      actions={connections.length > 0 && <SettingsButton onClick={() => setEditor({})}><Plus size={15} />添加连接</SettingsButton>}>
      <SettingsPanel padded={false}>
        {!connections.length && <div className="flex flex-col items-center gap-3 px-8 py-12 text-[var(--wc-muted)]">
          <Server size={30} strokeWidth={1.4} />
          <p className="text-sm">通过 SSH 连接你的服务器</p>
          <SettingsButton variant="primary" onClick={() => setEditor({})}>添加连接</SettingsButton>
        </div>}
        {connections.map(connection => {
          const busy = sshConnectionBusy(connection.status)
          return <div key={connection.id} className="flex min-w-0 flex-wrap items-center gap-3 border-b border-[var(--wc-line)] p-4 last:border-b-0">
            <Server size={20} className="shrink-0 text-[var(--wc-muted)]" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{connection.name}</div>
              <div className="truncate text-xs text-[var(--wc-faint)]">{connection.username}@{connection.host}:{connection.port}</div>
            </div>
            <SettingsButton disabled={busy || connection.status === 'connected'} onClick={() => void run(connection, 'connect')}>
              {connection.status === 'connecting' ? '连接中…' : connection.status === 'releasing' ? '清理中…' : connection.status === 'connected' ? '已连接' : '连接'}
            </SettingsButton>
            <SettingsButton aria-label={`添加 ${connection.name} 的项目`} disabled={connection.status !== 'connected'} onClick={() => setPicker(connection)}>
              <FolderPlus size={16} />添加项目
            </SettingsButton>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button className="wc-focus-ring flex size-8 items-center justify-center rounded-lg enabled:hover:bg-black/[0.05] disabled:cursor-default disabled:opacity-40" aria-label={`${connection.name} 的更多选项`} disabled={connection.status === 'releasing'}>
                  <MoreHorizontal size={18} />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal><DropdownMenu.Content className="wc-menu-content" align="end" sideOffset={5}>
                <DropdownMenu.Item className="wc-menu-item" disabled={busy} onSelect={() => setEditor({ connection })}>编辑连接</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => setSkillConnection({ id: connection.id, mode: 'sync' })}>同步/更新 Skill</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => setSkillConnection({ id: connection.id, mode: 'clean' })}>清理远端 Skill</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => setMcpConnectionId(connection.id)}>管理远端 MCP 配置</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => setScratchConnectionId(connection.id)}>管理会话临时文件</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={connection.status !== 'connected' && connection.status !== 'connecting'} onSelect={() => connection.status === 'connecting' ? void run(connection, 'disconnect') : action(connection, 'disconnect')}>{connection.status === 'connecting' ? '取消连接' : '断开连接'}</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={connection.status !== 'connected'} onSelect={() => pruneComponents(connection)}>仅清理旧版组件</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => action(connection, 'cleanup')}>清理远端组件</DropdownMenu.Item>
                <DropdownMenu.Separator className="my-1 h-px bg-[var(--wc-line)]" />
                <DropdownMenu.Item className="wc-menu-item" disabled={busy} onSelect={() => action(connection, 'remove')}>删除连接</DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        })}
      </SettingsPanel>
    </SettingsSection>
    {editor && <SshConnectionEditor connection={editor.connection} purpose={editor.resume?.action} onClose={() => setEditor(null)} onSave={save} />}
    {picker && <SshDirectoryPicker connection={picker} onClose={() => setPicker(null)} onSelect={onSelectProject} />}
    {skillsFor && skillConnection && <SshSkillDialog key={skillsFor.id} connection={skillsFor} initialMode={skillConnection.mode} onClose={() => setSkillConnection(null)} />}
    {mcpFor && <SshMcpDialog key={mcpFor.id} connection={mcpFor} onClose={() => setMcpConnectionId(null)} />}
    {scratchFor && <SshScratchDialog key={scratchFor.id} connection={scratchFor} onClose={() => setScratchConnectionId(null)} />}
    {release && <SshReleaseDialog state={release} onClose={() => setRelease(null)} onConfirm={options => { setRelease(null); void run(release.connection, release.action, undefined, options) }} onRemoveLocal={() => { setRelease(null); void run(release.connection, 'remove-local') }} />}
    <AlertDialog.Root open={Boolean(confirmation)} onOpenChange={open => { if (!open) setConfirmation(null) }}><AlertDialog.Portal>
      <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
      <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] w-[min(92vw,520px)] -translate-x-1/2 -translate-y-1/2 p-5 outline-none">
        <AlertDialog.Title className="text-base font-semibold">{confirmation?.title}</AlertDialog.Title>
        <AlertDialog.Description className="mt-3 whitespace-pre-wrap break-all text-sm leading-6 text-[var(--wc-muted)]">{confirmation?.description}</AlertDialog.Description>
        <div className="mt-5 flex justify-end gap-2">
          <AlertDialog.Cancel asChild><SettingsButton>取消</SettingsButton></AlertDialog.Cancel>
          <AlertDialog.Action asChild><SettingsButton variant={confirmation?.danger ? 'danger' : 'primary'} onClick={() => confirmation?.run()}>{confirmation?.action}</SettingsButton></AlertDialog.Action>
        </div>
      </AlertDialog.Content>
    </AlertDialog.Portal></AlertDialog.Root>
  </>
}
