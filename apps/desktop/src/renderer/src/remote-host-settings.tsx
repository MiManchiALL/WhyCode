import { useCallback, useEffect, useRef, useState } from 'react'
import { Monitor, MoreHorizontal, Plus } from 'lucide-react'
import * as Dialog from '@radix-ui/react-dialog'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { DEFAULT_HOST_RELAY, type RemoteHostInput, type RemoteHostRequest, type RemoteHostSnapshot } from '../../shared/remote-hosts.ts'
import type { StartWorkspaceRequest } from '../../shared/workspace.ts'
import { SettingsButton, SettingsPanel, SettingsSection } from './settings-layout.tsx'
import { useConversationFeedback } from './conversation-feedback.tsx'

export function RemoteHostSettings({ onSelectProject }: { onSelectProject: (workspace: StartWorkspaceRequest) => Promise<boolean> }) {
  const [hosts, setHosts] = useState<RemoteHostSnapshot[]>([])
  const [editor, setEditor] = useState<RemoteHostSnapshot | 'new' | null>(null)
  const [project, setProject] = useState<RemoteHostSnapshot | null>(null)
  const [confirmation, setConfirmation] = useState<{ title: string; description: string; request: RemoteHostRequest } | null>(null)
  const feedback = useConversationFeedback()
  const mounted = useRef(false)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++generation.current
    try {
      const result = await window.whycode.remoteHosts({ action: 'list' })
      if (current !== generation.current) return
      if (!result.ok) throw new Error(result.error)
      setHosts(result.hosts ?? [])
    } catch (error) {
      if (current === generation.current) feedback('error', String(error))
    }
  }, [feedback])
  useEffect(() => {
    mounted.current = true
    const reload = () => { void refresh() }
    const unsubscribe = window.whycode.onRemoteHostsChanged(reload)
    reload()
    window.addEventListener('focus', reload)
    return () => {
      mounted.current = false
      generation.current++
      unsubscribe()
      window.removeEventListener('focus', reload)
    }
  }, [refresh])
  const request = async (value: RemoteHostRequest) => {
    try {
      const result = await window.whycode.remoteHosts(value)
      if (!result.ok) throw new Error(result.error)
      return mounted.current ? result : null
    } catch (error) {
      feedback('error', error instanceof Error ? error.message : String(error), true)
      return null
    }
  }
  return <>
    <SettingsSection title="Windows 主机" description="导出连接包，对方解压运行并允许连接后，即可使用文件、命令和截图工具。"
      actions={<SettingsButton onClick={() => setEditor('new')}><Plus size={15} />导出连接包</SettingsButton>}>
      <SettingsPanel padded={false}>
        {!hosts.length && <div className="flex flex-col items-center gap-3 px-8 py-12 text-[var(--wc-muted)]"><Monitor size={30} strokeWidth={1.4} /><p className="text-sm">连接另一台 Windows 电脑</p></div>}
        {hosts.map(host => {
          const busy = host.status === 'connecting' || host.status === 'cleaning'
          return <div key={host.id} className="flex min-w-0 flex-wrap items-center gap-3 border-b border-[var(--wc-line)] p-4 last:border-b-0">
            <Monitor size={20} className="shrink-0 text-[var(--wc-muted)]" />
            <div className="min-w-0 flex-1"><div className="truncate text-sm font-medium">{host.name}</div><div className="truncate text-xs text-[var(--wc-faint)]">{host.address ? `${host.address}:${host.port}` : '通过公网节点连接'}</div></div>
            <SettingsButton disabled={host.status === 'cleaning' || host.status === 'connected'} onClick={() => void request({ action: host.status === 'connecting' ? 'disconnect' : 'connect', id: host.id })}>{host.status === 'connecting' ? '取消连接' : host.status === 'cleaning' ? '清理中…' : host.status === 'connected' ? '已连接' : '连接'}</SettingsButton>
            <SettingsButton disabled={host.status !== 'connected'} onClick={() => setProject(host)}>开始会话</SettingsButton>
            <DropdownMenu.Root><DropdownMenu.Trigger asChild><button className="wc-icon-button size-8" disabled={busy} aria-label={`${host.name} 的更多选项`}><MoreHorizontal size={18} /></button></DropdownMenu.Trigger>
              <DropdownMenu.Portal><DropdownMenu.Content className="wc-menu-content" align="end" sideOffset={5}>
                <DropdownMenu.Item className="wc-menu-item" onSelect={() => setEditor(host)}>编辑连接</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={host.status !== 'connected'} onSelect={() => setConfirmation({ title: '断开主机？', description: '正在执行的命令将停止。连接包和工作文件保留。', request: { action: 'disconnect', id: host.id } })}>断开连接</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={host.status !== 'connected'} onSelect={() => setConfirmation({ title: '清理临时文件？', description: '清理此连接包下的会话临时文件并停止远端组件。默认工作文件夹保留。', request: { action: 'cleanup', id: host.id, keepWorkspaces: true } })}>清理临时文件</DropdownMenu.Item>
                <DropdownMenu.Item className="wc-menu-item" disabled={host.status !== 'connected'} onSelect={() => setConfirmation({ title: '清理全部工作文件？', description: '删除此连接包下的默认工作文件夹和全部会话临时文件，并停止远端组件。自行选择的文件夹保留。此操作不可撤销。', request: { action: 'cleanup', id: host.id, keepWorkspaces: false } })}>清理全部工作文件</DropdownMenu.Item>
                <DropdownMenu.Separator className="my-1 h-px bg-[var(--wc-line)]" />
                <DropdownMenu.Item className="wc-menu-item text-[var(--wc-danger)]" onSelect={() => setConfirmation({ title: '删除连接？', description: '删除本机配对密钥并断开连接。对方可关闭组件后删除连接包文件夹，完整移除组件与配对信息。', request: { action: 'forget', id: host.id } })}>删除连接</DropdownMenu.Item>
              </DropdownMenu.Content></DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        })}
      </SettingsPanel>
    </SettingsSection>
    {editor && <HostEditor key={typeof editor === 'string' ? editor : editor.id} host={editor === 'new' ? undefined : editor} onClose={() => setEditor(null)} onSave={async input => {
      const result = await request(editor === 'new' ? { action: 'export', input } : { action: 'update', id: editor.id, input })
      if (result && result.exported !== false) { setEditor(null); feedback('success', editor === 'new' ? '连接包已导出，请发送给对方解压运行' : '连接已保存') }
    }} />}
    {project && <HostProject host={project} onClose={() => setProject(null)} onStart={async directory => {
      const result = await request({ action: 'project', id: project.id, directory })
      if (result && await onSelectProject({ mode: 'host', hostId: project.id, selectedDirectory: directory })) setProject(null)
    }} />}
    <AlertDialog.Root open={Boolean(confirmation)} onOpenChange={open => { if (!open) setConfirmation(null) }}><AlertDialog.Portal>
      <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
      <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] w-[min(92vw,480px)] -translate-x-1/2 -translate-y-1/2 p-5 outline-none">
        <AlertDialog.Title className="text-base font-semibold">{confirmation?.title}</AlertDialog.Title>
        <AlertDialog.Description className="mt-3 text-sm leading-6 text-[var(--wc-muted)]">{confirmation?.description}</AlertDialog.Description>
        <div className="mt-5 flex justify-end gap-2"><AlertDialog.Cancel asChild><SettingsButton>取消</SettingsButton></AlertDialog.Cancel><AlertDialog.Action asChild><SettingsButton variant="danger" onClick={() => { if (confirmation) void request(confirmation.request) }}>确认</SettingsButton></AlertDialog.Action></div>
      </AlertDialog.Content>
    </AlertDialog.Portal></AlertDialog.Root>
  </>
}

const inputClass = 'wc-settings-input mt-1.5 w-full'
function HostEditor({ host, onClose, onSave }: { host?: RemoteHostSnapshot; onClose: () => void; onSave: (input: RemoteHostInput) => Promise<void> }) {
  const [name, setName] = useState(host?.name ?? '')
  const [address, setAddress] = useState(host?.address ?? '')
  const [relay, setRelay] = useState(host?.relay ?? DEFAULT_HOST_RELAY)
  const [port, setPort] = useState(host?.port ?? 48221)
  const [pending, setPending] = useState(false)
  return <HostDialog title={host ? '编辑主机连接' : '导出 Windows 连接包'} description="对方无需安装 WhyCode。公网节点为社区提供，可修改；局域网可直接填写对方 IP。" pending={pending} onClose={onClose}>
    <form className="mt-4 space-y-4" onSubmit={event => { event.preventDefault(); if (pending) return; setPending(true); void onSave({ name, address, relay, port }).finally(() => setPending(false)) }}>
      <fieldset disabled={pending} className="space-y-4">
      <label className="block text-sm">名称<input className={inputClass} value={name} onChange={e => setName(e.target.value)} required maxLength={100} placeholder="家里的电脑" /></label>
      <label className="block text-sm">局域网地址 <span className="text-[var(--wc-faint)]">可选</span><input className={inputClass} value={address} onChange={e => setAddress(e.target.value)} placeholder="留空则通过公网连接" /></label>
      <details className="text-sm"><summary className="wc-focus-ring cursor-pointer text-[var(--wc-muted)]">连接选项</summary><div className="mt-3 space-y-3">
        <label className="block">公网节点<input className={inputClass} value={relay} onChange={e => setRelay(e.target.value)} placeholder="tcp://主机:端口" /></label>
        <label className="block">远端端口<input className={inputClass} type="number" min={1024} max={65535} value={port} onChange={e => setPort(Number(e.target.value))} /></label>
      </div></details>
      {host && <p className="text-xs leading-5 text-[var(--wc-muted)]">切换局域网 / 公网，或更换节点、端口后，请同步修改对方 connection.json 中的 lan、relay、port 并重新运行。局域网使用 lan: true，公网使用 lan: false。</p>}
      <div className="flex justify-end gap-2 pt-1"><SettingsButton onClick={onClose}>取消</SettingsButton><SettingsButton type="submit" variant="primary" disabled={!name.trim()}>{pending ? '正在处理…' : host ? '保存' : '导出连接包'}</SettingsButton></div>
      </fieldset>
    </form>
  </HostDialog>
}
function HostProject({ host, onClose, onStart }: { host: RemoteHostSnapshot; onClose: () => void; onStart: (directory: string) => Promise<void> }) {
  const [directory, setDirectory] = useState(''); const [pending, setPending] = useState(false)
  return <HostDialog title={`在 ${host.name} 上开始`} description="默认使用独立工作文件夹，也可以填写对方电脑上的现有路径。" pending={pending} onClose={onClose}>
    <form className="mt-4" onSubmit={event => { event.preventDefault(); if (pending) return; setPending(true); void onStart(directory.trim()).finally(() => setPending(false)) }}>
      <fieldset disabled={pending}>
      <label className="block text-sm">工作文件夹<input className={inputClass} value={directory} onChange={e => setDirectory(e.target.value)} placeholder="留空使用默认工作文件夹" /></label>
      <div className="mt-5 flex justify-end gap-2"><SettingsButton onClick={onClose}>取消</SettingsButton><SettingsButton type="submit" variant="primary" disabled={pending}>开始会话</SettingsButton></div>
      </fieldset>
    </form>
  </HostDialog>
}
function HostDialog({ title, description, pending, onClose, children }: { title: string; description: string; pending: boolean; onClose: () => void; children: React.ReactNode }) {
  return <Dialog.Root open onOpenChange={open => { if (!open && !pending) onClose() }}><Dialog.Portal><Dialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" /><Dialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] max-h-[90vh] w-[min(92vw,480px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto p-5 outline-none"><Dialog.Title className="break-words text-base font-semibold">{title}</Dialog.Title><Dialog.Description className="mt-2 text-sm leading-6 text-[var(--wc-muted)]">{description}</Dialog.Description>{children}</Dialog.Content></Dialog.Portal></Dialog.Root>
}
