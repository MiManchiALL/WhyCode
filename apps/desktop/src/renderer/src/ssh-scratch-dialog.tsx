import { useCallback, useEffect, useState } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import { Folder, Loader2, RefreshCw, X } from 'lucide-react'
import type { SshConnectionSnapshot, SshRequest, SshScratchEntry, SshScratchListing } from '../../shared/ssh.ts'
import { SettingsButton } from './settings-layout.tsx'
import { SshConnectionEditor } from './ssh-connection-editor.tsx'
import { useRefreshFeedback } from './use-refresh-feedback.ts'

type Candidate = Extract<SshScratchEntry, { revision: string }>
type Operation = Extract<SshRequest, { action: 'scratch-remove' | 'save' }>

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${(bytes / 1024 ** 2).toFixed(2)} MiB`
}

function label(entry: SshScratchEntry): string {
  switch (entry.status) {
    case 'referenced': return `本机已关联 · ${entry.reason}`
    case 'protected': return `已保护 · ${entry.reason}`
    case 'unreferenced': return '本机未关联'
    case 'irregular': return '本机未关联 · 目录名异常'
  }
}

export function SshScratchDialog({ connection, onClose }: { connection: SshConnectionSnapshot; onClose: () => void }) {
  const [listing, setListing] = useState<SshScratchListing | null>(null)
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState<Candidate | null>(null)
  const [credentials, setCredentials] = useState(false)
  const [pending, setPending] = useState<'read' | 'write' | null>('read')
  const [error, setError] = useState<string | null>(null)
  const busy = pending !== null
  const refreshing = useRefreshFeedback(busy)

  const run = useCallback(async (operation?: Operation) => {
    setPending(operation ? 'write' : 'read')
    setError(null)
    setSelection(null)
    try {
      if (operation) {
        const result = await window.whycode.ssh(operation)
        setCredentials(false)
        if (!result.ok) {
          if (result.credentialsRequired) setCredentials(true)
          throw new Error(result.error)
        }
        if (operation.action === 'scratch-remove') {
          setListing(current => current && { ...current, entries: current.entries.filter(row => row.name !== operation.selection.name) })
          return
        }
        setPending('read')
      }
      const result = await window.whycode.ssh({ action: 'scratch-list', id: connection.id })
      if (!result.ok) {
        if (result.credentialsRequired) setCredentials(true)
        throw new Error(result.error)
      }
      if (!result.scratch) throw new Error('未收到远端临时文件列表，请刷新')
      setListing(result.scratch)
    } catch (cause) {
      setListing(null)
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally { setPending(null) }
  }, [connection.id])

  useEffect(() => {
    let cancelled = false
    queueMicrotask(() => { if (!cancelled) void run() })
    return () => { cancelled = true }
  }, [run])

  const close = async () => {
    if (pending === 'write') return
    if (pending === 'read') {
      try {
        const result = await window.whycode.ssh({ action: 'scratch-cancel' })
        if (!result.ok) throw new Error(result.error)
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        return
      }
    }
    onClose()
  }

  const entries = listing?.entries ?? []
  const candidates = entries.filter(entry => 'revision' in entry)
  const filter = query.trim().toLowerCase()
  const visible = filter ? entries.filter(row => row.name.toLowerCase().includes(filter)
    || (row.status === 'referenced' && row.reason.toLowerCase().includes(filter))) : entries
  return <>
    <Dialog.Root open onOpenChange={open => { if (!open) void close() }}><Dialog.Portal>
      <Dialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
      <Dialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] flex max-h-[85vh] w-[min(92vw,640px)] -translate-x-1/2 -translate-y-1/2 flex-col p-5 outline-none"
        onEscapeKeyDown={event => { if (event.isComposing) event.preventDefault() }} onInteractOutside={event => event.preventDefault()}>
        <div className="flex items-center justify-between gap-3">
          <Dialog.Title className="text-base font-semibold">管理会话临时文件</Dialog.Title>
          <Dialog.Close asChild><button disabled={pending === 'write'} aria-label="关闭临时文件管理" className="wc-focus-ring rounded-lg p-1.5 hover:bg-black/[0.05]"><X size={17} /></button></Dialog.Close>
        </div>
        <Dialog.Description className="mt-2 break-all text-sm text-[var(--wc-muted)]">
          {connection.username}@{connection.host}:{connection.port}
          {listing && <span className="mt-1 block font-mono text-xs">{listing.directory}</span>}
        </Dialog.Description>
        {candidates.length > 0 && <p className="mt-4 text-sm leading-5">本机未关联的目录仍可能由其他设备或任务使用。请核实后再逐项删除。</p>}
        {entries.length > 0 && <p className="mt-2 text-xs text-[var(--wc-muted)]">共 {entries.length} 项 · 本机未关联 {candidates.length} 项（{size(candidates.reduce((total, entry) => total + entry.bytes, 0))}）</p>}
        <div className="wc-scrollbar mt-3 overflow-y-auto rounded-xl border border-[var(--wc-line)]" aria-busy={busy}>
          {visible.map(row => <div key={row.name} className="flex items-center gap-3 border-b border-[var(--wc-line)] px-4 py-2.5 last:border-b-0">
            <Folder size={17} className="shrink-0 text-[var(--wc-faint)]" />
            <div className="min-w-0 flex-1">
              <div className="break-all font-mono text-xs">{row.name}</div>
              <div className="mt-1 flex flex-wrap gap-x-2 text-xs leading-5 text-[var(--wc-muted)]">
                <span className={row.status === 'irregular' ? 'text-[var(--wc-danger)]' : 'truncate'} title={label(row)}>{label(row)}</span>
                {row.bytes !== undefined && <span title={`${row.bytes} 字节`}>{row.files} 个文件 · {size(row.bytes)}</span>}
              </div>
            </div>
            {'revision' in row && <SettingsButton disabled={busy} aria-label={`删除 ${row.name}`} onClick={() => setSelection(row)}>删除</SettingsButton>}
          </div>)}
          {error !== null && <p role="alert" className="grid min-h-28 place-items-center break-words px-4 py-8 text-center text-sm text-[var(--wc-danger)]">{error}</p>}
          {error === null && !visible.length && <div className="flex min-h-28 items-center justify-center gap-2 px-4 py-8 text-sm text-[var(--wc-muted)]">
            {busy ? <><Loader2 size={16} className="animate-spin" />正在统计临时文件…</>
              : entries.length ? '没有匹配的目录' : '没有会话临时文件'}
          </div>}
        </div>
        <div className="mt-4 flex justify-end gap-3">
          {entries.length > 0 && <input type="search" className="wc-settings-input min-w-0 flex-1 text-sm"
            aria-label="查找临时目录" placeholder="按会话 ID、目录名或会话名查找" value={query} onChange={event => setQuery(event.target.value)} />}
          <SettingsButton disabled={refreshing.busy} aria-busy={refreshing.busy} onClick={() => void refreshing.run(() => run())}>
            <RefreshCw size={14} className={refreshing.busy ? 'animate-spin' : ''} />刷新
          </SettingsButton>
        </div>
      </Dialog.Content>
    </Dialog.Portal></Dialog.Root>
    {selection && listing && <AlertDialog.Root open onOpenChange={open => { if (!open) setSelection(null) }}><AlertDialog.Portal>
      <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[95] bg-black/20" />
      <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[96] w-[min(92vw,500px)] -translate-x-1/2 -translate-y-1/2 p-5 outline-none">
        <AlertDialog.Title className="text-base font-semibold">永久删除这个远端目录？</AlertDialog.Title>
        <AlertDialog.Description className="mt-3 text-sm leading-6 text-[var(--wc-muted)]">
          {selection.status === 'irregular' && '目录名异常，无法确认由哪个会话创建。'}请确认其他设备和任务都不再使用此目录。删除后无法恢复。
        </AlertDialog.Description>
        <div className="mt-3 break-all rounded-xl bg-black/[0.03] p-3 text-xs leading-5">
          {connection.username}@{connection.host}:{connection.port}
          <div className="font-mono">{listing.directory}/<span className="inline-block max-w-full">{selection.name}</span></div>
          {selection.files} 个文件 · {size(selection.bytes)}
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <AlertDialog.Cancel asChild><SettingsButton>取消</SettingsButton></AlertDialog.Cancel>
          <AlertDialog.Action asChild><SettingsButton variant="danger" onClick={() => void run({
            action: 'scratch-remove', id: connection.id, selection: { name: selection.name, revision: selection.revision },
          })}>确认删除</SettingsButton></AlertDialog.Action>
        </div>
      </AlertDialog.Content>
    </AlertDialog.Portal></AlertDialog.Root>}
    {credentials && <SshConnectionEditor connection={connection} purpose="scratch" onClose={() => setCredentials(false)}
      onSave={value => run({ action: 'save', connection: value })} />}
  </>
}
