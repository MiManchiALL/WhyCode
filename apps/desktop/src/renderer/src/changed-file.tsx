import { ChevronRight, Download, FolderOpen, PanelRightOpen } from 'lucide-react'
import { useContext, useId, type ReactNode } from 'react'
import type { RightPanelPage } from './right-panel-state.ts'
import { ChangeCounts, ChangedFilePath } from './file-change-summary.tsx'
import { fileIcon } from './file-preview-controls.tsx'
import { serverViewId } from '../../shared/workspace.ts'
import type { SshServerView } from '@whycode/core/ssh'
import { CodeReviewContext } from './code-review.tsx'
import { changePathKey, fileName } from './local-files.ts'
import { useWorkspaceFileAction } from './use-workspace-file-action.ts'

export function ChangedFile({ runtimeId, projectDir, remote, onOpenPage, change, expanded, onToggle, children, label, heading }: {
  runtimeId: string; projectDir: string | null; remote?: boolean; onOpenPage: (page: RightPanelPage) => void
  change: { path: string; added?: number; removed?: number; ssh?: SshServerView }; expanded: boolean; onToggle: () => void
  children: ReactNode; label?: string; heading?: ReactNode
}) {
  const id = useId()
  const name = fileName(change.path)
  const Icon = fileIcon(name)
  const { ssh } = change
  const action = useWorkspaceFileAction(ssh ? serverViewId(runtimeId, ssh) : runtimeId, change.path)
  const review = useContext(CodeReviewContext)
  return <section className="wc-changes-file" data-expanded={expanded} data-change-path={changePathKey(change)}>
    <div className="wc-changes-file-heading">
      {heading ?? <button type="button" className="wc-changes-file-trigger wc-focus-ring" onClick={onToggle}
        title={label ? `${change.path}\n${label}` : change.path} aria-expanded={expanded} aria-controls={expanded ? id : undefined} aria-label={`查看 ${change.path} 的改动`}>
        <ChevronRight size={13} className="wc-changes-chevron shrink-0" aria-hidden="true" />
        <Icon size={14} className="shrink-0 text-[var(--wc-muted)]" aria-hidden="true" />
        {ssh && <span className="max-w-[28%] truncate">{ssh.label}</span>}
        <ChangedFilePath path={change.path} projectDir={ssh?.workingDirectory ?? projectDir} />
        {label && <span className="wc-git-file-label">{label}</span>}
        {change.added !== undefined && change.removed !== undefined && <ChangeCounts added={change.added} removed={change.removed} />}
      </button>}
      <div className="wc-changes-file-actions">
        <button type="button" className="wc-preview-action" title="在标签页中打开文件" aria-label={`在标签页中打开 ${name}`}
          onClick={() => onOpenPage({ kind: 'file', ssh, path: change.path, name, source: { kind: 'current' }, previewMode: 'code' })}>
          <PanelRightOpen size={14} />
        </button>
        <button type="button" className="wc-preview-action" title={remote ? '保存到本机' : '在文件夹中显示'} aria-label={`${remote ? '保存到本机' : '在文件夹中显示'} ${name}`}
          disabled={action.pending} aria-busy={action.pending} onClick={() => void action.run(remote ? 'save' : 'reveal')}>
          {remote ? <Download size={14} /> : <FolderOpen size={14} />}
        </button>
      </div>
    </div>
    {expanded && <div id={id} className="wc-changes-file-diff">
      <CodeReviewContext value={review && ssh ? { ...review, workspace: ssh.workingDirectory, sshTarget: ssh.label } : review}>
        {children}
      </CodeReviewContext>
    </div>}
  </section>
}
