import assert from 'node:assert/strict'
import { it } from 'node:test'
import { asSchema } from 'ai'
import { createCommandTools, CommandSessionManager } from './index.ts'
import { validateToolInput, toolBehavior } from '../tool.ts'
import { checkToolPermission } from '../../permissions/engine.ts'
import { createPermissionContext } from '../../permissions/types.ts'
import { localWorkspaceIO } from '../../workspace/io.ts'

const tool = createCommandTools(new CommandSessionManager('unused'), 'session').manageCommand
const taskId = 'C12'

it('只有支持交互终端的会话可显式请求后台 tty，普通调用仍只需 command', async () => {
  const manager = new CommandSessionManager('unused')
  const plain = createCommandTools(manager, 'session')
  const terminal = createCommandTools(manager, 'session', {
    ...localWorkspaceIO,
    platform: 'win32',
    commandShells: { powershell: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe', bash: 'C:\\Git\\bin\\bash.exe' },
    spawnPty: () => { throw new Error('校验不应启动进程') },
  })
  const schema = await asSchema(terminal.runCommand.inputSchema).jsonSchema
  assert.deepEqual(schema.required, ['command'])
  assert.match(JSON.stringify(schema.properties?.timeoutMs), /后台省略时不限制总运行时间。前台省略时默认等待 120000（2 分钟）。.*转入后台后继续计时/)
  assert.deepEqual(Object.keys(schema.properties ?? {}), ['command', 'cwd', 'timeoutMs', 'runInBackground', 'tty', 'shell'])
  assert.ok(!('tty' in ((await asSchema(plain.runCommand.inputSchema).jsonSchema).properties ?? {})))
  assert.match(terminal.runCommand.prompt, /交互进程会跨回合保留，不再需要时主动退出或停止/)
  assert.doesNotMatch(plain.runCommand.prompt, /交互进程|tty=true/)
  assert.doesNotMatch(plain.manageCommand.prompt, /tty|全屏程序/)
  assert.match(plain.manageCommand.prompt, /list：.*已运行时长.*cwd 表示任务启动目录，省略时为项目根目录/)
  assert.match(plain.manageCommand.prompt, /后台命令自然完成或失败后会通知你/)
  assert.match(plain.manageCommand.prompt, /write：.*waitMs.*只写入.*nextOffset/)
  assert.match(terminal.manageCommand.prompt, /tty.*\\r/)
  assert.match(terminal.manageCommand.prompt, /全屏程序.*省略 offset.*读取时的画面/)
  assert.match(terminal.manageCommand.prompt, /继续独立工作，或简要说明进度后结束本次响应/)
  const command = 'node -i'
  for (const input of [{ command }, { command, tty: false }, { command, shell: 'bash', tty: true, runInBackground: true }]) {
    assert.ok((await validateToolInput(terminal.runCommand, input)).success)
  }
  for (const input of [{ command, tty: true }, { command, tty: true, runInBackground: false }, { command, wakeOnCompletion: true }]) {
    assert.equal((await validateToolInput(terminal.runCommand, input)).success, false)
  }
  assert.equal((await validateToolInput(plain.runCommand, { command, tty: true, runInBackground: true })).success, false)
  await assert.rejects(manager.start({ sessionId: 'session', command, cwd: process.cwd(), tty: true }), /不支持交互式终端/)
})

it('向供应商暴露日志范围，校验缺失、无关和越界参数', async () => {
  const schema = await asSchema(tool.inputSchema).jsonSchema
  assert.deepEqual(Object.keys(schema.properties ?? {}), ['action', 'taskId', 'input', 'offset', 'endOffset', 'waitMs', 'reason'])
  assert.deepEqual(schema.required, ['action'])
  assert.deepEqual(schema.properties?.taskId, { type: 'string', pattern: '^C[1-9]\\d*$', description: 'RunCommand 返回的后台任务 ID，除 list 外必填。' })
  assert.match(JSON.stringify(schema.properties?.waitMs), /write.*省略.*只写入.*0.*立即/)
  for (const input of [
    { action: 'list' }, { action: 'read', taskId }, { action: 'read', taskId, offset: 12, waitMs: 30_000 },
    { action: 'read', taskId, endOffset: 30 }, { action: 'read', taskId, offset: 12, endOffset: 12 },
    { action: 'write', taskId, input: '\n' }, { action: 'close', taskId },
    { action: 'write', taskId, input: 'x', offset: 1 },
    { action: 'write', taskId, input: 'x', offset: 1, waitMs: 0 },
    { action: 'close', taskId, input: 'last\n' }, { action: 'stop', taskId, reason: '完成检查' },
  ]) assert.equal((await validateToolInput(tool, input)).success, true, JSON.stringify(input))
  for (const input of [
    ...['C0', 'C01', 'A1', crypto.randomUUID()].map(taskId => ({ action: 'stop', taskId })),
    {}, { action: 'unknown' }, { action: 'read' }, { action: 'write', taskId },
    { action: 'close', taskId: 'other' }, { action: 'list', taskId }, { action: 'list', input: 'ignored?' },
    { action: 'close', taskId, input: 'x', offset: 1 }, { action: 'stop', taskId, input: 'x' },
    { action: 'write', taskId, input: 'x', waitMs: -1 }, { action: 'stop', taskId, waitMs: 1 },
    { action: 'close', taskId, reason: 'x' }, { action: 'read', taskId, waitMs: 30_001 },
    { action: 'read', taskId, offset: -1 }, { action: 'read', taskId, maxBytes: 1024 },
    { action: 'read', taskId, offset: 20, endOffset: 19 }, { action: 'read', taskId, endOffset: -1 },
    { action: 'read', taskId, endOffset: 1.5 }, { action: 'write', taskId, input: 'x', endOffset: 20 },
    { action: 'write', taskId, input: 'x', appendNewline: true },
  ]) assert.equal((await validateToolInput(tool, input)).success, false, JSON.stringify(input))
})

it('只读档允许查询与停止，不能借统一工具名或记住授权写入和发送 EOF', async () => {
  const context = createPermissionContext(process.cwd())
  context.mode = 'readonly'
  context.sessionAllowedTools = [tool.name]
  for (const action of ['list', 'read', 'stop', 'write', 'close']) {
    const input = { action, ...(action !== 'list' ? { taskId } : {}), ...(action === 'write' ? { input: 'yes\n' } : {}) }
    const parsed = await validateToolInput(tool, input)
    assert.ok(parsed.success)
    const behavior = toolBehavior(tool, parsed.value)
    assert.equal(behavior.isReadOnly, action === 'list' || action === 'read')
    assert.equal((await checkToolPermission(tool, parsed.value, context)).behavior,
      action === 'write' || action === 'close' ? 'deny' : 'allow')
  }
  context.mode = 'default'
  context.sessionAllowedTools = []
  assert.equal((await checkToolPermission(tool, { action: 'write', taskId, input: 'x' }, context)).behavior, 'ask')
  assert.equal((await checkToolPermission(tool, { action: 'close', taskId }, context)).behavior, 'ask')
})
