import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ConversationFeedbackContext } from '../conversation-feedback.tsx'
import { SessionDeleteDialog } from '../session-delete-dialog.tsx'
import { SshSettings } from '../ssh-settings.tsx'
import '../styles.css'

export { SessionViews } from '../session-views.ts'

const root = createRoot(document.getElementById('root')!)

export function showSettings() {
  root.render(
    <StrictMode>
      <ConversationFeedbackContext.Provider value={() => {}}>
        <SshSettings onSelectProject={async () => false} />
      </ConversationFeedbackContext.Provider>
    </StrictMode>,
  )
}

export function showFailedDeletion(sessionId: string) {
  root.render(<SessionDeleteDialog sessionId={sessionId} workspaceMode="ssh" remoteFailure="failed" error="服务器未响应"
    onDelete={window.whycode.deleteSession} onClose={() => root.render(null)} onError={message => { throw new Error(message) }} />)
}
