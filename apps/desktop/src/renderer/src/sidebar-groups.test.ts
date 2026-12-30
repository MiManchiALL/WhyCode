import assert from 'node:assert/strict'
import { it } from 'node:test'
import { sessionSshGroup } from './sidebar-preferences.ts'
import { groupSidebarSessions } from './sidebar-groups.ts'
import type { SessionListItem } from '../../shared/session.ts'

const project = { id: 'project', name: '项目', directory: 'E:\\project', sessionIds: ['pinned', 'older', 'newer'] }
const sessions = ['pinned', 'newer', 'recent', 'older'].map(id => ({ sessionId: id, pinned: id === 'pinned' }) as SessionListItem)

it('置顶仅展示一次，项目内会话保持活动时间顺序，未归属会话位于最近', () => {
  const grouped = groupSidebarSessions(sessions, [project], [])
  assert.deepEqual(grouped.pinned.map(item => item.sessionId), ['pinned'])
  assert.deepEqual(grouped.byProject.get(project.id)?.map(item => item.sessionId), ['newer', 'older'])
  assert.deepEqual(grouped.recent.map(item => item.sessionId), ['recent'])
})

it('移除项目即时释放分组；取消置顶回到所属项目，未知历史不根据路径推测归属', () => {
  assert.deepEqual(groupSidebarSessions(sessions, [], []).recent.map(item => item.sessionId), ['newer', 'recent', 'older'])
  const unpinned = sessions.map(item => ({ ...item, pinned: false }))
  assert.deepEqual(groupSidebarSessions(unpinned, [project], []).byProject.get(project.id)?.map(item => item.sessionId), ['pinned', 'newer', 'older'])
  assert.equal(groupSidebarSessions([], [project], []).byProject.size, 1)
})

const first = { target: 'gpu1', label: '训练节点', workingDirectory: '/project', home: '/home/fixture' }
const second = { target: 'gpu2', label: '数据服务器', workingDirectory: '/data', home: '/data', scratchId: crypto.randomUUID() }
const group = {
  id: 'group1', name: '训练集群',
  members: [{ target: first.target, selectedDirectory: '/project' }, { target: second.target, selectedDirectory: '' }],
}
const groupedSessions = sessions.map(session => ({
  ...session, workspace: { mode: 'ssh' as const, ...first, additional: [second] },
}))

it('多台服务器按组展示，优先于首台项目，置顶只出现一次，单台仍留在项目下', () => {
  const single = { ...sessions[3]!, workspace: { mode: 'ssh' as const, ...first } }
  const result = groupSidebarSessions([...groupedSessions.slice(0, 3), single], [project], [group])
  assert.deepEqual(result.serverGroups.map(item => item.name), ['训练集群'])
  assert.deepEqual(result.serverGroups[0]?.sessions.map(item => item.sessionId), ['newer', 'recent'])
  assert.equal(result.groupNames.get('pinned'), '训练集群')
  assert.deepEqual(result.pinned, [groupedSessions[0]])
  assert.deepEqual(result.byProject.get(project.id), [single])
  assert.deepEqual(result.recent, [])
})

it('同一批服务器对应多组或目录不一致时不猜组名，明确选中的组跟随改名并随会话清理', t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
  const values = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    get length() { return values.size },
    key: (index: number) => [...values.keys()][index],
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'localStorage', original)
    else Reflect.deleteProperty(globalThis, 'localStorage')
  })
  const other = { ...group, id: 'group2', name: '推理集群' }
  const different = { ...group, members: group.members.map(member => ({ ...member, selectedDirectory: '/other' })) }
  const names = (groups: typeof group[]) => groupSidebarSessions(groupedSessions, [project], groups).groupNames
  assert.equal(names([different]).get('newer'), '临时服务器组')
  assert.equal(names([group, other]).get('newer'), '临时服务器组')
  sessionSshGroup.set('newer', other.id)
  sessionSshGroup.set('older', group.id)
  assert.equal(names([group, other]).get('newer'), '推理集群')
  assert.equal(names([group]).get('newer'), '临时服务器组')
  const remaining = { ...sessions[1]!, workspace: { mode: 'ssh' as const, ...first } }
  assert.equal(groupSidebarSessions([remaining], [project], [other]).groupNames.get('newer'), '推理集群')
  assert.equal(names([group, { ...other, name: '新组名' }]).get('newer'), '新组名')
  sessionSshGroup.prune(new Set(['newer']))
  assert.equal(sessionSshGroup.get('older'), null)
  assert.equal(sessionSshGroup.get('newer'), other.id)
  sessionSshGroup.set('newer', null)
  assert.equal(sessionSshGroup.get('newer'), null)
})
