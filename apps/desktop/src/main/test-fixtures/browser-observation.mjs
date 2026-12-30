import assert from 'node:assert/strict'

/** 真实 Chromium 验证视口、滚动容器、遮挡与系统文件框，不访问外部站点。 */
export async function checkBrowserObservation(run, guest) {
  await guest.executeJavaScript(`document.body.insertAdjacentHTML('beforeend', \`<section id="observation">
    <button aria-label="Attach" onclick="document.body.dataset.attached='clicked';document.getElementById('upload').click()">+</button><input id="upload" type="file" hidden oncancel="document.body.dataset.chooser='cancelled'">
    <button style="display:none">Display hidden</button><button style="visibility:hidden">Visibility hidden</button>
    <div style="opacity:0"><button>Transparent parent</button></div>
    <div style="height:25px;overflow:hidden"><div style="height:80px"></div><button>Clipped item</button></div>
    <div style="position:relative;width:140px;height:40px"><button>Covered item</button><div style="position:absolute;inset:0;background:black"></div></div>
    <button style="position:absolute;top:1600px">Offscreen item</button>
    <button disabled>Disabled item</button>
    <button aria-label="Submit" aria-describedby="reason" disabled>First</button><span id="reason" hidden>Draft only</span>
    <button aria-label="Submit" onclick="document.body.dataset.submitted='second'">Second</button>
    <input type="checkbox" aria-label="Agree" checked>
    <textarea aria-label="Notes" readonly required>Line "one"&#10;[second line]</textarea>
    <div style="position:absolute;top:2000px">${'<p>Offscreen history</p>'.repeat(250)}</div>
  </section>\`)`)
  const snapshot = await run('one', 'text(await browser.snapshot());')
  assert.equal(snapshot.isError, false, snapshot.text)
  const observation = JSON.parse(snapshot.text.split('\n')[0])
  for (const name of ['Display hidden', 'Visibility hidden', 'Transparent parent', 'Clipped item', 'Covered item', 'Offscreen item', 'Offscreen history']) {
    assert.ok(!observation.nodes.some(node => node.name === name), `${name} 不进入可见快照`)
  }
  assert.ok(observation.nodes.some(node => node.name === 'Attach' && node.role === 'button' && node.bounds && node.point && node.tag === 'button'))
  assert.deepEqual(observation.viewport, { width: 1280, height: 800 })
  await checkTextSnapshot(run, guest, observation)
  const disabled = await run('one', 'const s=await browser.snapshot(); await browser.click({ref:s.nodes.find(n=>n.name==="Disabled item"&&n.role==="button").ref});')
  assert.equal(disabled.isError, true)
  assert.match(disabled.text, /元素不可用/)
  const attachment = await run('one', 'const s=await browser.snapshot(); await browser.click({ref:s.nodes.find(n=>n.name==="Attach"&&n.role==="button").ref});')
  assert.equal(attachment.isError, true, attachment.text)
  assert.match(attachment.text, /文件选择器.*已取消选择/)
  assert.equal(await guest.executeJavaScript('document.body.dataset.chooser'), 'cancelled', 'Chromium 真正取消文件选择')
  assert.equal(await guest.executeJavaScript('document.querySelector("#upload").files.length'), 0)
  const after = await run('one', 'text(await browser.snapshot());')
  assert.equal(after.isError, false, '文件选择事件不污染后续操作')
  const offscreen = await run('one', 'await browser.scroll({y:1400}); text(await browser.snapshot());')
  assert.equal(offscreen.isError, false, offscreen.text)
  assert.match(offscreen.text, /Offscreen item/)
  const stale = await run('one', 'const s=await browser.snapshot(); await browser.scroll({y:-1400}); await browser.click({ref:s.nodes.find(n=>n.name==="Offscreen item"&&n.role==="button").ref});')
  assert.equal(stale.isError, true)
  assert.match(stale.text, /不在可见视口内或被遮挡/)
  const outside = await run('one', 'await browser.click({x:100,y:928});')
  assert.equal(outside.isError, true)
  assert.match(outside.text, /1280×800/)
  await guest.executeJavaScript('document.getElementById("observation").remove()')
  await guest.executeJavaScript(`document.body.insertAdjacentHTML('beforeend', \`<section id="nested" style="position:fixed;left:400px;top:100px;width:800px;height:600px;overflow:auto;background:white">
    <button>Nested top</button><div style="height:900px"></div><button>Nested bottom</button>
  </section>\`)`)
  const nested = await run('one', 'await browser.scroll({y:600}); text(await browser.snapshot());')
  assert.equal(nested.isError, false, nested.text)
  assert.match(nested.text, /Nested bottom/)
  assert.ok(await guest.executeJavaScript('document.getElementById("nested").scrollTop>0 && scrollY===0'), '中心滚轮交给内部容器，不能误滚动文档')
  // 窄容器不再位于视口中心；引用决定滚轮落点，仍由 Chromium 选择真正的滚动祖先。
  await guest.executeJavaScript('document.getElementById("nested").style.cssText+=";left:20px;width:300px"')
  const targeted = await run('one', 'const s=await browser.snapshot(); await browser.scroll({y:-600,ref:s.nodes.find(n=>n.name==="Nested bottom"&&n.role==="button").ref}); text(await browser.snapshot());')
  assert.equal(targeted.isError, false, targeted.text)
  assert.match(targeted.text, /Nested top/)
  assert.equal(await guest.executeJavaScript('document.getElementById("nested").scrollTop'), 0)
  await guest.executeJavaScript('document.getElementById("nested").remove()')
  await checkScopedSnapshot(run, guest)
}

async function checkScopedSnapshot(run, guest) {
  await guest.executeJavaScript(`document.body.insertAdjacentHTML('beforeend', \`<section id="scopes">
    <button id="external" aria-label="Apply" onclick="document.body.dataset.applied='outside'">Outside</button>
    <div class="panel" role="group" aria-owns="external" aria-label="Transactions">
      <div role="presentation">Usage details</div>
      <input aria-label="Filter" value="old">
      <button aria-label="Apply" onclick="document.body.dataset.applied='inside'">Save</button>
      <button hidden>Hidden row</button><button style="position:absolute;top:1600px">Offscreen row</button>
    </div>
    <div class="panel"><button id="row ">Other panel</button></div>
  </section>\`)`)
  const snapshot = async options => {
    const result = await run('one', `text(await browser.snapshot(${JSON.stringify(options)}));`)
    assert.equal(result.isError, false, result.text)
    const [header, ...lines] = result.text.split('\n')
    return { ...JSON.parse(header), rows: lines.filter(line => line.startsWith('[')) }
  }
  const full = await snapshot({})
  assert.ok(!('selector' in full))
  assert.equal(full.nodes.filter(node => node.role === 'button' && node.name === 'Apply').length, 2)
  const selector = '#scopes > .panel'
  const scoped = await snapshot({ selector })
  assert.equal(scoped.selector, selector)
  assert.equal(scoped.total, scoped.nodes.length)
  assert.ok(scoped.total < full.total)
  assert.equal(scoped.nodes.filter(node => node.role === 'button' && node.name === 'Apply').length, 1)
  assert.ok(scoped.nodes.some(node => node.role === 'group' && node.name === 'Transactions'))
  const filter = scoped.nodes.find(node => node.name === 'Filter')
  assert.equal(filter.value, 'old')
  assert.deepEqual(filter.point, full.nodes.find(node => node.name === 'Filter').point, '局部坐标仍以整个网页视口为准')
  assert.doesNotMatch(JSON.stringify(scoped.nodes), /Outside|Other panel|Hidden row|Offscreen row|Username/)
  const index = scoped.nodes.findIndex(node => node.role === 'button' && node.name === 'Apply')
  const page = await snapshot({ selector, format: 'text', offset: index, limit: 1 })
  assert.equal(page.selector, selector)
  assert.equal(page.total, scoped.total)
  assert.equal(page.nextOffset, index + 1)
  assert.equal(page.rows.length, 1)
  const [, ref] = page.rows[0].match(/^\[([^\]]+)\] button "Apply"/)
  const clicked = await run('one', `await browser.click({ref:${JSON.stringify(ref)}});`)
  assert.equal(clicked.isError, false, clicked.text)
  assert.equal(await guest.executeJavaScript('document.body.dataset.applied'), 'inside')
  const input = await snapshot({ selector: '#scopes input[aria-label="Filter"]' })
  const filled = await run('one', `await browser.fill({ref:${JSON.stringify(input.nodes.find(node => node.role === 'textbox').ref)},value:"new"});`)
  assert.equal(filled.isError, false, filled.text)
  assert.equal(await guest.executeJavaScript('document.querySelector("#scopes input").value'), 'new')
  const stale = await run('one', `await browser.click({ref:${JSON.stringify(ref)}});`)
  assert.equal(stale.isError, true)
  assert.match(stale.text, /元素引用已失效/)
  assert.ok((await snapshot({ selector: '#scopes [role=presentation]' })).nodes.some(node => node.name === 'Usage details'))
  assert.equal((await snapshot({ selector: '#scopes [hidden]' })).total, 0)
  const escapedSelector = '#row\\ '
  const row = await snapshot({ selector: escapedSelector })
  assert.equal(row.selector, escapedSelector, '保留选择器末尾的转义空格')
  assert.ok(row.nodes.some(node => node.role === 'button' && node.name === 'Other panel'))
  for (const [invalid, reason] of [['   ', /不能为空/], ['div[', /valid selector|无效.*选择器/], ['#missing', /未匹配/]]) {
    const result = await run('one', `text(await browser.snapshot({selector:${JSON.stringify(invalid)}}));`)
    assert.equal(result.isError, true, result.text)
    assert.match(result.text, reason)
    assert.doesNotMatch(result.text, /Username|Usage details/)
  }
  await guest.executeJavaScript('document.querySelector("#scopes").remove()')
}

async function checkTextSnapshot(run, guest, { nodes, ...metadata }) {
  const result = await run('one', 'text(await browser.snapshot({format:"text"}));')
  assert.equal(result.isError, false, result.text)
  const [header, legend, ...lines] = result.text.split('\n')
  assert.deepEqual(JSON.parse(header), metadata)
  assert.match(legend, /bounds=\[x,y,width,height\] point=\[x,y\]/)
  const rows = lines.filter(line => line.startsWith('['))
  assert.equal(rows.length, nodes.length)
  assert.doesNotMatch(result.text, /Covered item|Offscreen item|Display hidden/)
  assert.match(result.text, /textbox "Notes".*value="Line \\"one\\"\\n\[second line\]"/)
  assert.match(result.text, /textbox "Notes".*readonly=true/)
  assert.match(result.text, /textbox "Notes".*required=true/)
  assert.match(result.text, /checkbox "Agree".*tag=input.*checked="true".*inputType="checkbox"/)
  const buttons = rows.filter(line => line.includes('button "Submit"'))
  assert.equal(buttons.length, 2, '同名控件各自保留引用和位置')
  assert.match(buttons[0], /description="Draft only".*disabled=true/)
  const button = nodes.find(node => node.name === 'Submit' && !node.disabled)
  const [, ref, bounds, point] = buttons[1].match(/^\[([^\]]+)\].* bounds=(\[.+\]) point=(\[.+\])$/)
  assert.deepEqual(JSON.parse(bounds), [button.bounds.x, button.bounds.y, button.bounds.width, button.bounds.height])
  assert.deepEqual(JSON.parse(point), [button.point.x, button.point.y])
  const click = `await browser.click({ref:${JSON.stringify(ref)}});`
  const clicked = await run('one', click)
  assert.equal(clicked.isError, false, clicked.text)
  assert.equal(await guest.executeJavaScript('document.body.dataset.submitted'), 'second')

  const page = await run('one', 'text(await browser.snapshot({format:"text",offset:1,limit:1}));')
  assert.equal(page.isError, false, page.text)
  assert.equal(JSON.parse(page.text.split('\n')[0]).nextOffset, 2)
  assert.equal(page.text.split('\n').filter(line => line.startsWith('[')).length, 1)
  const stale = await run('one', click)
  assert.equal(stale.isError, true)
  assert.match(stale.text, /元素引用已失效/)
}
