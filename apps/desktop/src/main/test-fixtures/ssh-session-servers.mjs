import assert from 'node:assert/strict'

export async function checkSessionServers(run, find, fill, capture) {
  await run(() => {
    const connections = ['第一台', '训练节点', '数据服务器'].map((name, i) => ({
      id: crypto.randomUUID(), name, username: 'fixture', host: 'gpu' + i + '.test', port: 22,
      target: 'host' + i, authentication: i === 2 ? 'password' : 'agent', hasSecret: false, fingerprint: 'verified',
      status: i === 2 ? 'disconnected' : 'connected',
    }))
    const first = { mode: 'ssh', target: 'host0', label: '第一台', home: '/home/fixture', workingDirectory: '/home/fixture/project' }
    const groups = []
    let hasCredentials = false
    window.requests = []
    window.whycode.ssh = async request => {
      window.requests.push(request)
      switch (request.action) {
        case 'list': return { ok: true, connections }
        case 'groups': return { ok: true, groups }
        case 'connect':
          return hasCredentials ? { ok: true, connect: { status: 'connected', home: first.home } }
            : { ok: false, error: '需要密码', credentialsRequired: true }
        case 'save': {
          hasCredentials = true
          return { ok: true, connection: connections[2] }
        }
        case 'group-save': {
          groups.push({ ...request.group, id: crypto.randomUUID() })
          return { ok: true, groups }
        }
        case 'session-add': return { ok: true, workspace: { ...first, additional: request.members.map(member => ({
          label: member.label, target: member.target, home: first.home, workingDirectory: member.selectedDirectory || first.home,
          scratchId: crypto.randomUUID(),
        })) } }
        case 'session-usage': return { ok: true, usage: { tasks: 1, terminals: 1 } }
        case 'session-remove': return request.keepFiles
          ? { ok: true, workspace: first }
          : { ok: false, cleanupFailed: true, error: '服务器未连接' }
        default: throw new Error(request.action)
      }
    }
    Views.showSettings('host0')
  })
  await find('SSH 已连接')
  await find('添加服务器')
  await find('训练节点')
  await fill('input[aria-label="训练节点 的会话名称"]', 'rank1')
  await fill('input[aria-label="训练节点 的工作目录"]', '/data/project')
  await capture('ssh-session-add')
  await find('添加到会话')
  await find('切换浏览的服务器', 'menu')
  await find('rank1', 'wait', '[role="menuitemradio"]')
  await capture('ssh-session-switch')
  await find('rank1', 'click', '[role="menuitemradio"]')
  await find('rank1', 'gone', '[role="menuitemradio"]')
  assert.match(await run(() => document.querySelector('[aria-label="会话上下文"]').innerText), /rank1\s+\/data\/project/)
  assert.equal(await run(() => window.requests.filter(request => request.action === 'session-add').length), 1)
  await find('SSH 2/2')
  await find('保存为服务器组', 'wait')
  assert.deepEqual(await run(() => window.requests.find(item => item.action === 'session-add').members),
    [{ target: 'host1', label: 'rank1', selectedDirectory: '/data/project' }])
  assert.match(await run(() => document.querySelector('[aria-label="会话服务器"]').innerText), /第一台\s*主服务器/)
  await capture('ssh-session-members')
  await find('保存为服务器组')
  await find('保存', 'visible')
  await fill('input[aria-label="服务器组名称"]', '推理集群')
  await capture('ssh-session-save')
  await find('保存')
  await find('保存', 'gone')
  await find('SSH 2/2')
  await find('移除 rank1')
  await find('移除', 'wait')
  assert.match(await run(() => document.querySelector('[role="alertdialog"]').textContent), /此服务器上仍有 1 个后台任务和 1 个终端。/)
  await capture('ssh-session-remove')
  await find('移除')
  await find('仅移除')
  await find('SSH 已连接', 'wait')
  assert.equal(await run(() => window.requests.filter(item => item.action === 'session-remove').at(-1).keepFiles), true)
  await find('SSH 已连接')
  await find('添加服务器')
  await find('数据服务器')
  await find('添加到会话')
  await find('继续连接', 'visible')
  await fill('input[type="password"]', 'fixture')
  await find('继续连接')
  await find('SSH 1/2', 'wait')
  assert.equal(await run(() => window.requests.filter(item => item.action === 'session-add').at(-1).members[0].target), 'host2')
  await run(() => Views.showSettings(undefined, async workspace => {
    window.selectedWorkspace = workspace
    return true
  }))
  await find('新建会话', 'wait')
  await run(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  await capture('ssh-session-group')
  await find('新建会话')
  await find('开始会话', 'wait')
  await capture('ssh-session-start')
  assert.equal(await run(() => document.querySelector('[aria-label="训练节点 的会话名称"]').value), 'rank1')
  await find('开始会话')
  await find('开始会话', 'gone')
  assert.deepEqual(await run(() => window.selectedWorkspace), {
    mode: 'ssh',
    members: [
      { target: 'host0', label: '第一台', selectedDirectory: '/home/fixture/project' },
      { target: 'host1', label: 'rank1', selectedDirectory: '/data/project' },
    ],
  })
  await run(() => Views.clearSettings())
  await find('新建会话', 'gone')
}
