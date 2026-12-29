import assert from 'node:assert/strict'
import { it } from 'node:test'
import { asSchema } from 'ai'
import { manageCommandInputSchema } from './background-command/input.ts'
import { grepTool } from './grep/index.ts'
import { globTool, listDirTool } from './list-glob/index.ts'
import { webFetchRequestSchema } from './web-page/contract.ts'

const readLog = { action: 'read', taskId: 'C1' }
for (const [name, schema, input, key, minimum] of [
  ['ListDir', listDirTool.inputSchema, { path: '.' }, 'offset', 0],
  ['Glob', globTool.inputSchema, { pattern: '*' }, 'offset', 0],
  ['Grep', grepTool.inputSchema, { pattern: 'x' }, 'offset', 0],
  ['ManageCommand', manageCommandInputSchema, readLog, 'offset', 0],
  ['ManageCommand', manageCommandInputSchema, readLog, 'endOffset', 0],
  ['WebFetch', webFetchRequestSchema, { url: 'https://example.com/' }, 'offset', 1],
] as const) {
  it(`${name}.${key} 保留整数下限，安全整数上限仅在执行前校验`, async () => {
    const params = asSchema<unknown>(schema)
    const field = (await params.jsonSchema).properties?.[key]
    assert.ok(field && typeof field === 'object')
    assert.equal(field.type, 'integer')
    assert.equal(field.minimum, minimum)
    assert.ok(!('maximum' in field))
    assert.ok(params.validate)
    for (const value of [minimum, Number.MAX_SAFE_INTEGER]) {
      assert.ok((await params.validate({ ...input, [key]: value })).success)
    }
    for (const value of [minimum - 1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await params.validate({ ...input, [key]: value })).success, false)
    }
  })
}
