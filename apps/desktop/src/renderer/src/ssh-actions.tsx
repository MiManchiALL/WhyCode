import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from 'react'
import * as AlertDialog from '@radix-ui/react-alert-dialog'
import type { SshConnection, SshConnectionSnapshot, SshRequest } from '../../shared/ssh.ts'
import { useConversationFeedback } from './conversation-feedback.tsx'
import { SettingsButton } from './settings-layout.tsx'
import { SshConnectionEditor } from './ssh-connection-editor.tsx'
import { SshReleaseDialog, type SshReleaseDialogState } from './ssh-release-dialog.tsx'

type ConnectionRequest = Extract<SshRequest, { action: 'connect' | 'disconnect' | 'remove' | 'remove-local' }>
type Prompt =
  | { kind: 'release'; state: SshReleaseDialogState }
  | { kind: 'credentials'; connection: SshConnection; purpose: 'connect' | 'remove' | 'skills'; error?: string; resume: (saved: SshConnectionSnapshot) => void }
  | { kind: 'confirm'; title: string; description: string; action: string; run: () => void }

const PromptContext = createContext<((prompt: Prompt) => void) | null>(null)

/** 操作可跨设置分类和会话继续。多个服务器同时返回时，后来的确认不能覆盖正在处理的选择。 */
export function SshActionsProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<{ id: number; prompt: Prompt }[]>([])
  const sequence = useRef(0)
  const ask = useCallback((prompt: Prompt) => {
    const item = { id: ++sequence.current, prompt }
    setQueue(current => [...current, item])
  }, [])
  const current = queue[0]
  return <PromptContext value={ask}>
    {children}
    {current && <SshActionDialog key={current.id} prompt={current.prompt} onClose={() => setQueue(items => items.slice(1))} />}
  </PromptContext>
}

export function useSshActions() {
  const ask = useContext(PromptContext)
  if (!ask) throw new Error('SSH actions require an application provider')
  const feedback = useConversationFeedback()
  const run = async (connection: SshConnection, request: ConnectionRequest) => {
    try {
      const result = await window.whycode.ssh(request)
      if (!result.ok) {
        if (result.credentialsRequired && (request.action === 'connect' || request.action === 'remove')) {
          ask({ kind: 'credentials', connection, purpose: request.action, error: connection.hasSecret ? result.error : undefined,
            resume: saved => void run(saved, request) })
          return
        }
        if (request.action === 'remove') {
          ask({ kind: 'release', state: { connection, error: result.error, modifiedSkills: result.modifiedSkills } })
          return
        }
        throw new Error(result.error)
      }
      if (result.connect?.status === 'trust-required') {
        const trust = result.connect
        ask({ kind: 'confirm', title: '信任此服务器？', description: `${trust.host}\n服务器指纹：\n${trust.fingerprint}`, action: '信任并连接',
          run: () => void run(connection, { action: 'connect', id: connection.id, fingerprint: trust.fingerprint }) })
        return
      }
      const messages = { connect: 'SSH 已连接', disconnect: 'SSH 已断开', remove: 'SSH 连接已删除', 'remove-local': '本地配置已删除，远端文件已保留' }
      const preserved = result.preservedSkills?.length ?? 0
      feedback('success', preserved ? `SSH 连接已删除，保留了 ${preserved} 个在远端修改过的 Skill` : messages[request.action], true)
    } catch (error) {
      feedback('error', error instanceof Error ? error.message : String(error), true)
    }
  }
  const disconnect = (connection: SshConnectionSnapshot) => {
    const stop = () => void run(connection, { action: 'disconnect', id: connection.id })
    if (connection.status === 'connecting') return stop()
    ask({ kind: 'confirm', title: '断开 SSH 连接？', description: '停止此连接下正在运行的命令和终端。连接配置、远端组件和文件全部保留。再次点击“连接”后恢复使用。', action: '确认', run: stop })
  }
  return {
    connect: (connection: SshConnection) => void run(connection, { action: 'connect', id: connection.id }),
    disconnect,
    remove: (connection: SshConnection) => ask({ kind: 'release', state: { connection } }),
    run,
    ask,
  }
}

function SshActionDialog({ prompt, onClose }: { prompt: Prompt; onClose: () => void }) {
  const { run } = useSshActions()
  const removeLocal = (connection: SshConnection) => void run(connection, { action: 'remove-local', id: connection.id })
  if (prompt.kind === 'release') {
    const { connection } = prompt.state
    return <SshReleaseDialog state={prompt.state} onClose={onClose}
      onConfirm={options => void run(connection, { action: 'remove', id: connection.id, ...options })}
      onRemoveLocal={() => removeLocal(connection)} />
  }
  if (prompt.kind === 'credentials') {
    return <SshConnectionEditor connection={prompt.connection} purpose={prompt.purpose} credentialError={prompt.error}
      onClose={onClose} onSaved={saved => { onClose(); prompt.resume(saved) }}
      onRemoveLocal={prompt.purpose === 'remove' ? () => { onClose(); removeLocal(prompt.connection) } : undefined} />
  }
  return <AlertDialog.Root open onOpenChange={open => { if (!open) onClose() }}><AlertDialog.Portal>
    <AlertDialog.Overlay className="wc-dialog-overlay fixed inset-0 z-[90] bg-black/20 backdrop-blur-[1px]" />
    <AlertDialog.Content className="wc-dialog-card wc-menu-surface fixed left-1/2 top-1/2 z-[91] w-[min(92vw,520px)] -translate-x-1/2 -translate-y-1/2 p-5 outline-none">
      <AlertDialog.Title className="text-base font-semibold">{prompt.title}</AlertDialog.Title>
      <AlertDialog.Description className="mt-3 whitespace-pre-wrap break-all text-sm leading-6 text-[var(--wc-muted)]">{prompt.description}</AlertDialog.Description>
      <div className="mt-5 flex justify-end gap-2">
        <AlertDialog.Cancel asChild><SettingsButton>取消</SettingsButton></AlertDialog.Cancel>
        <AlertDialog.Action asChild><SettingsButton variant="primary" onClick={prompt.run}>{prompt.action}</SettingsButton></AlertDialog.Action>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Portal></AlertDialog.Root>
}
