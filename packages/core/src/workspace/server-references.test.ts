import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { it } from 'node:test'
import { createUserInputMessage } from '../attachments/messages.ts'
import { createBtwUserMessages } from '../prompts/btw.ts'
import { serverReferenceError, serverReferenceSource, serverReferenceText, type SshWorkspace } from './ssh.ts'

const first: SshWorkspace = { mode: 'ssh', target: 'a', label: '16root', workingDirectory: '/project', home: '/home/a' }
const other = { target: 'b', label: '25root', scratchId: randomUUID(), workingDirectory: '/project', home: '/home/b' }

it('普通消息和 BTW 只把选中的引用转换成 server 参数文本，不增加额外消息', () => {
  const text = `帮我比较 ${serverReferenceSource(first)} 和 ${serverReferenceSource(other)} 上的训练结果。`
  const expected = { role: 'user', content: '帮我比较 server: "16root" 和 server: "25root" 上的训练结果。' }
  assert.deepEqual(createUserInputMessage({ text }), expected)
  const btw = createBtwUserMessages({ text, attachments: [] })
  assert.equal(btw.length, 2)
  assert.deepEqual(btw[0], expected)
})

it('保留手写文字并转义名称中的双引号和反斜杠', () => {
  const typed = '@16root、25root、server: "16root" 和 user@example.org'
  assert.equal(serverReferenceText(typed), typed)
  const label = '训练 "A" \\ 50%'
  assert.equal(serverReferenceText(`${typed} ${serverReferenceSource({ label })}`), `${typed} server: ${JSON.stringify(label)}`)
})

it('引用跟随本次加入的身份，主机晋升不失效，移除及同名重加均须重新选择', () => {
  const text = serverReferenceSource(other)
  assert.equal(serverReferenceError(text, { ...first, additional: [other] }), undefined)
  assert.equal(serverReferenceError(text, { mode: 'ssh', ...other }), undefined)
  for (const workspace of [undefined, first, { ...first, additional: [{ ...other, scratchId: randomUUID() }] }]) {
    assert.match(serverReferenceError(text, workspace)!, /25root.*重新选择/)
  }
  assert.equal(serverReferenceError('普通 @25root', first), undefined)
})
