import { FileDiff, RefreshCw } from 'lucide-react'
import type { RuntimeWorkspace } from '../../shared/workspace.ts'
import type { GitActionAccess, GitData } from './git-data.ts'
import { GitNotFound } from './git-not-found.tsx'
import { GitChangeCounts } from './file-change-summary.tsx'
import { GitActions } from './git-actions.tsx'
import { useRefreshFeedback } from './use-refresh-feedback.ts'

export function GitEnvironment({ runtimeId, workspace, data, access, onOpen }: {
  runtimeId: string; workspace: RuntimeWorkspace; data: GitData; access: GitActionAccess; onOpen: () => void
}) {
  const refresh = useRefreshFeedback(data.loading)
  const repo = data.snapshot?.repository
  const changes = data.snapshot?.changes
  if (workspace.mode === 'none' || workspace.mode.startsWith('pending-')) return null
  if (data.unavailableReason || !repo) return <div className="px-2 text-xs text-[var(--wc-faint)]">
    {data.unavailableReason ?? (data.error ? <button className="wc-focus-ring flex w-full items-center gap-1 text-left" disabled={refresh.busy} aria-busy={refresh.busy}
      onClick={() => void refresh.run(data.refresh)} title={data.error}><RefreshCw size={12} className={`shrink-0 ${refresh.busy ? 'animate-spin' : ''}`} />Git 读取失败，点击重试</button>
      : data.snapshot?.status === 'git-not-found' ? <GitNotFound loading={data.loading} onRetry={data.refresh} />
        : data.loading ? '正在读取仓库…' : '当前目录不是 Git 仓库')}
  </div>
  return <div className="wc-git-environment">
    <div className="wc-git-repository" title={`${repo.root}\n${repo.branch ?? repo.head ?? '尚无提交'}${repo.upstream ? `\n${repo.upstream.ref}: 领先 ${repo.ahead} · 落后 ${repo.behind}` : ''}${repo.conflicts ? `\n${repo.conflicts} 个冲突` : ''}`}>
      <span className="min-w-0 flex-1 truncate font-medium">{repo.name}</span>
      <span className="wc-git-branch-label">{repo.branch ?? `HEAD · ${repo.head?.slice(0, 7)}`}</span>
    </div>
    <div className="wc-git-change-row">
      <button type="button" className="wc-menu-item min-w-0 flex-1" onClick={onOpen}
        title={changes ? `当前工作区相对 ${changes.baseLabel} 的变化（含未提交）${changes.truncated ? '；清单已截断，统计仅覆盖已列出的文件' : ''}${changes.untracked ? '；行数不包含未跟踪文件' : ''}` : '查看仓库变更'}>
        <FileDiff size={14} className="shrink-0" /><span className="min-w-0 flex-1 text-left">变更</span>
        <span className="wc-git-change-counts">
          {changes ? <GitChangeCounts changes={changes} /> : <span className="text-xs text-[var(--wc-faint)]">查看</span>}
        </span>
      </button>
      <GitActions key={runtimeId} runtimeId={runtimeId} repository={repo} access={access} loading={data.loading} error={data.error} onChanged={data.refresh} />
    </div>
    {(data.error || data.snapshot?.changesError) && <button type="button" className="wc-git-read-error" disabled={refresh.busy} aria-busy={refresh.busy} onClick={() => void refresh.run(data.refresh)}
      title={data.error ?? data.snapshot?.changesError ?? ''}><RefreshCw size={12} className={refresh.busy ? 'animate-spin' : ''} />读取未完成，点击重试</button>}
  </div>
}
