import { useCallback, useEffect, useRef, useState } from 'react'
import { FolderPlus, MoreHorizontal, Plus, Server } from 'lucide-react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { sshConnectionBusy, type SshConnection, type SshConnectionSnapshot } from '../../shared/ssh.ts'
import type { StartWorkspaceRequest } from '../../shared/workspace.ts'
import { SettingsButton, SettingsPanel, SettingsSection } from './settings-layout.tsx'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { SshConnectionEditor } from './ssh-connection-editor.tsx'
import { SshDirectoryPicker } from './ssh-directory-picker.tsx'
import { SshSkillDialog } from './ssh-skill-dialog.tsx'
import { SshMcpDialog } from './ssh-mcp-dialog.tsx'
import { SshScratchDialog } from './ssh-scratch-dialog.tsx'
import { useSshActions } from './ssh-actions.tsx'

export function SshSettings({ onSelectProject }: { onSelectProject: (workspace: StartWorkspaceRequest) => Promise<boolean> }) {
  const [connections, setConnections] = useState<SshConnectionSnapshot[] | 'loading' | 'failed'>('loading')
  const [editor, setEditor] = useState<SshConnection | 'new' | null>(null)
  const [picker, setPicker] = useState<SshConnection | null>(null)
  const [skillConnectionId, setSkillConnectionId] = useState<string | null>(null)
  const [mcpConnectionId, setMcpConnectionId] = useState<string | null>(null)
  const [scratchConnectionId, setScratchConnectionId] = useState<string | null>(null)
  const { connect, disconnect, remove } = useSshActions()
  const feedback = useConversationFeedback()
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++generation.current
    try {
      const result = await window.whycode.ssh({ action: 'list' })
      if (current !== generation.current) return
      if (!result.ok) throw new Error(result.error)
      if (!result.connections) throw new Error('未收到 SSH 连接列表')
      setConnections(result.connections)
    } catch (error) {
      if (current !== generation.current) return
      setConnections(previous => previous === 'loading' ? 'failed' : previous)
      feedback('error', error instanceof Error ? error.message : String(error))
    }
  }, [feedback])
  useEffect(() => {
    const reload = () => { void refresh() }
    const unsubscribe = window.whycode.onSshChanged(reload)
    reload()
    window.addEventListener('focus', reload)
    return () => { generation.current++; unsubscribe(); window.removeEventListener('focus', reload) }
  }, [refresh])
  if (connections === 'loading') {
    return <p role="status" className="wc-settings-loading text-sm text-[var(--wc-muted)]">正在读取 SSH 连接列表…</p>
  }
  if (connections === 'failed') {
    return <div className="flex flex-wrap items-center gap-3">
      <p role="status" className="text-sm text-[var(--wc-muted)]">暂时无法读取 SSH 连接列表</p>
      <SettingsButton onClick={() => { setConnections('loading'); void refresh() }}>重试</SettingsButton>
    </div>
  }
  const skillsFor = connections.find(connection => connection.id === skillConnectionId)
  const mcpFor = connections.find(connection => connection.id === mcpConnectionId)
  const scratchFor = connections.find(connection => connection.id === scratchConnectionId)
  return <>
    <SettingsSection title="SSH 连接" description="连接后添加远端项目，像本地项目一样开始会话。新连接首次成功后自动同步内置及本地用户 Skill，Office 环境按需准备。"
      actions={connections.length > 0 && <SettingsButton onClick={() => setEditor('new')}><Plus size={15} />添加连接</SettingsButton>}>
      <SettingsPanel padded={false}>
        {!connections.length && <div className="flex flex-col items-center gap-3 px-8 py-12 text-[var(--wc-muted)]">
          <Server size={30} strokeWidth={1.4} />
          <p className="text-sm">通过 SSH 连接你的服务器</p>
          <SettingsButton variant="primary" onClick={() => setEditor('new')}>添加连接</SettingsButton>
        </div>}
        {connections.map(connection => {
          const busy = sshConnectionBusy(connection.status)
          return <div key={connection.id} className="flex min-w-0 flex-wrap items-center gap-3 border-b border-[var(--wc-line)] p-4 last:border-b-0">
            <Server size={20} className="shrink-0 text-[var(--wc-muted)]" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium">{connection.name}</div>
              <div className="truncate text-xs text-[var(--wc-faint)]">{connection.username}@{connection.host}:{connection.port}</div>
            </div>
            <SettingsButton disabled={busy || connection.status === 'connected'} onClick={() => connect(connection)}>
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
                <DropdownMenu.Item className="wc-menu-item" disabled={busy} onSelect={() => setEditor(connection)}>编辑连接</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => setSkillConnectionId(connection.id)}>管理 Skill</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => setMcpConnectionId(connection.id)}>管理远端 MCP 配置</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={!connection.fingerprint || busy} onSelect={() => setScratchConnectionId(connection.id)}>管理会话临时文件</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={connection.status !== 'connected' && connection.status !== 'connecting'} onSelect={() => disconnect(connection)}>{connection.status === 'connecting' ? '取消连接' : '断开连接'}</DropdownMenu.Item>
                <DropdownMenu.Separator className="my-1 h-px bg-[var(--wc-line)]" />
                <DropdownMenu.Item className="wc-menu-item" disabled={busy} onSelect={() => remove(connection)}>删除连接</DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        })}
      </SettingsPanel>
    </SettingsSection>
    {editor && <SshConnectionEditor connection={editor === 'new' ? undefined : editor} onClose={() => setEditor(null)}
      onSaved={() => { setEditor(null); feedback('success', 'SSH 连接已保存') }} />}
    {picker && <SshDirectoryPicker connection={picker} onClose={() => setPicker(null)} onSelect={onSelectProject} />}
    {skillsFor && <SshSkillDialog key={skillsFor.id} connection={skillsFor} onClose={() => setSkillConnectionId(null)} />}
    {mcpFor && <SshMcpDialog key={mcpFor.id} connection={mcpFor} onClose={() => setMcpConnectionId(null)} />}
    {scratchFor && <SshScratchDialog key={scratchFor.id} connection={scratchFor} onClose={() => setScratchConnectionId(null)} />}
  </>
}
