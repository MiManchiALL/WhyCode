import assert from 'node:assert/strict'
import { win32 } from 'node:path'
import { describe, it } from 'node:test'
import { z } from 'zod'
import { buildTool } from '../tools/tool.ts'
import {
  checkInitialToolApproval,
  checkToolAuthorization,
  checkToolPermission,
} from './engine.ts'
import { createPermissionContext } from './types.ts'
import { localWorkspaceIO } from '../workspace/io.ts'

// 权限决策使用固定的 Windows 路径语义，不依赖宿主盘符或已有文件。
function createTestContext(...args: Parameters<typeof createPermissionContext>) {
  return {
    ...createPermissionContext(...args),
    workspaceIO: {
      ...localWorkspaceIO,
      platform: 'win32' as const,
      path: win32,
      fs: { ...localWorkspaceIO.fs, realpath: async (path: string) => path },
    },
  }
}

const controlTool = buildTool({
  name: 'ControlProbe',
  description: '控制面权限探针',
  prompt: '控制面权限探针',
  inputSchema: z.object({}),
  isReadOnly: false,
  kind: 'control',
  async execute() {
    return { data: 'ok', isError: false }
  },
})

const editTool = buildTool({
  name: 'EditProbe',
  description: '编辑权限探针',
  prompt: '编辑权限探针',
  inputSchema: z.object({ path: z.string() }),
  isReadOnly: false,
  kind: 'edit',
  extractPaths: ({ path }) => [path],
  async execute() {
    return { data: 'ok', isError: false }
  },
})

const executeTool = buildTool({
  name: 'ExecuteProbe',
  description: '执行权限探针',
  prompt: '执行权限探针',
  inputSchema: z.object({ path: z.string() }),
  isReadOnly: false,
  kind: 'execute',
  extractPaths: ({ path }) => [path],
  async execute() {
    return { data: 'ok', isError: false }
  },
})

const unboundedEditTool = buildTool({
  name: 'UnboundedEditProbe',
  description: '未声明资源边界的编辑权限探针',
  prompt: '未声明资源边界的编辑权限探针',
  inputSchema: z.object({}),
  isReadOnly: false,
  kind: 'edit',
  async execute() {
    return { data: 'ok', isError: false }
  },
})

const multiPathEditTool = buildTool({
  name: 'MultiPathEditProbe',
  description: '多路径编辑权限探针',
  prompt: '多路径编辑权限探针',
  inputSchema: z.object({ paths: z.array(z.string()) }),
  isReadOnly: false,
  kind: 'edit',
  extractPaths: ({ paths }) => paths,
  async execute() {
    return { data: 'ok', isError: false }
  },
})

const privacyReadTool = buildTool({
  name: 'PrivacyReadProbe',
  description: '隐私读权限探针',
  prompt: '隐私读权限探针',
  inputSchema: z.object({}),
  isReadOnly: true,
  kind: 'read',
  initialApprovalReason: '会读取屏幕上的敏感内容',
  async execute() {
    return { data: 'ok', isError: false }
  },
})

const privacyPathReadTool = buildTool({
  name: 'PrivacyPathReadProbe',
  description: '带路径的隐私读取探针',
  prompt: '带路径的隐私读取探针',
  inputSchema: z.object({ path: z.string() }),
  isReadOnly: true,
  kind: 'read',
  initialApprovalReason: '会读取隐私内容',
  extractPaths: ({ path }) => [path],
  async execute() {
    return { data: 'ok', isError: false }
  },
})

const projectProcessTool = buildTool({
  name: 'ProjectProcessProbe',
  description: '项目进程权限探针',
  prompt: '项目进程权限探针',
  inputSchema: z.object({}),
  isReadOnly: false,
  kind: 'execute',
  initialApprovalReason: '项目配置会启动外部进程',
  async execute() {
    return { data: 'ok', isError: false }
  },
})

describe('统一权限决策', () => {
  it('普通会话把自身 scratch 作为稳定路径边界而不是临时越界授权', async () => {
    const context = createTestContext(
      'C:\\workspace',
      undefined,
      'C:\\scratch\\session',
    )

    assert.deepEqual(context.additionalDirs, ['C:\\scratch\\session'])
    assert.deepEqual(
      (await checkToolPermission(
        editTool,
        { path: 'C:\\scratch\\session\\Main\\inspect.js' },
        context,
      )),
      {
        behavior: 'ask',
        reason: 'EditProbe 需要你的确认',
        suggestion: { kind: 'allow-tool', toolName: 'EditProbe' },
      },
    )
  })

  it('只读模式在项目内外均直接拒绝写和命令，不产生可批准入口', async () => {
    const context = createTestContext('C:\\workspace')
    context.mode = 'readonly'
    context.additionalDirs.push('D:\\outside')
    context.sessionAllowedTools.push(editTool.name, executeTool.name, projectProcessTool.name)

    for (const [tool, input] of [
      [editTool, { path: 'src\\index.ts' }],
      [editTool, { path: 'D:\\outside\\result.txt' }],
      [executeTool, { path: 'D:\\another\\build.cmd' }],
      [projectProcessTool, {}],
    ] as const) {
      assert.deepEqual((await checkToolAuthorization(tool, input, context)), {
        behavior: 'deny',
        reason: '当前为只读模式，不允许修改或执行',
      })
    }
  })

  it('默认与自动编辑档的项目外副作用只生成一项路径审批', async () => {
    for (const mode of ['default', 'acceptEdits'] as const) {
      const context = createTestContext('C:\\workspace')
      context.mode = mode
      assert.deepEqual(
        (await checkToolAuthorization(editTool, { path: 'D:\\outside\\result.txt' }, context)),
        {
          behavior: 'ask',
          reason: '路径超出项目目录：D:\\outside\\result.txt',
          suggestion: { kind: 'add-dir', dir: 'D:\\outside\\result.txt' },
        },
      )
      assert.equal(
        (await checkToolAuthorization(
          executeTool,
          { path: 'D:\\outside\\build.cmd' },
          context,
        )).behavior,
        'ask',
      )
    }
  })

  it('项目外路径与首次隐私审批合并为一张卡，路径记忆边界优先', async () => {
    const context = createTestContext('C:\\workspace')
    assert.deepEqual(
      (await checkToolAuthorization(
        privacyPathReadTool,
        { path: 'D:\\outside\\screen.png' },
        context,
      )),
      {
        behavior: 'ask',
        reason: '路径超出项目目录：D:\\outside\\screen.png；会读取隐私内容',
        suggestion: { kind: 'add-dir', dir: 'D:\\outside\\screen.png' },
      },
    )
  })

  it('同一调用的敏感路径和全部越界路径共同展示，批准条件不会短路', async () => {
    const context = createTestContext('C:\\workspace')
    assert.deepEqual(
      (await checkToolAuthorization(
        multiPathEditTool,
        {
          paths: [
            'C:\\workspace\\.env',
            'D:\\outside\\first.txt',
            'E:\\outside\\second.txt',
          ],
        },
        context,
      )),
      {
        behavior: 'ask',
        reason: [
          '涉及敏感路径：C:\\workspace\\.env',
          '路径超出项目目录：D:\\outside\\first.txt、E:\\outside\\second.txt',
        ].join('；'),
      },
    )
  })

  it('讨论档的项目写硬拒绝先于敏感路径审批', async () => {
    const context = createTestContext('C:\\workspace', {
      scratchDir: 'C:\\scratch\\agent-b',
    })
    const decision = (await checkToolAuthorization(editTool, { path: '.env' }, context))
    assert.equal(decision.behavior, 'deny')
    assert.match(
      decision.behavior === 'deny' ? decision.reason : '',
      /讨论阶段禁止修改原项目/,
    )
  })

  it('讨论档命令未完全限定在 scratch 时直接拒绝，不提供审批绕过', async () => {
    const context = createTestContext('C:\\workspace', {
      scratchDir: 'C:\\scratch\\agent-b',
    })
    for (const decision of [
      (await checkToolAuthorization(projectProcessTool, {}, context)),
      (await checkToolAuthorization(
        executeTool,
        { path: 'C:\\workspace\\package.json' },
        context,
      )),
    ]) {
      assert.equal(decision.behavior, 'deny')
      assert.match(
        decision.behavior === 'deny' ? decision.reason : '',
        /讨论阶段命令/,
      )
    }
  })

  it('讨论档修改未声明资源路径时按 fail-closed 直接拒绝', async () => {
    const context = createTestContext('C:\\workspace', {
      scratchDir: 'C:\\scratch\\agent-b',
    })
    assert.deepEqual((await checkToolAuthorization(unboundedEditTool, {}, context)), {
      behavior: 'deny',
      reason: '讨论阶段修改未声明临时工作区内的资源边界',
    })
  })

  it('只读仍允许读，但项目外读取必须经过路径审批', async () => {
    const context = createTestContext('C:\\workspace')
    context.mode = 'readonly'
    assert.deepEqual(
      (await checkToolPermission(
        privacyPathReadTool,
        { path: 'D:\\outside\\screen.png' },
        context,
      )),
      {
        behavior: 'ask',
        reason: '路径超出项目目录：D:\\outside\\screen.png',
        suggestion: { kind: 'add-dir', dir: 'D:\\outside\\screen.png' },
      },
    )
  })

  it('全自动允许普通短名和长路径，设备、数据流和歧义文件名仍在审批前拒绝', async () => {
    const context = createTestContext('C:\\workspace')
    context.mode = 'auto'
    for (const path of ['C:\\Users\\ADMINI~1\\AppData\\Local\\Temp', 'report~1', '\\\\?\\D:\\docs\\a.txt']) {
      assert.equal((await checkToolAuthorization(privacyPathReadTool, { path }, context)).behavior, 'allow', path)
    }
    for (const path of ['CON', 'nul.txt', 'file:stream', 'dir.\\file', 'file ', '\\\\.\\PhysicalDrive0',
      '//?/GLOBALROOT/Device/HarddiskVolume1', '\\\\?\\C:\\folder\\..\\file', '\\\\server\\pipe\\name']) {
      assert.equal((await checkToolAuthorization(privacyPathReadTool, { path }, context)).behavior, 'deny', path)
    }
  })

  it('按目标 Windows 文件系统展开短名，保留新建后缀、敏感审批和讨论边界', async () => {
    const ctx = createTestContext('C:\\Long Project')
    ctx.mode = 'acceptEdits'
    ctx.workspaceIO.fs.lstat = async () => ({ size: 0, mode: 0, isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false })
    ctx.workspaceIO.fs.realpath = async path => {
      if (path.endsWith('\\new.txt')) throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      return path.replace('LONGPR~1', 'Long Project').replace('GIT~1', '.git').replace('ENV~1.LOC', '.env.local')
    }
    const check = (path: string) => checkToolPermission(editTool, { path }, ctx)
    assert.equal((await check('C:\\LONGPR~1\\new.txt')).behavior, 'allow')
    for (const path of ['GIT~1\\new.txt', 'ENV~1.LOC']) {
      const decision = await check(path)
      assert.equal(decision.behavior, 'ask')
      assert.match(decision.reason, /敏感路径/)
      assert.equal(decision.suggestion, undefined)
    }
    assert.deepEqual(await check('D:\\LONGPR~1\\new.txt'), {
      behavior: 'ask', reason: '路径超出项目目录：D:\\Long Project\\new.txt',
      suggestion: { kind: 'add-dir', dir: 'D:\\Long Project\\new.txt' },
    })
    ctx.mode = 'readonly'
    assert.equal((await check('C:\\LONGPR~1\\new.txt')).behavior, 'deny')
    ctx.mode = 'auto'
    ctx.discussion = { scratchDir: 'C:\\Long Project\\scratch' }
    assert.equal((await check('C:\\LONGPR~1\\new.txt')).behavior, 'deny')
    assert.equal((await check('C:\\LONGPR~1\\scratch\\new.txt')).behavior, 'allow')
  })

  it('短名指向目录联接时保留入口，写入不能因真实目标名称普通而跳过确认', async () => {
    const ctx = createTestContext('C:\\project')
    ctx.mode = 'acceptEdits'
    ctx.workspaceIO.fs.lstat = async () => ({
      size: 0, mode: 0, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true,
    })
    ctx.workspaceIO.fs.realpath = async path => path.replace('GIT~1', 'storage')
    const decision = await checkToolPermission(editTool, { path: 'GIT~1\\config' }, ctx)
    assert.equal(decision.behavior, 'ask')
    assert.match(decision.reason, /短名指向链接/)
    assert.equal(decision.suggestion, undefined)
  })

  it('网络共享仅在显式目录内可用，未授权时不探测网络', async () => {
    const ctx = createTestContext('C:\\workspace')
    ctx.additionalDirs.push('\\\\nas\\share\\project')
    ctx.mode = 'acceptEdits'
    const check = (path: string) => checkToolPermission(editTool, { path }, ctx)
    assert.equal((await check('//NAS/share/project/file')).behavior, 'allow')
    assert.equal((await check('\\\\?\\UNC\\nas\\share\\project\\file')).behavior, 'allow')
    ctx.workspaceIO.fs.realpath = async () => assert.fail('不应访问未授权共享')
    assert.equal((await check('//nas/share/project-other/file')).behavior, 'deny')
    ctx.mode = 'auto'
    assert.equal((await check('\\\\other\\share\\project\\file')).behavior, 'deny')
  })
})

describe('工具首次隐私审批', () => {
  it('只在全自动档跳过首次提示，其余权限档继续询问', async () => {
    const context = createTestContext('C:\\workspace')

    for (const mode of ['readonly', 'default', 'acceptEdits'] as const) {
      context.mode = mode
      assert.deepEqual(checkInitialToolApproval(privacyReadTool, {}, context), {
        behavior: 'ask',
        reason: '会读取屏幕上的敏感内容',
        suggestion: { kind: 'allow-tool', toolName: 'PrivacyReadProbe' },
      })
    }

    context.mode = 'auto'
    assert.equal(checkInitialToolApproval(privacyReadTool, {}, context), null)
    assert.equal((await checkToolPermission(editTool, { path: '.env' }, context)).behavior, 'allow')
    assert.equal(
      (await checkToolPermission(editTool, { path: 'D:\\outside\\result.txt' }, context)).behavior,
      'allow',
    )
  })

  it('会话记住允许后不再重复首次提示', () => {
    const context = createTestContext('C:\\workspace')
    context.sessionAllowedTools.push(privacyReadTool.name)

    assert.equal(checkInitialToolApproval(privacyReadTool, {}, context), null)
  })

  it('全自动档也跳过项目进程等显式信任提示', () => {
    const context = createTestContext('C:\\workspace')
    context.mode = 'auto'

    assert.equal(checkInitialToolApproval(projectProcessTool, {}, context), null)
  })
})

describe('控制面工具权限', () => {
  it('只读模式允许控制状态，但继续拒绝文件修改', async () => {
    const context = createTestContext('C:\\workspace')
    context.mode = 'readonly'

    assert.deepEqual((await checkToolPermission(controlTool, {}, context)), { behavior: 'allow' })
    assert.equal(
      (await checkToolPermission(editTool, { path: 'src\\index.ts' }, context)).behavior,
      'deny',
    )
  })

  it('讨论模式允许协议控制状态，但继续限制项目文件修改', async () => {
    const context = createTestContext('C:\\workspace', {
      scratchDir: 'C:\\scratch\\agent-b',
    })

    assert.deepEqual((await checkToolPermission(controlTool, {}, context)), { behavior: 'allow' })
    assert.equal(
      (await checkToolPermission(editTool, { path: 'src\\index.ts' }, context)).behavior,
      'deny',
    )

    context.mode = 'auto'
    assert.deepEqual((await checkToolPermission(projectProcessTool, {}, context)), {
      behavior: 'deny',
      reason: '讨论阶段命令未限定在临时工作区内（请显式传 cwd 为你的 scratch 目录）',
    })
  })
})
