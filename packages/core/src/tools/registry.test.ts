import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { GREP_TOOL_NAME } from './grep/index.ts'
import { GLOB_TOOL_NAME } from './list-glob/index.ts'
import { BUILTIN_TOOLS } from './registry.ts'
import { RUN_COMMAND_TOOL_NAME } from './run-command/index.ts'
import { EDIT_FILE_TOOL_NAME, WRITE_FILE_TOOL_NAME } from './write-edit/index.ts'

describe('内置工具注册表', () => {
  it('注册名唯一，并包含搜索、写入和编辑工具', () => {
    const names = BUILTIN_TOOLS.map((tool) => tool.name)
    assert.equal(new Set(names).size, names.length)
    for (const name of [
      GLOB_TOOL_NAME,
      GREP_TOOL_NAME,
      EDIT_FILE_TOOL_NAME,
      WRITE_FILE_TOOL_NAME,
    ]) {
      assert.ok(names.includes(name), `${name} 未注册`)
    }
    assert.equal(names.includes('DeleteFile'), false)
  })

  it('结构化写工具均声明串行语义和精确检查点', () => {
    for (const name of [EDIT_FILE_TOOL_NAME, WRITE_FILE_TOOL_NAME]) {
      const tool = BUILTIN_TOOLS.find((candidate) => candidate.name === name)
      assert.ok(tool)
      assert.equal(tool.isReadOnly, false)
      assert.equal(tool.kind, 'edit')
      assert.equal(typeof tool.checkpointScope, 'function')
    }
    assert.equal(BUILTIN_TOOLS.some((tool) => tool.name === 'BatchEdit'), false)
  })

  it('仅通过 WriteFile 提供脚本保存指引', () => {
    const tool = BUILTIN_TOOLS.find((candidate) => candidate.name === WRITE_FILE_TOOL_NAME)
    assert.ok(tool)
    assert.match(tool.prompt, /非交付脚本.*临时工作区/)
    assert.match(tool.prompt, /需要交付的项目脚本写入项目目录/)
  })

  it('RunCommand 保持执行审批但不承诺文件回滚', () => {
    const tool = BUILTIN_TOOLS.find((candidate) => candidate.name === RUN_COMMAND_TOOL_NAME)
    assert.ok(tool)
    assert.equal(tool.isReadOnly, false)
    assert.equal(tool.kind, 'execute')
    assert.equal(tool.checkpointScope, undefined)
    assert.match(tool.prompt, /前台执行，等待命令结束，不接受标准输入/)
    assert.doesNotMatch(tool.prompt, /python -c|node -e|导入第三方包|无法回滚/)
  })
})
