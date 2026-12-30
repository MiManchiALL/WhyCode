import assert from 'node:assert/strict'

export async function checkSessionServers(run, find, fill, capture) {
  await setupSessionServers(run)
  await checkServerSelection(run, find, capture)
  await checkMemberActions(run, find, fill, capture)
  await checkServerGroups(run, find, fill, capture)
}

function setupSessionServers(run) {
  return run(() => {
    let connections = ['第一台', '训练节点', '数据服务器', '推理节点', '日志归档'].map((name, i) => ({
      id: crypto.randomUUID(), name, username: 'fixture', host: 'gpu' + i + '.test', port: 22,
      target: 'host' + i, authentication: i === 2 ? 'password' : 'agent', hasSecret: false, fingerprint: 'verified',
      status: i >= 2 ? 'disconnected' : 'connected',
    }))
    const first = { mode: 'ssh', target: 'host0', label: '第一台', home: '/home/fixture', workingDirectory: '/home/fixture/project' }
    let groups = []
    let hasCredentials = false
    const update = items => {
      connections = items
      window.dispatchEvent(new Event('focus'))
    }
    window.extendList = () => update([...connections, ...Array.from({ length: 20 }, (_, index) => ({
      ...connections[0], id: crypto.randomUUID(), target: 'more' + index, name: '训练节点'.repeat(18) + index,
    }))])
    window.requests = []
    window.whycode.ssh = async request => {
      window.requests.push(request)
      switch (request.action) {
        case 'list': return { ok: true, connections }
        case 'groups': return { ok: true, groups }
        case 'directory': return { ok: true, directory: { path: request.path || '/data', directories: request.path ? [] : ['project', 'datasets', 'models'] } }
        case 'connect':
          if (!hasCredentials) return { ok: false, error: '需要密码', credentialsRequired: true }
          update(connections.map(item => item.id === request.id ? { ...item, status: 'connected' } : item))
          return { ok: true, connect: { status: 'connected', home: first.home } }
        case 'disconnect':
          update(connections.map(item => item.id === request.id ? { ...item, status: 'disconnected' } : item))
          return { ok: true }
        case 'save': {
          hasCredentials = true
          return { ok: true, connection: connections[2] }
        }
        case 'group-save': {
          const id = request.group.id ?? crypto.randomUUID()
          const members = request.group.members.map(item => ({ ...item, label: connections.find(host => host.target === item.target).name }))
          groups = [...groups.filter(group => group.id !== id), { ...request.group, members, id }]
          return { ok: true, groups }
        }
        case 'session-add': return { ok: true, workspace: { ...first, additional: request.members.map(member => ({
          label: connections.find(host => host.target === member.target).name, target: member.target, home: first.home, workingDirectory: member.selectedDirectory || first.home,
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
}

async function checkServerSelection(run, find, capture) {
  await find('SSH 已连接', 'wait')
  for (const target of ['host1', 'host0', 'host1', 'host0']) {
    await run(id => Views.showSettings(id, async (workspace, groupId) => {
      window.fromSidebar = { workspace, groupId }
      return true
    }), target)
    const title = target === 'host0' ? '你好' : '比较训练结果'
    await find('重命名会话 ' + title, 'wait')
    assert.deepEqual(await run(() => [...document.querySelectorAll('header h1')].map(item => item.innerText)), [title])
  }
  assert.deepEqual(await run(() => [...document.querySelectorAll('[aria-label="项目"] button[aria-expanded] [role="img"]')].map(dot => dot.ariaLabel)), ['已连接', '未连接'])
  assert.ok(await run(() => !!document.querySelector('header .lucide-server')))
  await capture('ssh-session-single')
  await find('SSH 已连接')
  await find('添加服务器')
  await find('训练节点')
  await find('选择 训练节点 的工作目录', 'wait')
  assert.equal(await run(() => document.querySelectorAll('[role="dialog"] input').length), 0)
  await find('选择 训练节点 的工作目录')
  await find('project', 'wait', '[role="dialog"] button')
  await capture('ssh-session-picker')
  await find('project', 'click', '[role="dialog"] button')
  await find('project', 'gone', '[role="dialog"] button')
  await find('选择此文件夹')
  await find('选择此文件夹', 'gone')
  assert.equal(await run(() => document.querySelector('[aria-label="选择 训练节点 的工作目录"]').textContent), '/data/project')
  await capture('ssh-session-add')
  await find('添加到会话')
  await find('切换浏览的服务器', 'menu')
  await find('训练节点', 'wait', '[role="menuitemradio"]')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[role="menuitemradio"]')].map(item => item.innerText)), ['第一台', '训练节点'])
  await capture('ssh-session-switch')
  await find('训练节点', 'click', '[role="menuitemradio"]')
  await find('训练节点', 'gone', '[role="menuitemradio"]')
  const context = await run(() => document.querySelector('[aria-label="会话上下文"]').innerText)
  assert.match(context, /训练节点/)
  assert.doesNotMatch(context, /\/data/)
  await find('临时服务器组', 'visible', 'header button')
  assert.ok(await run(() => !!document.querySelector('header .lucide-layers')))
  assert.equal(await run(() => window.requests.filter(request => request.action === 'session-add').length), 1)
  await find('SSH 2/2')
  await find('保存为服务器组', 'wait')
  assert.deepEqual(await run(() => window.requests.find(item => item.action === 'session-add').members),
    [{ target: 'host1', selectedDirectory: '/data/project' }])
  assert.doesNotMatch(await run(() => document.querySelector('[aria-label="会话服务器"]').innerText), /主服务器|连接|\/home|\/data/)
}

async function checkMemberActions(run, find, fill, capture) {
  await find('保存为服务器组')
  await find('保存', 'visible')
  await fill('input[aria-label="服务器组名称"]', '推理集群')
  await capture('ssh-session-save')
  await find('保存')
  await find('保存', 'gone')
  await find('推理集群', 'visible', 'header button')
  await find('在 推理集群 中新建会话', 'wait')
  assert.equal(await run(() => document.querySelector('[aria-current="page"]').title), '推理集群')
  assert.equal(await run(() => document.querySelector('[title="更改项目：推理集群"]').innerText), '推理集群')
  await capture('ssh-session-sidebar')
  await find('在 推理集群 中新建会话')
  await find('在 推理集群 中新建会话', 'wait')
  assert.ok(await run(() => !!window.fromSidebar?.groupId))
  assert.doesNotMatch(await run(() => document.querySelector('header').innerText), /第一台|训练节点|\/home|\/data/)
  await find('SSH 2/2')
  await find('移除 训练节点')
  await find('移除', 'wait')
  assert.match(await run(() => document.querySelector('[role="alertdialog"]').textContent), /此服务器上仍有 1 个后台任务和 1 个终端。/)
  await capture('ssh-session-remove')
  await find('移除')
  await find('仅移除')
  await find('SSH 已连接', 'wait')
  await find('推理集群', 'visible', 'header button')
  assert.equal(await run(() => window.requests.filter(item => item.action === 'session-remove').at(-1).keepFiles), true)
  await find('SSH 已连接')
  await find('添加服务器')
  await find('数据服务器')
  await find('添加到会话')
  await find('继续连接', 'visible')
  await fill('input[type="password"]', 'fixture')
  await find('继续连接')
  await find('SSH 2/2')
  await find('断开 数据服务器')
  await find('确认')
  await find('SSH 1/2', 'wait')
  assert.equal(await run(() => window.requests.filter(item => item.action === 'session-add').at(-1).members[0].target), 'host2')
  await find('SSH 1/2')
  await find('连接 数据服务器', 'wait')
  await find('断开 第一台', 'wait')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[aria-label="会话服务器"] [role="img"]')].map(dot => dot.ariaLabel)), ['已连接', '未连接'])
  assert.doesNotMatch(await run(() => document.querySelector('[aria-label="会话服务器"]').innerText), /主服务器|连接|\/home|\/data/)
  await capture('ssh-session-members')
  await find('连接 数据服务器')
  await find('SSH 2/2', 'wait')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[aria-label="项目"] button[aria-expanded] [role="img"]')].map(dot => dot.ariaLabel)), ['已连接', '已连接'])
}

async function checkServerGroups(run, find, fill, capture) {
  await run(() => Views.showSettings(undefined, async (workspace, groupId) => {
    window.selectedWorkspace = workspace
    window.selectedGroupId = groupId
    return true
  }))
  await find('新建会话', 'wait')
  await find('新建组', 'wait')
  assert.doesNotMatch(await run(() => document.body.innerText), /多服务器会话/)
  await capture('ssh-session-group')
  await find('新建会话')
  await find('新建会话', 'wait')
  assert.equal(await run(() => document.querySelector('[role="dialog"]') !== null), false)
  assert.deepEqual(await run(() => window.fromSidebar), await run(() => ({ workspace: window.selectedWorkspace, groupId: window.selectedGroupId })))
  assert.deepEqual(await run(() => window.selectedWorkspace), {
    mode: 'ssh',
    members: [
      { target: 'host0', selectedDirectory: '/home/fixture/project' },
      { target: 'host1', selectedDirectory: '/data/project' },
    ],
  })
  await find('推理集群 的更多选项', 'menu')
  await find('编辑服务器组')
  await find('选择 训练节点 的工作目录', 'wait')
  assert.equal(await run(() => document.querySelector('[aria-label="服务器组名称"]').value), '推理集群')
  assert.equal(await run(() => document.querySelector('[aria-label="选择 训练节点 的工作目录"]').textContent), '/data/project')
  await find('取消')
  await find('取消', 'gone')
  await find('新建组')
  await find('保存', 'visible')
  await fill('input[aria-label="服务器组名称"]', '研发集群')
  const height = () => run(() => document.querySelector('[role="dialog"]').offsetHeight)
  const emptyHeight = await height()
  for (const label of ['第一台', '训练节点', '数据服务器', '推理节点', '日志归档']) {
    await find(label)
    await find('选择 ' + label + ' 的工作目录', 'wait')
    assert.equal(await height(), emptyHeight)
  }
  assert.equal(await run(() => document.querySelectorAll('[role="dialog"] input').length), 1)
  assert.equal(await run(() => new Set([...document.querySelectorAll('[aria-label$="的工作目录"]')].map(item => item.offsetLeft + item.offsetWidth)).size), 1)
  await capture('ssh-session-create')
  await find('保存')
  await find('研发集群 的更多选项', 'wait')
  assert.deepEqual(await run(() => window.requests.filter(item => item.action === 'group-save').at(-1).group.members),
    Array.from({ length: 5 }, (_, index) => ({ target: 'host' + index, selectedDirectory: '' })))
  await run(() => window.extendList())
  await find('新建组')
  const longName = '训练节点'.repeat(18) + '19'
  await find(longName)
  await find('选择 ' + longName + ' 的工作目录', 'wait')
  assert.ok(await run(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const list = dialog.querySelector('fieldset').parentElement
    return list.clientHeight > 0 && list.scrollHeight > list.clientHeight && list.scrollWidth === list.clientWidth
      && dialog.getBoundingClientRect().bottom <= innerHeight && dialog.scrollWidth === dialog.clientWidth
  }))
  await find('取消')
  await find('取消', 'gone')
  await run(() => Views.clearSettings())
  await find('新建会话', 'gone')
}
