import { gitPushTarget, type GitMutation, type GitRepositoryInfo } from '../shared/git.ts'
import { GitRepository } from './git-repository.ts'
import { gitPushProxyArgs, type SystemProxyResolver } from './git-proxy.ts'

export async function mutateGitRepository(
  repo: GitRepository,
  mutation: GitMutation,
  resolveProxy?: SystemProxyResolver,
): Promise<string> {
  const info = await repo.info()
  if (info.head !== mutation.expectedHead || info.branch !== mutation.expectedBranch) {
    throw new Error('当前分支或提交已变化，请刷新后再操作')
  }
  const action = mutation.action
  if (info.conflicts) throw new Error('仓库存在未解决的冲突，请先在文件中处理冲突')
  switch (action.kind) {
    case 'create': {
      const name = action.name.trim()
      if (name.startsWith('-') || name.includes('@{')) throw new Error('分支名称无效')
      await repo.text(['check-ref-format', '--branch', name], '校验分支名称')
      await repo.text(['switch', '-c', name], '创建并切换分支', { readOnly: false })
      return `已切换到 ${name}`
    }
    case 'switch': {
      const branch = info.refs.find(ref => ref.ref === action.ref)
      if (!branch) throw new Error('分支已不存在，请刷新后重试')
      let local = branch.remote ? null : branch.name
      if (branch.remote) {
        const tracking = (await repo.text(['for-each-ref', '--format=%(refname:short)%00%(upstream)', 'refs/heads'], '读取跟踪分支'))
          .trimEnd().split('\n').map(line => line.split('\0')).filter(([, upstream]) => upstream === branch.ref)
        if (tracking.length > 1) throw new Error('有多个本地分支跟踪此远端分支，请直接选择本地分支')
        local = tracking[0]?.[0] ?? null
      }
      await repo.text(local ? ['switch', '--', local] : ['switch', '--track', '--', branch.ref], '切换分支', { readOnly: false })
      return `已切换到 ${local ?? branch.name}`
    }
    case 'commit': {
      if (!info.branch) throw new Error('请先创建分支，再保存提交')
      if (action.scope === 'all') await repo.text(['add', '-A', '--', '.'], '暂存全部改动', { readOnly: false })
      await repo.text(['commit', '-m', action.message], '提交', { readOnly: false, timeoutMs: 180_000 })
      return '已提交改动'
    }
    case 'push': {
      if (!info.branch || !info.head) throw new Error('请先创建分支并提交改动')
      if (!info.remotes.includes(action.remote)) throw new Error('所选远端已不存在，请刷新后重试')
      const target = gitPushTarget(info.branch, action.remote, info.upstream)
      if (target !== action.targetRef) throw new Error('推送目标已变化，请刷新后再操作')
      const proxyArgs = resolveProxy ? await gitPushProxyArgs(repo, action.remote, resolveProxy) : []
      await repo.text([...proxyArgs, 'push', '--porcelain', '--', action.remote, `${info.head}:${target}`],
        '推送', { readOnly: false, timeoutMs: 180_000 })
      if (info.upstream?.remote !== action.remote
        && !await trackPushedBranch(repo, info.branch, action.remote, target, info.upstream)) {
        return `已推送 ${info.branch}。本地分支或跟踪关系已变化，已保留当前设置。`
      }
      return `已推送 ${info.branch}`
    }
  }
}

// 以提交哈希推送时 Git 的 -u 无法设置上游。写入远端原始引用以支持自定义 fetch 映射。
async function trackPushedBranch(
  repo: GitRepository, branch: string, remote: string, target: string, previous: GitRepositoryInfo['upstream'],
): Promise<boolean> {
  try {
    const localRef = `refs/heads/${branch}`
    const tracking = await repo.text(['for-each-ref', '--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)', localRef], '读取跟踪分支')
    if (tracking.trimEnd() !== [localRef, previous?.remote ?? '', previous?.remoteRef ?? ''].join('\0')) return false

    const autoRebase = (await repo.text(['config', '--default', 'never', '--get', 'branch.autoSetupRebase'], '读取跟踪配置')).trim().toLowerCase()
    const set = (key: string, value: string) => repo.text(['config', '--local', '--replace-all', `branch.${branch}.${key}`, value], '设置跟踪分支', { readOnly: false })
    if (autoRebase === 'remote' || autoRebase === 'always') await set('rebase', 'true')
    await set('merge', target)
    await set('remote', remote)
    return true
  } catch (error) {
    throw new Error(`已推送 ${branch}，但本地跟踪配置未完成：${error instanceof Error ? error.message : String(error)}`, { cause: error })
  }
}
