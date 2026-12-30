import { useEffect, useState } from 'react'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import { X } from 'lucide-react'
import type { WorkspaceDeletionPreview } from '../../shared/workspace-lifecycle.ts'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import type { DeleteSessionOptions, DeleteSessionResult, RemoteCleanupFailure } from '../../shared/session.ts'

interface Props {
  sessionId: string
  workspaceMode?: RuntimeWorkspace['mode']
  initialDeleteDirectory?: boolean
  error?: string
  remoteFailure?: RemoteCleanupFailure
  cleanedScratchIds?: string[]
  onClose: () => void
  onDelete: (sessionId: string, options: DeleteSessionOptions) => Promise<DeleteSessionResult | null>
  onError: (message: string) => void
}

export function SessionDeleteDialog({ sessionId, workspaceMode, initialDeleteDirectory, error, remoteFailure, cleanedScratchIds, onClose, onDelete, onError }: Props) {
  const [preview, setPreview] = useState<WorkspaceDeletionPreview | null>(null)
  const [choice, setChoice] = useState(initialDeleteDirectory)
  const hostDefault = preview?.disposition === 'host-default'
  const title = !remoteFailure ? '删除这个会话？' : initialDeleteDirectory ? '远端文件未清理' : '远端临时文件未清理'
  const optional = hostDefault || preview?.disposition === 'optional'
  const deleteDirectory = optional && (choice ?? hostDefault)
  const showScratchId = (remoteFailure && !cleanedScratchIds && workspaceMode === 'ssh') || (preview?.disposition === 'unverified' && !workspaceMode)
  useEffect(() => {
    let cancelled = false
    void window.whycode.previewSessionDeletion(sessionId).then(result => {
      if (cancelled) return
      if (!result.ok) throw new Error(result.error)
      setPreview(result.value)
    }).catch(error => {
      if (cancelled) return
      onError(`无法确认删除范围：${error instanceof Error ? error.message : String(error)}`)
      onClose()
    })
    return () => { cancelled = true }
  }, [sessionId, onError, onClose])

  const submit = (remoteCleanup: DeleteSessionOptions['remoteCleanup']) => {
    onClose()
    void onDelete(sessionId, { deleteDirectory: remoteCleanup === 'required' && deleteDirectory, remoteCleanup, ...(remoteCleanup === 'required' && cleanedScratchIds ? { cleanedScratchIds } : {}) })
  }

  return (
    <AlertDialog.Root open onOpenChange={open => { if (!open) onClose() }}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
        <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] max-h-[90vh] w-[min(92vw,460px)] -translate-x-1/2 -translate-y-1/2 overflow-y-auto p-5 outline-none">
          <div className="flex items-center justify-between gap-3">
            <AlertDialog.Title className="text-base font-semibold">{title}</AlertDialog.Title>
            <AlertDialog.Cancel aria-label="关闭" className="wc-focus-ring rounded-lg p-1 text-[var(--wc-muted)] hover:bg-black/[0.04]"><X size={16} /></AlertDialog.Cancel>
          </div>
          <AlertDialog.Description className="mt-2 text-sm leading-5 text-[var(--wc-muted)]">
            {remoteFailure ? '会话已保留。仅删除本地会话会保留远端文件，之后不会自动重试。' : description(preview, deleteDirectory)}
          </AlertDialog.Description>
          {remoteFailure && error && <p className="mt-2 max-h-32 overflow-y-auto whitespace-pre-wrap break-words text-xs leading-5 text-[var(--wc-muted)]">
            {error}
          </p>}
          {showScratchId && <p className="mt-3 text-xs leading-5 text-[var(--wc-muted)]">
            SSH 会话可在连接菜单的“管理会话临时文件”中按此 ID 核对。
            <code className="block select-all break-all">{sessionId}</code>
          </p>}
          {optional && remoteFailure !== 'connection-missing' && <label className="mt-3 flex cursor-pointer items-center gap-2 text-sm" title={preview?.directory ?? undefined}>
            <input type="checkbox" className="wc-focus-ring accent-[var(--wc-sage-ink)]" checked={deleteDirectory} onChange={event => setChoice(event.target.checked)} />
            {hostDefault ? '同时删除默认项目文件夹及其中的文件' : '同时删除工作目录及其中的文件'}
          </label>}
          {deleteDirectory && preview?.warning && <p className="mt-2 text-xs leading-5 text-[var(--wc-danger)]">{preview.warning}</p>}
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <AlertDialog.Cancel asChild><button className="wc-focus-ring rounded-xl border border-[var(--wc-line)] px-3 py-2 text-sm">取消</button></AlertDialog.Cancel>
            {remoteFailure && <button className="wc-focus-ring rounded-xl border border-[var(--wc-line)] px-3 py-2 text-sm text-[var(--wc-danger)]" onClick={() => submit('skip')}>
              仅删除本地会话
            </button>}
            {remoteFailure !== 'connection-missing' &&
              <button disabled={!preview} className="wc-focus-ring rounded-xl bg-[var(--wc-danger)] px-3 py-2 text-sm text-white disabled:opacity-40" onClick={() => submit('required')}>
                {cleanedScratchIds ? '重试失败项' : remoteFailure ? '重试' : '删除'}
              </button>
            }
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  )
}

function description(preview: WorkspaceDeletionPreview | null, deleteDirectory: boolean): string {
  if (!preview) return '正在确认删除范围…'
  const message = '会话记录和临时文件将永久删除。'
  switch (preview.disposition) {
    case 'unverified': return `仅删除本机会话记录和本地临时文件，保留项目文件。${preview.warning ?? ''}`
    case 'shared': return message + '其他会话仍在使用的项目文件会保留。'
    case 'empty': return message + '空工作目录会一并清理。若目录被占用，将保留在“设置 → 保留工作区”中。'
    case 'missing': return message
    default: return deleteDirectory ? message : message + '项目文件会保留。'
  }
}
