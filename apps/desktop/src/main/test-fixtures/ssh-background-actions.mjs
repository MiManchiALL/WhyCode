import assert from 'node:assert/strict'

export async function checkSshBackgroundActions(run, find, fill, capture) {
  const [first, second] = await run(() => {
    let connections = ['第一台', '第二台'].map((name, i) => ({
      id: crypto.randomUUID(), name, username: 'fixture', host: `host${i}.test`, port: 22,
      authentication: 'password', hasSecret: true, fingerprint: 'verified', status: 'disconnected',
    }))
    const ssh = window.whycode.ssh
    window.operations = []
    window.requests = []
    window.whycode.remoteHosts = async () => ({ ok: true, hosts: [] })
    window.whycode.onRemoteHostsChanged = () => () => {}
    window.whycode.ssh = async request => {
      if (request.action === 'list') return { ok: true, connections: connections.map((item, index) => ({ ...item, target: index ? 'other' : 'fixture' })) }
      if (request.action === 'groups') return { ok: true, groups: [] }
      if (request.action === 'save') return { ok: true, connection: connections.find(c => c.id === request.connection.id) }
      if (request.action === 'remove-local') connections = connections.filter(c => c.id !== request.id)
      if (['connect', 'remove', 'skills-sync', 'skills-clean'].includes(request.action)) {
        const { promise, resolve } = Promise.withResolvers()
        window.operations.push({ request, resolve })
        return promise
      }
      return ssh(request)
    }
    Views.showSshNavigation()
    return connections.map(connection => connection.id)
  })
  const finish = (request, result) => run(result => {
    const operation = window.operations.shift()
    operation.resolve(result)
    return operation.request
  }, result).then(actual => assert.deepEqual(actual, request))
  const leaveSettings = async () => {
    await find('返回 WhyCode')
    await run(() => document.querySelector('.wc-settings')?.getAnimations().forEach(animation => animation.finish()))
    await find('打开设置', 'wait')
  }
  const remove = async name => {
    await find(name + ' 的更多选项', 'menu')
    await find('删除连接', 'click', '[role="menu"][data-state="open"] [role="menuitem"]')
    await find('删除连接', 'wait', '[role="alertdialog"] button')
    assert.ok((await run(() => document.querySelector('[role="alertdialog"]').textContent)).includes(name))
    await find('删除连接', 'click', '[role="alertdialog"] button')
  }

  await remove('第一台')
  await remove('第二台')
  await leaveSettings()
  await finish({ action: 'remove', id: first }, { ok: false, error: '握手超时' })
  await finish({ action: 'remove', id: second }, { ok: false, error: '有修改', modifiedSkills: ['alpha', 'beta'] })
  await find('重试', 'wait')
  assert.equal(await run(() => document.querySelectorAll('[role="alertdialog"]').length), 1)
  assert.match(await run(() => document.querySelector('[role="alertdialog"]').textContent), /第一台.*握手超时/s)
  await capture('ssh-background-remove')
  await find('重试')
  await find('继续删除', 'wait')
  assert.match(await run(() => document.querySelector('[role="alertdialog"]').textContent), /第二台.*alpha.*beta/s)
  await find('取消')
  await finish({ action: 'remove', id: first }, { ok: false, credentialsRequired: true, error: '请重新输入密码' })
  await find('继续删除连接', 'wait')
  await find('仅删除本地配置')
  await find('本地配置已删除，远端文件已保留', 'wait', '[role="status"]')
  assert.deepEqual(await run(() => window.requests), [{ action: 'remove-local', id: first }])

  await find('切换会话')
  await find('连接 SSH', 'wait')
  await find('本地配置已删除，远端文件已保留', 'wait', '[role="status"]')
  await find('连接 SSH')
  await find('切换会话')
  await find('连接 SSH', 'gone')
  await finish({ action: 'connect', id: second }, { ok: false, credentialsRequired: true, error: '密码错误' })
  await find('继续连接', 'wait')
  await fill('input[type="password"]', 'fixture')
  await find('继续连接')
  await find('继续连接', 'gone')
  await finish({ action: 'connect', id: second }, { ok: true, connect: { status: 'trust-required', host: 'host1.test:22', fingerprint: 'test-key' } })
  await find('信任并连接')
  await finish({ action: 'connect', id: second, fingerprint: 'test-key' }, { ok: false, error: '服务器未响应' })
  await find('服务器未响应', 'wait', '[role="alert"]')
  assert.equal(await run(() => document.querySelector('[role="dialog"]')), null)

  await find('打开设置')
  await remove('第二台')
  await find('远端主机')
  await find('导出连接包', 'wait')
  await finish({ action: 'remove', id: second }, { ok: false, error: '连接超时' })
  await find('重试', 'wait')
  assert.ok(await run(() => {
    const dialog = document.querySelector('[role="alertdialog"]')
    return dialog.contains(document.elementFromPoint(innerWidth / 2, innerHeight / 2))
  }), '跨设置分类的确认框应位于最上层')
  await run(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  await find('重试', 'gone')
  await find('导出连接包', 'wait')

  await find('SSH 连接')
  await find('第二台 的更多选项', 'menu')
  await find('管理 Skill')
  await find('同步已选项')
  await find('关闭 Skill 管理')
  await leaveSettings()
  const sync = { action: 'skills-sync', id: second, skills: ['local'] }
  await finish(sync, { ok: false, credentialsRequired: true, error: '请补充密码' })
  await find('继续管理 Skill', 'wait')
  await fill('input[type="password"]', 'fixture')
  await find('继续管理 Skill')
  await find('继续管理 Skill', 'gone')
  await finish(sync, { ok: true, skillJob: { results: [{ id: 'local', ok: true }] } })
  await find('已同步 1 个 Skill', 'wait', '[role="status"]')

  await run(() => {
    window.mcpList = { ok: true, mcpProjects: [{ directory: '/project', digest: 'a'.repeat(64) }] }
    window.mcpRemove = { ok: false, error: '文件已更改' }
  })
  await find('打开设置')
  await find('第二台 的更多选项', 'menu')
  await find('管理远端 MCP 配置')
  await find('删除 /project 的 MCP 配置')
  await run(() => { window.mcpList = new Promise(resolve => { window.finishRead = resolve }) })
  await find('确认删除')
  await find('关闭 MCP 管理')
  assert.equal(await run(() => document.querySelector('[role="alert"]')?.textContent), '删除 第二台 的 MCP 配置失败：文件已更改')
  await leaveSettings()
  await run(() => window.finishRead({ ok: false, credentialsRequired: true, error: '读取已关闭' }))
  assert.equal(await run(() => window.operations.length), 0)
  assert.equal(await run(() => document.querySelector('[role$="dialog"]')), null)
}
