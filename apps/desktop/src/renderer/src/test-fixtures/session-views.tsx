import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ConversationFeedbackContext } from '../conversation-feedback.tsx'
import { SessionDeleteDialog } from '../session-delete-dialog.tsx'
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
        {headerTarget ? <SshHeader target={headerTarget} /> : <SshSettings onSelectProject={async () => false} />}
      </ConversationFeedbackContext.Provider>
    </StrictMode>,
  )
}

export function showFailedDeletion(sessionId: string) {
  root.render(<SessionDeleteDialog sessionId={sessionId} workspaceMode="ssh" remoteFailure="failed" error="服务器未响应"
    onDelete={window.whycode.deleteSession} onClose={() => root.render(null)} onError={fail} />)
}
