import assert from 'node:assert/strict'

export async function checkSessionServers(run, find, fill, capture) {
  await setupSessionServers(run)
  await checkServerSelection(run, find, capture)
  await checkMemberActions(run, find, fill, capture)
  await checkServerGroups(run, find, capture)
  await checkNewGroup(run, find, fill, capture)
  await checkGroupPicker(run, find, capture)
}

function setupSessionServers(run) {
  return run(() => {
    let connections = ['第一台', '训练节点', '数据服务器', '推理节点', '存储节点'].map((name, i) => ({
      id: crypto.randomUUID(), name, username: 'fixture', host: 'gpu' + i + '.test', port: 22,
      target: i === 4 ? undefined : 'host' + i, fingerprint: i === 4 ? undefined : 'verified',
      authentication: i === 2 ? 'password' : 'agent', hasSecret: false,
      status: i >= 2 ? 'disconnected' : 'connected',
    }))
    const first = { mode: 'ssh', target: 'host0', label: '第一台', home: '/home/fixture', workingDirectory: '/home/fixture/project' }
    let groups = []
    let hasCredentials = false
    const update = items => {
      connections = items
      window.dispatchEvent(new Event('focus'))
    }
    window.setHostStatus = (index, status) => update(connections.map((host, i) => i === index ? { ...host, status } : host))
    window.extendList = () => update([...connections, ...Array.from({ length: 20 }, (_, index) => ({
      ...connections[0], id: crypto.randomUUID(), target: 'more' + index, name: '训练节点'.repeat(18) + index,
    }))])
    window.requests = []
    window.whycode.ssh = async request => {
      window.requests.push(request)
      switch (request.action) {
        case 'list': return { ok: true, connections }
        case 'groups': return { ok: true, groups }
        case 'directory': return window.pendingDirectory?.promise ?? { ok: true, directory: { path: request.path || '/data', directories: request.path ? [] : ['project', 'datasets', 'models'] } }
        case 'connect': {
          const host = connections.find(item => item.id === request.id)
          if (host.authentication === 'password' && !hasCredentials) return { ok: false, error: '需要密码', credentialsRequired: true }
          if (!host.fingerprint && !request.fingerprint) {
            return { ok: true, connect: { status: 'trust-required', host: host.host, fingerprint: 'verified' } }
          }
          update(connections.map((item, i) => item.id === request.id
            ? { ...item, status: 'connected', target: 'host' + i, fingerprint: 'verified' } : item))
          return { ok: true, connect: { status: 'connected', home: first.home } }
        }
        case 'disconnect':
          update(connections.map(item => item.id === request.id ? { ...item, status: 'disconnected' } : item))
          return { ok: true }
        case 'save': {
          hasCredentials = true
          const { id, name, host, port, username, authentication } = request.connection
          if (id) return { ok: true, connection: connections.find(item => item.id === id) }
          const connection = { id: crypto.randomUUID(), name, host, port, username, authentication, status: 'disconnected' }
          update([...connections, connection])
          return { ok: true, connection }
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

async function chooseDirectory(find) {
  await find('选择此文件夹')
  await find('选择此文件夹', 'gone')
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
  await run(() => {
    document.querySelector('.wc-composer-editor').focus()
    document.execCommand('insertText', false, '@')
  })
  assert.equal(await run(() => !!document.querySelector('.wc-server-picker')), false)
  await run(() => { document.execCommand('selectAll'); document.execCommand('delete') })
  await capture('ssh-session-single')
  await find('SSH 已连接')
  await find('添加服务器', 'wait')
  assert.equal(await run(() => document.querySelector('[aria-label="会话服务器"] .lucide-crown') !== null), false)
  await find('添加服务器')
  await find('训练节点', 'wait')
  assert.equal(await run(() => document.querySelectorAll('[role="dialog"] :is(input, [aria-label^="连接 "])').length), 0)
  await run(() => { window.pendingDirectory = Promise.withResolvers() })
  await find('训练节点')
  await find('选择此文件夹', 'visible')
  assert.ok(await run(() => window.requests.some(request => request.action === 'directory')))
  await find('取消', 'click', '[role="dialog"]:has([aria-label="远端文件夹路径"]) button')
  await find('选择此文件夹', 'gone')
  await run(() => {
    window.pendingDirectory.resolve({ ok: false, error: '已关闭的目录请求' })
    delete window.pendingDirectory
  })
  assert.equal(await run(() => document.querySelector('[role="checkbox"][aria-label="训练节点"]').ariaChecked), 'false')
  assert.doesNotMatch(await run(() => document.body.innerText), /已关闭的目录请求/)
  await find('训练节点')
  await find('project', 'wait', '[role="dialog"] button')
  await capture('ssh-session-picker')
  await find('project', 'click', '[role="dialog"] button')
  await find('project', 'gone', '[role="dialog"] button')
  await chooseDirectory(find)
  await find('选择 训练节点 的工作目录', 'wait')
  assert.equal(await run(() => document.querySelector('[aria-label="选择 训练节点 的工作目录"]').textContent), '/data/project')
  assert.equal(await run(() => document.querySelector('fieldset .lucide-crown') !== null), false)
  await capture('ssh-session-add')
  await find('添加到会话')
  await find('临时服务器组·/home/fixture/project', 'visible', 'header button')
  await find('切换浏览的服务器', 'menu')
  await find('训练节点', 'wait', '[role="menuitemradio"]')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[role="menuitemradio"]')].map(item => item.innerText)), ['第一台', '训练节点'])
  await capture('ssh-session-switch')
  await find('训练节点', 'click', '[role="menuitemradio"]')
  await find('训练节点', 'gone', '[role="menuitemradio"]')
  await find('临时服务器组·/data/project', 'visible', 'header button')
  assert.equal(await run(() => document.querySelector('header button:has(.lucide-layers)').title), '打开 /data/project')
  assert.deepEqual(await run(() => {
    const section = document.querySelector('[aria-label="会话上下文"] section')
    const [heading, server] = section.querySelectorAll('h2 span')
    return [heading.innerText, server.innerText, heading.offsetTop === server.offsetTop, section.querySelector('.wc-session-context-body').innerText]
  }), ['环境信息', '训练节点', true, '当前目录不是 Git 仓库'])
  assert.equal(await run(() => window.requests.filter(request => request.action === 'session-add').length), 1)
  await checkServerReferences(run, find, capture)
  await find('SSH 2/2')
  await find('保存为服务器组', 'wait')
  assert.deepEqual(await run(() => window.requests.find(item => item.action === 'session-add').members),
    [{ target: 'host1', selectedDirectory: '/data/project' }])
  assert.deepEqual(await run(() => [...document.querySelectorAll('[aria-label="会话服务器"] .lucide-crown')].map(icon => [
    icon.closest('[title]').title, icon.parentElement.previousElementSibling.textContent, !!icon.closest('button'),
  ])), [['主服务器 · 本会话的 Skill 和项目 MCP 配置来自此服务器', '第一台', false]])
  assert.doesNotMatch(await run(() => document.querySelector('[aria-label="会话服务器"]').innerText), /主服务器|连接|\/home|\/data/)
}

async function checkServerReferences(run, find, capture) {
  // 环境菜单退出动画结束后会把焦点交还按钮，等这一步完成再向编辑器发送键盘事件。
  await find('切换浏览的服务器', 'focused')
  const options = '.wc-server-picker [role="option"]'
  const key = name => run(key => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key, bubbles: true, cancelable: true,
  })), name)
  const type = text => run(text => {
    document.querySelector('.wc-composer-editor').focus()
    document.execCommand('insertText', false, text)
  }, text)
  await run(() => window.setHostStatus(1, 'disconnected'))
  await find('SSH 1/2', 'wait')
  const connects = await run(() => window.requests.filter(item => item.action === 'connect').length)
  await type('比较@')
  await find('第一台', 'wait', options)
  assert.deepEqual(await run(selector => [...document.querySelectorAll(selector)].map(item =>
    [item.textContent, item.querySelector('[role="img"]').ariaLabel]), options), [['第一台', '已连接'], ['训练节点', '未连接']])
  await key('ArrowDown')
  await find('训练节点', 'wait', options + '[aria-selected="true"]')
  await capture('ssh-server-mentions')
  assert.equal(await key('Tab'), false, 'Tab 选择候选项并保留编辑焦点')
  await find('训练节点', 'wait', '.wc-composer-editor [data-kind="server"]')
  await type('和@第')
  await find('第一台', 'wait', options)
  assert.equal(await run(selector => document.querySelectorAll(selector).length, options), 1)
  await run(() => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', isComposing: true, bubbles: true, cancelable: true,
  })))
  assert.equal(await run(() => document.querySelector('.wc-composer-editor').textContent), '比较 训练节点 和@第')
  await key('Escape')
  await find('第一台', 'gone', options)
  await type('一')
  await find('第一台', 'wait', options)
  await key('Enter')
  await find('第一台', 'wait', '.wc-composer-editor [data-kind="server"]')
  await type('的结果')
  assert.equal(await run(async () => {
    const field = document.querySelector('.wc-composer-editor')
    document.execCommand('selectAll')
    await new Promise(resolve => requestAnimationFrame(resolve))
    const clipboardData = new DataTransfer()
    for (const type of ['cut', 'paste']) {
      field.dispatchEvent(new ClipboardEvent(type, { clipboardData, bubbles: true, cancelable: true }))
      await new Promise(resolve => requestAnimationFrame(resolve))
    }
    return clipboardData.getData('text/plain')
  }), '比较 server: "训练节点" 和 server: "第一台" 的结果')
  await find('第一台', 'wait', '.wc-composer-editor [data-kind="server"]')
  await key('Enter')
  await find('第一台', 'wait', '.wc-user-message-text [data-kind="server"]')
  assert.equal(await run(() => document.querySelector('.wc-user-message-text').textContent), '比较 训练节点 和 第一台 的结果')
  await run(async () => {
    const chip = document.querySelector('.wc-user-message-text [data-kind="server"]')
    const icon = new Image()
    icon.src = getComputedStyle(chip, '::before').maskImage.match(/url\("(.+)"\)/u)[1]
    await icon.decode()
  })
  assert.equal(await run(() => window.requests.filter(item => item.action === 'connect').length), connects)
  assert.equal(await run(() => document.querySelector('header button:has(.lucide-layers)').title), '打开 /data/project')
  await type('@训练')
  await find('训练节点', 'click', options)
  await find('训练节点', 'wait', '.wc-composer-editor [data-kind="server"]')
  await run(() => { document.execCommand('selectAll'); document.execCommand('delete') })
  await run(() => window.setHostStatus(1, 'connected'))
  await find('SSH 2/2', 'wait')
}

async function checkMemberActions(run, find, fill, capture) {
  await find('保存为服务器组')
  await find('保存', 'visible')
  await fill('input[aria-label="服务器组名称"]', '推理集群')
  await capture('ssh-session-save')
  await find('保存')
  await find('保存', 'gone')
  await find('推理集群·/data/project', 'visible', 'header button')
  await find('在 推理集群 中新建会话', 'wait')
  assert.equal(await run(() => document.querySelector('[aria-current="page"]').title), '推理集群')
  assert.equal(await run(() => document.querySelector('[title="更改项目：推理集群"]').innerText), '推理集群')
  await capture('ssh-session-sidebar')
  await find('在 推理集群 中新建会话')
  await find('在 推理集群 中新建会话', 'wait')
  assert.ok(await run(() => !!window.fromSidebar?.groupId))
  assert.doesNotMatch(await run(() => document.querySelector('header').innerText), /第一台|训练节点|\/home/)
  await find('推理集群', 'menu', 'button[title="更改项目：推理集群"]')
  await find('推理集群', 'wait', '[role="menuitem"]')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[role="menuitem"][aria-current="true"]')].map(el =>
    [el.innerText, !!el.querySelector('.lucide-check')])), [['推理集群', true]])
  await run(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  await find('推理集群', 'gone', '[role="menuitem"]')
  await find('SSH 2/2')
  await find('移除 训练节点')
  await find('移除', 'wait')
  assert.match(await run(() => document.querySelector('[role="alertdialog"]').textContent), /此服务器上仍有 1 个后台任务和 1 个终端。/)
  await capture('ssh-session-remove')
  await find('移除')
  await find('仅移除')
  await find('SSH 已连接', 'wait')
  await find('推理集群·/home/fixture/project', 'visible', 'header button')
  assert.equal(await run(() => window.requests.filter(item => item.action === 'session-remove').at(-1).keepFiles), true)
  await find('SSH 已连接')
  await find('添加服务器')
  await find('数据服务器')
  await find('请先连接服务器', 'visible', '[role="status"]')
  assert.equal(await run(() => window.requests.some(request => request.action === 'connect')), false)
  assert.equal(await run(() => !!document.querySelector('[aria-label="远端文件夹路径"],input[type="password"]')), false)
  await run(() => window.setHostStatus(2, 'connected'))
  await find('已连接', 'visible', '[aria-label="数据服务器"] [role="img"]')
  await find('数据服务器')
  await chooseDirectory(find)
  await find('添加到会话')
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
  await find('继续连接', 'visible')
  await fill('input[type="password"]', 'fixture')
  await find('继续连接')
  await find('SSH 2/2', 'wait')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[aria-label="项目"] button[aria-expanded] [role="img"]')].map(dot => dot.ariaLabel)), ['已连接', '已连接'])
}

async function checkServerGroups(run, find, capture) {
  await run(() => Views.showSettings(undefined, async (workspace, groupId) => {
    window.selectedWorkspace = workspace
    window.selectedGroupId = groupId
    return true
  }))
  await find('新建会话', 'wait')
  await find('新建组', 'wait')
  assert.doesNotMatch(await run(() => document.body.innerText), /多服务器会话/)
  await run(() => { window.setHostStatus(0, 'connecting'); window.setHostStatus(1, 'disconnected') })
  await find('连接中…', 'visible')
  const connectCount = await run(() => window.requests.filter(item => item.action === 'connect').length)
  await capture('ssh-session-group')
  await find('新建会话')
  await find('新建会话', 'wait')
  assert.equal(await run(() => document.querySelector('[role="dialog"]') !== null), false)
  assert.equal(await run(() => window.requests.filter(item => item.action === 'connect').length), connectCount)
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
  await find('将 训练节点 设为主服务器')
  await find('保存')
  await find('保存', 'gone')
  await find('新建会话')
  await find('新建会话', 'wait')
  assert.deepEqual(await run(() => window.selectedWorkspace.members), [
    { target: 'host1', selectedDirectory: '/data/project' },
    { target: 'host0', selectedDirectory: '/home/fixture/project' },
  ])
  assert.equal(await run(() => window.selectedGroupId === window.fromSidebar.groupId), true)
  await find('推理集群 的更多选项', 'menu')
  await find('编辑服务器组')
  await find('将 训练节点 设为主服务器', 'wait', 'button[aria-pressed="true"]')
  await find('选择 训练节点 的工作目录')
  await find('请先连接服务器', 'visible', '[role="status"]')
  assert.equal(await run(() => document.querySelector('[aria-label="训练节点"]').ariaChecked), 'true')
  await find('第一台', 'click', '[role="checkbox"]')
  await find('选择 第一台 的工作目录', 'gone')
  await find('第一台', 'click', '[role="checkbox"]')
  await find('正在连接，请稍后选择', 'visible', '[role="status"]')
  assert.equal(await run(() => window.requests.filter(item => item.action === 'connect').length), connectCount)
  await run(() => { window.setHostStatus(0, 'connected'); window.setHostStatus(1, 'connected') })
  await find('已连接', 'visible', '[aria-label="训练节点"] [role="img"]')
  await find('选择 训练节点 的工作目录')
  await find('选择此文件夹', 'wait')
  assert.equal(await run(() => document.querySelector('[aria-label="远端文件夹路径"]').value), '/data/project')
  await find('上一级文件夹')
  await chooseDirectory(find)
  assert.equal(await run(() => document.querySelector('[aria-label="选择 训练节点 的工作目录"]').textContent), '/data')
  await find('取消')
  await find('取消', 'gone')
}

async function checkNewGroup(run, find, fill, capture) {
  const remoteCount = () => run(() => window.requests.filter(item => ['connect', 'directory'].includes(item.action)).length)
  const initialCount = await remoteCount()
  await find('新建组')
  await find('存储节点')
  await find('请先连接服务器', 'visible', '[role="status"]')
  assert.equal(await run(() => document.querySelector('[role="checkbox"][aria-label="存储节点"]').ariaChecked), 'false')
  assert.equal(await remoteCount(), initialCount)
  await capture('ssh-session-offline')
  await find('取消')
  await find('取消', 'gone')
  await find('连接', 'click', 'div:has(> button[aria-label="添加 推理节点 的项目"]) > button')
  await find('添加 推理节点 的项目', 'wait')
  const connectArchive = () => find('连接', 'click', 'div:has(> button[aria-label="添加 存储节点 的项目"]) > button')
  await connectArchive()
  await find('取消', 'click', '[role="alertdialog"] button')
  await find('信任并连接', 'gone')
  await connectArchive()
  await find('信任并连接')
  await find('添加 存储节点 的项目', 'wait')
  await find('新建组')
  await find('保存', 'visible')
  await fill('input[aria-label="服务器组名称"]', '研发集群')
  const height = () => run(() => document.querySelector('[role="dialog"]:has(fieldset)').offsetHeight)
  const emptyHeight = await height()
  assert.equal(await run(() => document.querySelectorAll('fieldset button[aria-label^="连接 "]').length), 0)
  await capture('ssh-session-create-empty')
  for (const label of ['训练节点', '第一台', '数据服务器', '推理节点', '存储节点']) {
    await find(label)
    await chooseDirectory(find)
    await find('选择 ' + label + ' 的工作目录', 'wait')
    assert.equal(await height(), emptyHeight)
  }
  assert.equal(await run(() => document.querySelectorAll('[role="dialog"]:has(fieldset) input').length), 1)
  assert.equal(await run(() => new Set([...document.querySelectorAll('[aria-label$="的工作目录"]')].map(item => item.offsetLeft + item.offsetWidth)).size), 1)
  const primary = () => run(() => [...document.querySelectorAll('fieldset button[aria-pressed="true"]')].map(button => button.ariaLabel))
  assert.deepEqual(await primary(), ['将 训练节点 设为主服务器'])
  const beforeSwitch = await remoteCount()
  await find('将 推理节点 设为主服务器')
  await find('将 第一台 设为主服务器')
  assert.deepEqual(await primary(), ['将 第一台 设为主服务器'])
  assert.equal(await remoteCount(), beforeSwitch)
  await find('第一台', 'click', '[role="checkbox"]')
  assert.deepEqual(await primary(), ['将 训练节点 设为主服务器'])
  await find('第一台', 'click', '[role="checkbox"]')
  await chooseDirectory(find)
  assert.deepEqual(await primary(), ['将 训练节点 设为主服务器'])
  await find('将 数据服务器 设为主服务器')
  assert.deepEqual(await run(() => [...document.querySelectorAll('fieldset [role="checkbox"][aria-checked="true"]')].map(button => button.ariaLabel)),
    ['第一台', '训练节点', '数据服务器', '推理节点', '存储节点'])
  assert.equal(await height(), emptyHeight)
  await capture('ssh-session-create')
  await find('保存')
  await find('研发集群 的更多选项', 'wait')
  assert.deepEqual(await run(() => window.requests.filter(item => item.action === 'group-save').at(-1).group.members),
    [2, 1, 3, 4, 0].map(index => ({ target: 'host' + index, selectedDirectory: '/data' })))
  await find('新建组')
  const beforeSave = await remoteCount()
  await find('添加 SSH 连接')
  await find('保存', 'wait', '[role="dialog"] form button')
  await fill('input[placeholder="例如：开发服务器"]', '新节点')
  await fill('input[placeholder="主机名或 IP 地址"]', 'new.test')
  await fill('[role="dialog"] form input[autocomplete="off"]', 'fixture')
  await fill('input[type="password"]', 'fixture')
  await find('保存', 'click', '[role="dialog"] form button')
  await find('新节点', 'wait', '[role="checkbox"]')
  await find('请先连接服务器', 'visible', '[role="status"]')
  assert.equal(await remoteCount(), beforeSave)
  await find('取消')
  await find('取消', 'gone')
  await run(() => window.extendList())
  await find('新建组')
  await find('第一台', 'click', '[role="checkbox"]')
  await chooseDirectory(find)
  const longName = '训练节点'.repeat(18) + '19'
  await find(longName)
  await chooseDirectory(find)
  await find('选择 ' + longName + ' 的工作目录', 'wait')
  await find('将 ' + longName + ' 设为主服务器')
  assert.deepEqual(await primary(), ['将 ' + longName + ' 设为主服务器'])
  assert.ok(await run(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const list = dialog.querySelector('fieldset').parentElement
    return list.clientHeight > 0 && list.scrollHeight > list.clientHeight && list.scrollWidth === list.clientWidth
      && dialog.getBoundingClientRect().bottom <= innerHeight && dialog.scrollWidth === dialog.clientWidth
  }))
  await find(longName)
  await find('选择 ' + longName + ' 的工作目录', 'gone')
  await find('取消')
  await find('取消', 'gone')
  await run(() => Views.clearSettings())
  await find('新建会话', 'gone')
}

async function checkGroupPicker(run, find, capture) {
  await run(() => {
    for (let i = 0; i < 5; i++) window.setHostStatus(i, 'disconnected')
    window.requests = []
    Views.showProjectPicker(async (workspace, groupId) => {
      window.picked = { workspace, groupId }
      return true
    })
  })
  await find('选择项目', 'menu')
  await find('研发集群', 'wait', '[role="menuitem"]')
  assert.deepEqual(await run(() => [...document.querySelectorAll('[role="menuitem"]:has(.lucide-layers)')].map(item => item.innerText)),
    ['推理集群', '研发集群'])
  assert.equal(await run(() => !!document.querySelector('[role="menuitem"] .lucide-check')), false)
  await capture('ssh-project-picker')
  await find('研发集群', 'click', '[role="menuitem"]')
  await find('研发集群', 'gone', '[role="menuitem"]')
  const { workspace, groupId } = await run(() => window.picked)
  assert.equal(workspace.mode, 'ssh')
  assert.deepEqual(workspace.members.map(member => member.target), ['host2', 'host1', 'host3', 'host4', 'host0'])
  assert.deepEqual(await run(() => window.requests.map(item => item.action)), ['groups', 'list'])
  assert.equal(await run(async id => (await window.whycode.ssh({ action: 'groups' })).groups.find(group => group.id === id)?.name, groupId), '研发集群')
  await run(() => Views.clearSettings())
  await find('选择项目', 'gone')
}
