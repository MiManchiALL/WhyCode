import assert from 'node:assert/strict'
import { posix, win32 } from 'node:path'
import { it } from 'node:test'
import { asSchema } from 'ai'
import { checkToolAuthorization, checkToolPermission } from '../../permissions/engine.ts'
import { createPermissionContext } from '../../permissions/types.ts'
import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import { posixCommandShells, shellCommand, type CommandShells } from '../../workspace/shell.ts'
import { findGitBash, windowsCommandShells } from '../../workspace/windows-command.ts'
import { validateToolInput } from '../tool.ts'
import { createRunCommandTool } from './index.ts'

const windowsPS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'
const bash = 'D:\\Git\\bin\\bash.exe'

it('优先使用标准位置的 PowerShell 7，识别 PATH 中的便携安装和 Git Bash，跳过 WSL 入口', () => {
  const files = new Set(['C:\\Windows\\System32\\bash.exe', 'D:\\Git\\usr\\bin\\bash.exe'])
  const env = { PATH: 'C:\\Windows\\System32;"D:\\Portable PS";D:\\Git\\cmd;D:\\Git\\usr\\bin' }
  const resolve = () => windowsCommandShells(env, file => files.has(file))
  assert.deepEqual(resolve(), { powershell: windowsPS })
  files.add('D:\\Portable PS\\pwsh.exe')
  files.add(bash)
  files.add('D:\\Git\\cmd\\git.exe')
  assert.deepEqual(resolve(), { powershell: 'D:\\Portable PS\\pwsh.exe', bash })
  files.add(pwsh)
  assert.deepEqual(resolve(), { powershell: pwsh, bash })
})

it('保留引号内的 PATH 分号，优先选择完整的便携 Git，再检查注册的本地安装', () => {
  const portable = 'D:\\Portable; Apps\\Git'
  const registered = 'E:\\开发工具\\Git'
  const files = new Set([pwsh])
  for (const root of [portable, registered]) {
    for (const file of ['cmd\\git.exe', 'bin\\bash.exe', 'usr\\bin\\bash.exe']) files.add(win32.join(root, file))
  }
  const available = (file: string) => {
    assert.ok(!file.startsWith('\\\\'), '不能探测网络共享')
    return files.has(file)
  }
  const PATH = `C:\\Windows;"${portable}\\cmd";D:\\bin`
  assert.equal(windowsCommandShells({ PATH }, available).bash, win32.join(portable, 'bin\\bash.exe'))
  const roots = ['\\\\nas\\Git', 'Git', 'C:\\Missing', registered]
  assert.equal(findGitBash(roots, available), win32.join(registered, 'bin\\bash.exe'))
  files.delete(win32.join(registered, 'usr\\bin\\bash.exe'))
  assert.equal(findGitBash(roots, available), undefined)
})

it('Linux 在绝对路径中查找 Bash 和 Zsh，登录 Shell 只补充同名程序的路径', () => {
  const files = new Set(['/bin/bash', '/apps/user/bin/zsh', '/apps/user/bin/fish', 'relative/zsh'])
  const resolve = (SHELL: string) => posixCommandShells({ SHELL, PATH: 'relative:/tools' }, file => files.has(file))
  const commandShells = resolve('/apps/user/bin/zsh')
  assert.deepEqual(commandShells, { bash: '/bin/bash', zsh: '/apps/user/bin/zsh' })
  const io = { ...localWorkspaceIO, platform: 'linux' as const, commandShells }
  assert.equal(shellCommand(io, 'pwd', 'ignore').shell, 'bash')
  assert.deepEqual(shellCommand(io, 'pwd', 'pipe', 'zsh'), {
    shell: 'zsh', file: '/apps/user/bin/zsh', args: ['-c', 'pwd'],
  })
  files.delete('/bin/bash')
  for (const login of ['relative/zsh', '/apps/user/bin/fish', '/missing/bash']) {
    assert.deepEqual(resolve(login), { sh: '/bin/sh' })
  }
  files.add('/tools/zsh')
  assert.deepEqual(resolve('/missing/zsh'), { zsh: '/tools/zsh' })
})

it('RunCommand 仅声明主机提供的 Shell，省略后补入的默认值可以再次校验', async () => {
  async function check(platform: 'win32' | 'linux', commandShells: CommandShells, choices: string[], prompt: RegExp) {
    const workspaceIO = { ...localWorkspaceIO, platform, commandShells }
    const tool = createRunCommandTool({ workspaceIO })
    assert.match(tool.prompt, prompt)
    const schema = await asSchema(tool.inputSchema).jsonSchema
    assert.deepEqual(schema.required, ['command'])
    assert.partialDeepStrictEqual(schema.properties?.shell, { enum: choices })
    const parsedDefault = await validateToolInput(tool, { command: 'echo ok' })
    assert.ok(parsedDefault.success)
    assert.equal(parsedDefault.value.shell, choices[0])
    assert.deepEqual(await validateToolInput(tool, parsedDefault.value), parsedDefault)
    for (const shell of ['powershell', 'bash', 'zsh', 'sh', 'cmd', '/bin/bash', 'pwsh']) {
      const parsed = await validateToolInput(tool, { command: 'echo ok', shell })
      assert.equal(parsed.success, choices.includes(shell), shell)
    }
  }
  await check('win32', { powershell: windowsPS }, ['powershell'], /使用 Windows PowerShell 5.1。PowerShell 5.1 不支持 && 和 \|\|/)
  await check('win32', { powershell: pwsh, bash }, ['powershell', 'bash'], /默认使用 PowerShell 7，也可选择 Bash（Git Bash）/)
  await check('linux', { bash: '/bin/bash' }, ['bash'], /使用 Bash。/)
  await check('linux', { zsh: '/opt/bin/zsh' }, ['zsh'], /使用 Zsh。/)
  await check('linux', { zsh: '/bin/zsh', bash: '/bin/bash' }, ['bash', 'zsh'], /默认使用 Bash，也可选择 Zsh。/)
  await check('linux', { powershell: '/bin/pwsh', zsh: '/bin/zsh', bash: '/bin/bash' },
    ['bash', 'zsh', 'powershell'], /默认使用 Bash，也可选择 Zsh、PowerShell 7。/)
  await check('linux', { sh: '/bin/sh' }, ['sh'], /使用 \/bin\/sh。/)
  await check('linux', { sh: '/bin/sh', powershell: '/bin/pwsh' }, ['sh', 'powershell'], /默认使用 \/bin\/sh，也可选择 PowerShell/)
})

it('连接未就绪时不声明或填入猜测的 Shell', async () => {
  const tool = createRunCommandTool({ workspaceIO: { ...localWorkspaceIO, platform: 'linux', commandShells: undefined } })
  assert.equal((await asSchema(tool.inputSchema).jsonSchema).properties?.shell, undefined)
  const parsed = await validateToolInput(tool, { command: 'pwd' })
  assert.ok(!parsed.success)
  assert.match(parsed.error.message, /未连接/)
})

it('PowerShell 只排除静态目录匹配正则，可插值的共享路径必须先经过授权', async () => {
  const workspaceIO: WorkspaceIO = { ...localWorkspaceIO, platform: 'win32', path: win32, commandShells: { powershell: pwsh, bash } }
  const tool = createRunCommandTool({ workspaceIO })
  const ctx = createPermissionContext('C:\\work')
  ctx.workspaceIO = workspaceIO
  ctx.mode = 'auto'
  const check = async (command: string) => {
    const input = await validateToolInput(tool, { command })
    assert.ok(input.success)
    return checkToolAuthorization(tool, input.value, ctx)
  }
  const filter = String.raw`Where-Object { $_.FullName -notmatch '\\(cache|\.git|build)(\\|$)' }`
  assert.equal((await check(filter)).behavior, 'allow')
  const path = '\\\\${test|server}\\share\\file'
  for (const command of [
    `Get-Content "${path}"`,
    `Write-Output "${path}" | Get-Content`,
    `$name -match "${path}"`,
    String.raw`${filter} | Out-File "\\nas\share\file"`,
  ]) {
    const result = await check(command)
    assert.equal(result.behavior, 'deny', command)
    assert.match(result.reason, /网络共享目录/)
  }
})

it('Git Bash 盘符路径按 Windows 权限检查，不能混淆 UNC、数据流和网址', async () => {
  const workspaceIO: WorkspaceIO = { ...localWorkspaceIO, platform: 'win32', path: win32, commandShells: { powershell: pwsh, bash } }
  const tool = createRunCommandTool({ workspaceIO })
  const ctx = createPermissionContext('E:\\work')
  ctx.workspaceIO = workspaceIO
  ctx.mode = 'auto'
  const input = { shell: 'bash', cwd: '/e/work', command: 'cat "/e/a b/.env" /d/test; curl https://example.org/c/test' }
  assert.deepEqual(tool.extractPaths!(input), ['e:/work', 'e:/a b/.env', 'd:/test'])
  assert.deepEqual(tool.extractPaths!({ shell: 'bash', command: 'printf "%s" "$env:USERPROFILE"' }), [])
  for (const command of ['cat /e/a.txt:stream', 'cat "//server/share/a"', 'cat "/c/folder/test:secret"']) {
    assert.equal((await checkToolPermission(tool, { ...input, command }, ctx)).behavior, 'deny')
  }
  const linux = createRunCommandTool({ workspaceIO: { ...workspaceIO, platform: 'linux', path: posix, commandShells: { bash: '/bin/bash' } } })
  assert.deepEqual(linux.extractPaths!({ command: 'cat /c/file' }), [])
})

it('Git Bash 按完整参数检查转义空白，保留命令和重定向的边界', async () => {
  const workspaceIO: WorkspaceIO = { ...localWorkspaceIO, platform: 'win32', path: win32, commandShells: { powershell: pwsh, bash } }
  const tool = createRunCommandTool({ workspaceIO })
  const input = { shell: 'bash', command: 'cat /e/work/my\\ test\\ dir/.env >E:/log\\ files/out.txt && cat //nas/team\\ docs/a' }
  const quoted = { ...input, command: 'cat "/e/work/my test dir/.env" > "E:/log files/out.txt" && cat "//nas/team docs/a"' }
  const paths = tool.extractPaths!(input)
  assert.deepEqual(paths, ['e:/work/my test dir/.env', 'E:/log files/out.txt', '//nas/team docs/a'])
  assert.deepEqual(new Set(paths), new Set(tool.extractPaths!(quoted)))
  const ctx = createPermissionContext('E:\\work')
  ctx.workspaceIO = workspaceIO
  ctx.mode = 'auto'
  const decision = await checkToolPermission(tool, { ...input, command: 'cat /e/work/my\\ files/a:stream' }, ctx)
  assert.equal(decision.behavior, 'deny')
  assert.deepEqual(tool.extractPaths!({ command: 'Get-Item E:\\dir\\ E:\\other' }), ['E:\\dir\\', 'E:\\other'])
})

it('Git Bash 引号内的分号、管道和重定向不产生额外的目录审批', async () => {
  const workspaceIO: WorkspaceIO = { ...localWorkspaceIO, platform: 'win32', path: win32, commandShells: { powershell: pwsh, bash } }
  const tool = createRunCommandTool({ workspaceIO })
  const ctx = createPermissionContext('E:\\work')
  ctx.workspaceIO = workspaceIO
  ctx.sessionAllowedTools.push(tool.name)
  for (const command of [
    "printf '%s' 'before;E:/review-placeholder'",
    'printf "%s" "before; /e/quoted|D:/text&&/e/other>//server/share"',
    'printf "%s" "before\\";E:/text"',
    'printf "%s" before\\;E:/text',
  ]) {
    const input = { shell: 'bash', command }
    assert.deepEqual(tool.extractPaths!(input), [], command)
    assert.deepEqual(await checkToolPermission(tool, input, ctx), { behavior: 'allow' }, command)
  }
  const paths = (command: string) => tool.extractPaths!({ command, shell: 'bash' })
  assert.deepEqual(paths("printf '%s' 'before;E:/text';cat /e/real\\ path/.env >'D:/with;semi/out'"),
    ['D:/with;semi/out', 'e:/real path/.env'])
  assert.deepEqual(paths('cat /e/log\\;2026 /e/report=1/file'), ['e:/log;2026', 'e:/report=1/file'])
  assert.deepEqual(paths(`node -e "require('fs').readFileSync('E:/data/file')"`), ['E:/data/file'])
  assert.deepEqual(paths("bash -c 'cat /e/data/file'"), ['e:/data/file'])
  assert.deepEqual(paths('printf "%s" "before;E:/text $(cat /e/input)"'), ['e:/input'])
  assert.deepEqual(paths('printf "%s" "`cat </e/input`|/e/text"'), ['e:/input'])
  for (const command of [
    "printf '%s' 'before;E:/text' >//server/share/log",
    'printf "%s" "$(cat /e/log:stream)"',
    'printf "%s" "before;E:/text $(cat </e/log:stream)"',
  ]) {
    assert.equal((await checkToolPermission(tool, { shell: 'bash', command }, ctx)).behavior, 'deny', command)
  }
})

it('Git Bash 拒绝将挂载路径 cwd 误作当前驱动器下的路径，仅转换盘符写法', async () => {
  const workspaceIO: WorkspaceIO = { ...localWorkspaceIO, platform: 'win32', path: win32, commandShells: { powershell: pwsh, bash } }
  const tool = createRunCommandTool({ workspaceIO })
  const input = { command: 'pwd', shell: 'bash' }
  for (const cwd of ['/', '/tmp', '/usr/bin']) {
    const parsed = await validateToolInput(tool, { ...input, cwd })
    assert.ok(!parsed.success)
    assert.match(parsed.error.message, /Git Bash.*cwd.*\/e\//)
  }
  for (const cwd of ['.', 'my files', '/e', '/e/work', 'E:/work', 'E:\\work', '//nas/share']) {
    const parsed = await validateToolInput(tool, { ...input, cwd })
    assert.ok(parsed.success, cwd)
    assert.equal(parsed.value.shell, 'bash')
    assert.equal(parsed.value.cwd, cwd === '/e' ? 'e:/' : cwd === '/e/work' ? 'e:/work' : cwd)
  }
  assert.ok((await validateToolInput(tool, { command: 'pwd', cwd: '/' })).success)
  const linux = createRunCommandTool({ workspaceIO: { ...workspaceIO, platform: 'linux', path: posix, commandShells: { bash: '/bin/bash' } } })
  assert.ok((await validateToolInput(linux, { command: 'pwd', cwd: '/tmp' })).success)
})

it('已选择的 Shell 不可用时不换 Shell 重试', async () => {
  let launches = 0
  const workspaceIO: WorkspaceIO = {
    ...localWorkspaceIO, platform: 'linux', commandShells: { sh: '/bin/sh' },
    spawn: () => { launches++; throw new Error('不应启动其他 Shell') },
  }
  const tool = createRunCommandTool({ workspaceIO })
  const result = await tool.execute({ shell: 'bash', command: 'echo ok' },
    { projectDir: '/work', additionalDirs: [], abortSignal: new AbortController().signal })
  assert.equal(result.isError, true)
  assert.match(result.data, /不支持 bash/)
  assert.equal(launches, 0)
})
