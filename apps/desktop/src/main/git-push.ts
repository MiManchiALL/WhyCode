import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import type { GitRepository } from './git-repository.ts'
import { requireGitSuccess } from './git-process.ts'
import { quoteShell } from './ssh/provision.ts'

const inspect = `!f() {
  gitdir=$(git rev-parse --absolute-git-dir) || exit 1
  hooks=$(git rev-parse --path-format=absolute --git-path hooks) || exit 1
  file=
  for name do
    if [ -f "$hooks/$name" ] && [ -x "$hooks/$name" ]; then file=$name; break; fi
  done
  printf '%s\\0' "$gitdir" "$hooks" "$file" "\${TMPDIR:-/tmp}"
  git config --null --get-regexp '^hook\\..*\\.event$' || [ "$?" = 1 ]
}; f`

// 只选择可写且允许执行 hook 的位置。远端系统的临时目录可能挂载为 noexec。
const allocate = `!f() {
  script=$1; shift
  umask 077
  for dir do
    mkdir -- "$dir" 2>/dev/null || continue
    hook="$dir/hooks/pre-push"
    if (mkdir -- "$dir/hooks" && printf '%s' "$script" > "$hook" &&
        { test -x "$hook" || chmod 700 "$hook"; } && test -x "$hook") 2>/dev/null; then
      printf '%s' "$dir"
      return 0
    fi
    rm -f -- "$dir/hooks/pre-push" || exit 1
    if [ -d "$dir/hooks" ]; then rmdir -- "$dir/hooks" || exit 1; fi
    rmdir -- "$dir" || exit 1
  done
  echo 'Git 目录和系统临时目录均无法创建可执行的 pre-push 入口' >&2
  return 1
}; f`

// Git 自带的 shell 在仓库所属主机执行。只给本次 push 加载配置，转交给用户 hook 时恢复它原先的配置。
const launch = `!f() {
  dir=$1; hooks=$2; include=$3; remote=$4; refspec=$5; extension=$6; forward=$7
  shift 7
  export WHYCODE_PUSH_DIR="$dir" WHYCODE_PUSH_CONFIG="$GIT_CONFIG_PARAMETERS" WHYCODE_PUSH_HOOKS="$hooks" WHYCODE_PUSH_EXT="$extension"
  git config --file "$dir/include" "$include" "$dir/config" || exit 1
  while [ "$#" -gt 0 ]; do
    git config --file "$dir/config" --add "$1" "$2" || exit 1
    shift 2
  done
  for hook in "$hooks"/*; do
    [ -f "$hook" ] && [ -x "$hook" ] || continue
    name=\${hook##*/}
    case "$name" in *.sample) continue ;; esac
    if [ -n "$extension" ]; then name=\${name%.[eE][xX][eE]}; fi
    shim="$dir/hooks/$name"
    [ ! -e "$shim" ] || continue
    printf '%s' "$forward" > "$shim" || exit 1
    [ -x "$shim" ] || chmod 700 "$shim" || exit 1
  done
  exec git -c "include.path=$dir/include" push --porcelain -- "$remote" "$refspec"
}; f`

const restoreConfig = 'export GIT_CONFIG_PARAMETERS="$WHYCODE_PUSH_CONFIG"'
const forward = `#!/bin/sh
${restoreConfig}
hook="$WHYCODE_PUSH_HOOKS/\${0##*/}"
[ -x "$hook" ] || hook="$hook$WHYCODE_PUSH_EXT"
exec "$hook" "$@"
`

async function readPushHooks(repo: GitRepository) {
  const names = repo.io.platform === 'win32' ? ['pre-push', 'pre-push.exe'] : ['pre-push']
  const output = await repo.text(['-c', `alias.whycode-push-hooks=${inspect}`, 'whycode-push-hooks', ...names], '读取 Git hooks')
  const [gitDir, hooks, fileHook, temporaryDirectory, ...entries] = output.split('\0')
  if (!gitDir || !hooks || !temporaryDirectory) throw new Error('Git 未返回完整的 hooks 路径')
  const events = entries.filter(Boolean).map(entry => {
    const separator = entry.indexOf('\n')
    return { key: entry.slice(0, separator), event: entry.slice(separator + 1) }
  })
  let configured = false
  if (events.some(({ event }) => event === 'pre-push')) {
    // Git 2.54 引入配置注册。旧 Git 允许同一份配置存在，但仅执行目录里的 hook。
    const list = await repo.run(['hook', 'list', '-z', 'pre-push'])
    if (list.timedOut || (list.code !== 1 && list.code !== 129)) {
      requireGitSuccess(list, '读取已注册的 pre-push hooks')
      configured = true
    }
  }
  return { gitDir, hooks, fileHook, temporaryDirectory, events, configured }
}

export async function pushGitCommit(
  repo: GitRepository, remote: string, branch: string, head: string, target: string, proxyArgs: string[],
): Promise<void> {
  const { fs, path, platform } = repo.io
  const { gitDir, hooks, fileHook, temporaryDirectory, events, configured } = await readPushHooks(repo)
  const options = { readOnly: false, timeoutMs: 180_000 }
  const refspec = `${head}:${target}`
  if (!fileHook && !configured) {
    await repo.text([...proxyArgs, 'push', '--porcelain', '--', remote, refspec], '推送', options)
    return
  }

  const parent = repo.io.identity === 'local' ? tmpdir() : temporaryDirectory
  const name = `whycode-pre-push-${randomUUID()}`
  const candidates = [gitDir, parent].map(base => {
    const dir = path.resolve(repo.root, base, name)
    return platform === 'win32' ? dir.replaceAll('\\', '/') : dir
  })
  // 仅替换已确认提交那一行的来源，随推送发送的标签继续使用 Git 的原始记录。
  const input = `awk -v branch=${quoteShell('refs/heads/' + branch)} -v oid=${quoteShell(head)} -v dest=${quoteShell(target)} '$1 == oid && $2 == oid && $3 == dest { $1 = branch } { print }'`
  const stdin = '"$WHYCODE_PUSH_DIR/stdin"'
  const dispatch = configured
    ? `exec git hook run --ignore-missing --to-stdin=${stdin} pre-push -- "$@"`
    : `hook=${quoteShell(hooks + '/' + fileHook)}\n[ -x "$hook" ] || exit 0\nexec "$hook" "$@" < ${stdin}`
  const prePush = `#!/bin/sh\n${restoreConfig}\n${input} > ${stdin} || exit 1\n${dispatch}\n`
  const gitPath = await repo.text(['-c', `alias.whycode-hook-dir=${allocate}`, 'whycode-hook-dir', prePush, ...candidates], '准备推送 hook 目录')
  if (!candidates.includes(gitPath)) throw new Error('Git 返回了未知的临时 hook 目录')
  const include = `includeIf.gitdir:${gitDir.replace(/[[*?\\]/gu, '\\$&')}.path`
  const hookConfig = ['core.hooksPath', gitPath + '/hooks']
  if (configured) {
    // 原配置下由 git hook run 分派 pre-push。外层只保留其它事件的注册顺序，避免重复执行。
    for (const key of new Set(events.map(({ key }) => key))) hookConfig.push(key, '')
    for (const { key, event } of events) if (event !== 'pre-push') hookConfig.push(key, event)
  }
  let failure: unknown
  try {
    await repo.text([...proxyArgs, '-c', `alias.whycode-push=${launch}`, 'whycode-push',
      gitPath, hooks, include, remote, refspec, platform === 'win32' ? '.exe' : '', forward, ...hookConfig], '推送', options)
  } catch (error) {
    failure = error
    throw error
  } finally {
    await fs.rm(gitPath, { recursive: true, force: true }).catch((error: unknown) => {
      const cleanup = `临时 hook 目录清理失败（${gitPath}）：${error instanceof Error ? error.message : String(error)}`
      if (failure) throw new AggregateError([failure, error], `${failure instanceof Error ? failure.message : String(failure)}。${cleanup}`, { cause: failure })
      throw new Error(`已推送 ${branch}，${cleanup}。本地跟踪设置尚未检查。`, { cause: error })
    })
  }
}
