import assert from 'node:assert/strict'
import { posix, win32 } from 'node:path'
import { it } from 'node:test'
import { asSchema } from 'ai'
import { checkToolPermission } from '../../permissions/engine.ts'
import { createPermissionContext } from '../../permissions/types.ts'
import { localWorkspaceIO, type WorkspaceIO } from '../../workspace/io.ts'
import type { CommandShells } from '../../workspace/shell.ts'
import { windowsCommandShells } from '../../workspace/windows-command.ts'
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

it('单一 Shell 不暴露选择参数，双 Shell 仅允许目标主机实际提供的方言', async () => {
  async function check(platform: 'win32' | 'linux', commandShells: CommandShells, choices: string[], prompt: RegExp) {
    const workspaceIO = { ...localWorkspaceIO, platform, commandShells }
    const tool = createRunCommandTool({ workspaceIO })
    assert.match(tool.prompt, prompt)
    const schema = await asSchema(tool.inputSchema).jsonSchema
    assert.deepEqual(schema.required, ['command'])
    assert.equal('shell' in (schema.properties ?? {}), !!choices.length)
    assert.ok((await validateToolInput(tool, { command: 'echo ok' })).success)
    for (const shell of ['powershell', 'bash', 'sh', 'cmd', '/bin/bash', 'pwsh']) {
      const parsed = await validateToolInput(tool, { command: 'echo ok', shell })
      assert.equal(parsed.success, choices.includes(shell), shell)
    }
  }
  await check('win32', { powershell: windowsPS }, [], /使用 Windows PowerShell 5.1。PowerShell 5.1 不支持 && 和 \|\|/)
  await check('win32', { powershell: pwsh, bash }, ['powershell', 'bash'], /默认使用 PowerShell 7，也可选择 Bash（Git Bash）/)
  await check('linux', { bash: '/bin/bash' }, [], /使用 Bash。/)
  await check('linux', { sh: '/bin/sh' }, [], /使用 \/bin\/sh。/)
  await check('linux', { sh: '/bin/sh', powershell: '/bin/pwsh' }, ['sh', 'powershell'], /默认使用 \/bin\/sh，也可选择 PowerShell/)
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
