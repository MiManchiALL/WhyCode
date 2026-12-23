import { StrictMode, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ConversationFeedbackContext, ConversationFeedbackToast, useConversationFeedbackState } from '../conversation-feedback.tsx'
import { ConnectionSettingsPanel } from '../connection-settings-panel.tsx'
import { RetainedWorkspaceCleanup } from '../retained-workspace-cleanup.ts'
import { SessionDeleteDialog } from '../session-delete-dialog.tsx'
import { SshActionsProvider } from '../ssh-actions.tsx'
import { SshSettings } from '../ssh-settings.tsx'
import { SshWorkspaceStatus } from '../ssh-workspace-status.tsx'
import { useSshWorkspaceConnection } from '../use-ssh-workspace-connection.ts'
import '../styles.css'

export { SessionViews } from '../session-views.ts'

const root = createRoot(document.getElementById('root')!)

const fail = (message: string) => { throw new Error(message) }
function SshHeader({ target }: { target: string }) {
  const { connection, loading } = useSshWorkspaceConnection(target, fail)
  return <SshWorkspaceStatus connection={connection} loading={loading} />
}

export function showSettings(headerTarget?: string) {
  root.render(
    <StrictMode>
      <ConversationFeedbackContext.Provider value={() => {}}>
        <SshActionsProvider>
          {headerTarget ? <SshHeader target={headerTarget} /> : <SshSettings onSelectProject={async () => false} />}
        </SshActionsProvider>
      </ConversationFeedbackContext.Provider>
    </StrictMode>,
  )
}

function SshNavigation() {
  const [settings, setSettings] = useState(true)
  const [target, setTarget] = useState<string | null>(null)
  const [cleanup] = useState(() => new RetainedWorkspaceCleanup(async () => {}, fail))
  const { conversationFeedback, showConversationFeedback, dismissConversationFeedback, clearSessionFeedback } = useConversationFeedbackState()
  return <ConversationFeedbackContext value={showConversationFeedback}>
    <SshActionsProvider>
      <main>
        {!settings && <button onClick={() => setSettings(true)}>打开设置</button>}
        <button onClick={() => { clearSessionFeedback(); setTarget(target ? null : 'fixture') }}>切换会话</button>
        {target ? <SshHeader target={target} /> : <p>当前对话</p>}
      </main>
      {settings && <ConnectionSettingsPanel initialSection="ssh" mcpProject={null} workspaceCleanup={cleanup}
        conversationFontSize={14} onConversationFontSizeChange={() => {}}
        completionSound={{ enabled: false, setEnabled: () => {}, preview: () => {} }}
        onError={fail} onClose={() => setSettings(false)} onChanged={() => {}} onStartSession={async () => false} />}
      {conversationFeedback && <ConversationFeedbackToast key={conversationFeedback.id} feedback={conversationFeedback}
        floating={settings || conversationFeedback.floating} onDismiss={dismissConversationFeedback} />}
    </SshActionsProvider>
  </ConversationFeedbackContext>
}

export function showSshNavigation() {
  root.render(<StrictMode><SshNavigation /></StrictMode>)
}

export function showFailedDeletion(sessionId: string) {
  root.render(<SessionDeleteDialog sessionId={sessionId} workspaceMode="ssh" remoteFailure="failed" error="服务器未响应"
    onDelete={window.whycode.deleteSession} onClose={() => root.render(null)} onError={fail} />)
}
