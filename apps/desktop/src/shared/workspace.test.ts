import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { mcpSettingsProject } from './settings.ts'
import {
  pendingManagedWorkspace,
  pendingWorktreeRequest,
  pendingWorktreeWorkspace,
  workspaceDisplayDirectory,
} from './workspace.ts'

describe('工作区展示目录', () => {
  it('MCP 项目入口只使用已落地的项目和匹配的 SSH 连接，不受普通断开影响', () => {
    const local = { mode: 'local' as const, workingDirectory: 'C:\\project' }
    assert.deepEqual(mcpSettingsProject('r', local, null), { runtimeId: 'r', label: local.workingDirectory })
    assert.equal(mcpSettingsProject('r', pendingManagedWorkspace('id', 'C:\\planned'), null), null)
    const workspace = { mode: 'ssh' as const, target: 'server', label: '旧名称', home: '/home/test', workingDirectory: '/project' }
    const ssh = {
      id: 'id', name: '当前名称', host: 'example.org', port: 22, username: 'user',
      authentication: 'password' as const, rememberSecret: false, hasSecret: false,
    }
    assert.equal(mcpSettingsProject('r', workspace, null), null)
    for (const status of ['connecting', 'releasing'] as const) {
      assert.equal(mcpSettingsProject('r', workspace, { ...ssh, status }), null)
    }
    for (const status of ['connected', 'disconnected', 'interrupted'] as const) {
      assert.deepEqual(mcpSettingsProject('r', workspace, { ...ssh, status }), { runtimeId: 'r', label: '当前名称 · /project' })
    }
  })

  it('直接展示 Local，并从 Worktree 绑定推导实际子目录', () => {
    assert.equal(workspaceDisplayDirectory({ mode: 'none' }), null)
    assert.equal(workspaceDisplayDirectory({
      mode: 'local',
      workingDirectory: 'C:\\work\\local',
    }), 'C:\\work\\local')
    assert.equal(workspaceDisplayDirectory({
      mode: 'managed',
      id: '11111111-1111-4111-8111-111111111111',
      workingDirectory: 'C:\\managed\\default',
      createdAt: '2026-08-05T01:02:03.000Z',
    }), 'C:\\managed\\default')
    assert.equal(workspaceDisplayDirectory(pendingManagedWorkspace(
      '22222222-2222-4222-8222-222222222222',
      'C:\\managed\\planned',
    )), 'C:\\managed\\planned')
    assert.equal(workspaceDisplayDirectory({
      mode: 'worktree',
      id: '11111111-1111-4111-8111-111111111111',
      repositoryDirectory: 'C:\\work\\source',
      worktreeDirectory: 'C:\\managed\\worktree',
      relativeWorkingDirectory: 'packages/desktop',
      baseCommit: '1'.repeat(40),
      baseRef: 'main',
      createdAt: '2026-07-31T01:02:03.000Z',
    }), 'C:\\managed\\worktree\\packages\\desktop')
  })

  it('待创建 Worktree 只展示来源目录，并可无损还原首条消息创建请求', () => {
    const request = {
      mode: 'worktree' as const,
      selectedDirectory: 'C:\\work\\source',
      baseRef: 'main',
      expectedBaseCommit: '2'.repeat(40),
      acknowledgeUncommittedChangesExcluded: true,
    }
    const pending = pendingWorktreeWorkspace(request)

    assert.equal(workspaceDisplayDirectory(pending), request.selectedDirectory)
    assert.deepEqual(pendingWorktreeRequest(pending), request)
  })
})
