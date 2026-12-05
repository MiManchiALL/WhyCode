import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, toNamespacedPath } from 'node:path'
import { describe, it } from 'node:test'
import { localWorkspaceIO, outsideWorkspaceBoundary } from '../workspace/io.ts'
import { checkToolPermission } from './engine.ts'
import { createPermissionContext } from './types.ts'
import { writeFileTool } from '../tools/write-edit/index.ts'
import { runCommandTool } from '../tools/run-command/index.ts'

const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir'

describe('路径边界的真实路径校验', () => {
  it('Windows 临时目录、长路径和普通路径共用授权和写入检查点', {
    skip: process.platform !== 'win32',
  }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'whycode-windows-path-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const projectDir = await realpath(root)
    const ctx = createPermissionContext(projectDir)
    ctx.mode = 'acceptEdits'
    const nested = join('a'.repeat(110), 'b'.repeat(110), 'file.txt')
    const input = { path: toNamespacedPath(join(root, nested)), content: 'ok' }
    assert.equal((await checkToolPermission(writeFileTool, input, ctx)).behavior, 'allow')
    const toolCtx = { ...ctx, abortSignal: new AbortController().signal }
    const target = join(projectDir, nested)
    assert.deepEqual(await writeFileTool.checkpointScope!(input, toolCtx), { kind: 'exact-files', paths: [target] })
    assert.equal((await writeFileTool.execute(input, toolCtx)).isError, false)
    assert.equal(await readFile(target, 'utf8'), 'ok')
    assert.equal(await outsideWorkspaceBoundary(localWorkspaceIO, target, root, []), null)
    assert.deepEqual(await writeFileTool.checkpointScope!({ ...input, path: target }, { ...toolCtx, projectDir: root }), {
      kind: 'exact-files', paths: [join(root, nested)],
    })

    ctx.mode = 'auto'
    assert.equal((await checkToolPermission(runCommandTool, { command: 'Get-Item $env:TEMP' }, ctx)).behavior, 'allow')
  })

  it('允许以目录联接作为工作区根', async () => {
    const fixture = await createFixture()
    try {
      const workspaceLink = join(fixture.root, 'workspace-link')
      await symlink(fixture.workspace, workspaceLink, directoryLinkType)

      assert.equal(
        await outsideWorkspaceBoundary(localWorkspaceIO, join('src', 'index.ts'), workspaceLink, []),
        null,
      )
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('允许显式授权的目录联接且不把真实目标路径一并授权', async () => {
    const fixture = await createFixture()
    try {
      const authorizedLink = join(fixture.root, 'authorized-link')
      const nestedFile = join(fixture.authorized, 'docs', 'guide.md')
      await mkdir(join(fixture.authorized, 'docs'), { recursive: true })
      await writeFile(nestedFile, '# guide')
      await symlink(fixture.authorized, authorizedLink, directoryLinkType)

      assert.equal(
        await outsideWorkspaceBoundary(localWorkspaceIO, join(authorizedLink, 'docs', 'guide.md'), fixture.workspace, [
          authorizedLink,
        ]),
        null,
      )
      assert.equal(
        await outsideWorkspaceBoundary(
          localWorkspaceIO,
          join(authorizedLink, 'future', 'nested', 'file.txt'),
          fixture.workspace,
          [authorizedLink],
        ),
        null,
      )
      assert.equal(
        await outsideWorkspaceBoundary(localWorkspaceIO, nestedFile, fixture.workspace, [authorizedLink]),
        resolve(nestedFile),
      )
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })

  it('拒绝从允许根内经目录联接逃逸，包括尚不存在的后代路径', async () => {
    const fixture = await createFixture()
    try {
      const authorizedLink = join(fixture.root, 'authorized-link')
      const escapeLink = join(fixture.authorized, 'escape')
      await symlink(fixture.authorized, authorizedLink, directoryLinkType)
      await symlink(fixture.outside, escapeLink, directoryLinkType)

      for (const candidate of [
        join(authorizedLink, 'escape', 'secret.txt'),
        join(authorizedLink, 'escape', 'future', 'nested', 'file.txt'),
      ]) {
        assert.equal(
          await outsideWorkspaceBoundary(localWorkspaceIO, candidate, fixture.workspace, [authorizedLink]),
          resolve(candidate),
        )
      }
    } finally {
      await rm(fixture.root, { recursive: true, force: true })
    }
  })
})

async function createFixture(): Promise<{
  root: string
  workspace: string
  authorized: string
  outside: string
}> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'whycode-path-safety-'))
  const workspace = join(root, 'workspace')
  const authorized = join(root, 'authorized')
  const outside = join(root, 'outside')
  await Promise.all([
    mkdir(join(workspace, 'src'), { recursive: true }),
    mkdir(authorized, { recursive: true }),
    mkdir(outside, { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(workspace, 'src', 'index.ts'), ''),
    writeFile(join(outside, 'secret.txt'), 'secret'),
  ])
  return { root, workspace, authorized, outside }
}
