import assert from 'node:assert/strict'
import { access, constants, mkdtemp, mkdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { asSchema } from 'ai'
import { ToolResultError, validateToolInput, type ToolContext } from './tool.ts'
import { globTool, listDirTool } from './list-glob/index.ts'
import { grepTool } from './grep/index.ts'
import { getRipgrepPath } from './search/ripgrep.ts'
import { localWorkspaceIO } from '../workspace/io.ts'

const bundled = join(import.meta.dirname, '../../../../apps/desktop/resources/remote',
  `ripgrep-${process.platform}-${process.arch}${process.platform === 'win32' ? '.exe' : ''}`)
const ripgrepPath = await access(bundled, constants.X_OK).then(() => bundled, getRipgrepPath)
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<{ root: string; ctx: ToolContext }> {
  const root = await mkdtemp(join(tmpdir(), 'whycode-search-'))
  roots.push(root)
  await mkdir(join(root, 'src', 'nested'), { recursive: true })
  await mkdir(join(root, 'node_modules', 'hidden'), { recursive: true })
  await writeFile(join(root, 'src', 'alpha.ts'), 'export const Alpha = 1\nneedle here\ncontext line\n')
  await writeFile(join(root, 'src', 'nested', 'beta.tsx'), 'const beta = "Needle"\n')
  await writeFile(join(root, 'src', 'nested', 'plain.txt'), 'needle in text\n')
  await writeFile(join(root, 'node_modules', 'hidden', 'ignored.ts'), 'needle ignored\n')
  return {
    root,
    ctx: {
      projectDir: root,
      additionalDirs: [],
      abortSignal: new AbortController().signal,
    },
  }
}

describe('高性能搜索工具', () => {
  it('模型可见的搜索参数只要求 pattern，页长由工具决定', async () => {
    const grep = await asSchema(grepTool.inputSchema).jsonSchema
    const glob = await asSchema(globTool.inputSchema).jsonSchema
    assert.deepEqual(Object.keys(grep.properties ?? {}).sort(), ['caseSensitive', 'gitignore', 'include', 'offset', 'outputMode', 'path', 'pattern'])
    assert.deepEqual(Object.keys(glob.properties ?? {}).sort(), ['gitignore', 'offset', 'path', 'pattern'])
    assert.deepEqual(grep.required, ['pattern'])
    assert.deepEqual(glob.required, ['pattern'])
    for (const option of [{ limit: 1 }, { context: 1 }, { literal: true }]) {
      assert.equal((await validateToolInput(grepTool, { pattern: 'x', ...option })).success, false)
    }
    assert.equal((await validateToolInput(globTool, { pattern: '*', limit: 1 })).success, false)
    assert.equal((await validateToolInput(listDirTool, { path: '.', recursive: true })).success, false)
  })

  for (const fallback of [false, true]) {
    const testSearch = (name: string, run: (env: Awaited<ReturnType<typeof fixture>>) => Promise<void>) => {
      it((fallback ? '回退' : '原生') + name, {
        skip: !fallback && !ripgrepPath && '随包 ripgrep 和 PATH 中的 rg 均不可用',
      }, async () => {
        const env = await fixture()
        env.ctx.workspaceIO = fallback
          ? { ...localWorkspaceIO, identity: 'fallback-fixture' }
          : { ...localWorkspaceIO, ripgrepPath: ripgrepPath! }
        await run(env)
      })
    }

    testSearch(' Grep 忽略 include 排除文件的二进制警告，保留筛选范围内的诊断', async ({ ctx, root }) => {
      await writeFile(join(root, 'a.ts'), 'match\n')
      // 先输出文本匹配，再在后续缓冲区遇到 NUL，才会触发 rg 的二进制警告。
      await writeFile(join(root, 'other.ts'), 'match\n' + 'x\n'.repeat(50_000) + '\0')
      const query = { pattern: 'match', include: '?.ts' }
      assert.equal((await grepTool.execute(query, ctx)).data, 'a.ts:1:match')
      assert.equal((await grepTool.execute({ ...query, path: 'other.ts' }, ctx)).data, '（无匹配）')
      if (!fallback) {
        await assert.rejects(grepTool.execute({ pattern: 'match', include: '*.ts' }, ctx), /other\.ts.*binary file/)
      }
    })

    testSearch('预筛不漏掉 ? 匹配的中文和 emoji，最终仍只匹配一个字符', async ({ ctx, root }) => {
      const names = ['a.ts', '中.ts', '😀.ts']
      await writeFile(join(root, '.gitignore'), '忽.ts\n')
      for (const name of [...names, '忽.ts', '中文.ts', '😀😀.ts']) await writeFile(join(root, name), 'hit\n')
      assert.deepEqual((await globTool.execute({ pattern: './?.ts' }, ctx)).data.split('\n').sort(), names)
      for (const outputMode of ['content', 'count', 'files_with_matches'] as const) {
        const result = await grepTool.execute({ pattern: 'hit', include: '?.ts', outputMode }, ctx)
        const suffix = outputMode === 'content' ? ':1:hit' : outputMode === 'count' ? ':1' : ''
        assert.deepEqual(result.data.split('\n').sort(), names.map(name => name + suffix))
      }
    })

    testSearch(' Glob 区分根目录缺失、路径是文件和没有匹配项', async ({ ctx }) => {
      await assert.rejects(globTool.execute({ path: 'missing/subdir', pattern: '*.ts' }, ctx),
        { message: '搜索路径不存在' })
      assert.deepEqual(await globTool.execute({ path: 'src/alpha.ts', pattern: '*.ts' }, ctx),
        { data: '搜索路径应为目录', isError: true })
      assert.deepEqual(await globTool.execute({ path: 'src', pattern: 'missing.ts' }, ctx),
        { data: '（无匹配文件）', isError: false })
    })

    testSearch(' Glob 跨目录按文件修改时间选页，每页独立折叠目录', async ({ root, ctx }) => {
      const base = 'packages/example/source'
      await mkdir(join(root, base, 'nested'), { recursive: true })
      await mkdir(join(root, base, 'empty.ts'))
      const names = Array.from({ length: 196 }, (_, n) => String(n).padStart(3, '0') + '.ts')
      const newestFirst = ['z.ts', ...names.slice(0, 195), 'nested/f.ts', 'nested/e.ts', 'nested/d.ts', 'nested/c.ts',
        'nested/b.ts', 'nested/a.ts', 'y.ts', '195.ts']
      for (const [n, name] of newestFirst.entries()) {
        const path = join(root, base, name)
        await writeFile(path, '')
        const seconds = 1_700_000_000 - n
        await utimes(path, seconds, seconds)
      }
      const first = await globTool.execute({ path: base, pattern: '*.ts' }, ctx)
      assert.deepEqual(first.data.split('\n'), ['# ' + base + '/', 'z.ts', ...names.slice(0, 195), '## nested/', 'f.ts', 'e.ts', 'd.ts', 'c.ts', '[用 offset=200 继续]'])
      const next = await globTool.execute({ path: base, pattern: '*.ts', offset: 200 }, ctx)
      assert.deepEqual(next.data.split('\n'), ['# ' + base + '/', '## nested/', 'b.ts', 'a.ts', '# ' + base + '/', 'y.ts', '195.ts'])
    })

    testSearch(' Glob 路径过长时按实际文件数续页，时间相同的文件无重复或遗漏', async ({ root, ctx }) => {
      const names = Array.from({ length: 421 }, (_, n) => String(n).padStart(3, '0') + '-' + '测'.repeat(60) + '.log')
      for (const name of names) {
        const path = join(root, name)
        const seconds = name === names.at(-1) ? 1_700_000_001 : 1_700_000_000
        await writeFile(path, '')
        await utimes(path, seconds, seconds)
      }
      const files: string[] = []
      for (;;) {
        const result = await globTool.execute({ pattern: '*.log', offset: files.length }, ctx)
        assert.equal(result.isError, false)
        assert.ok(Buffer.byteLength(result.data) <= 32 * 1024)
        const rows = result.data.split('\n')
        const next = rows.at(-1)?.match(/^\[用 offset=(\d+) 继续\]$/)
        if (next) rows.pop()
        assert.ok(rows.length > 0 && rows.length < 200)
        files.push(...rows)
        if (!next) break
        assert.equal(Number(next[1]), files.length)
        assert.ok(files.length < names.length)
      }
      assert.equal(files[0], names.at(-1))
      assert.deepEqual(files.sort(), names)
    })

    testSearch('目录搜索按 gitignore 开关应用各级规则，明确指定文件仍可读', async ({ ctx, root }) => {
      await writeFile(join(root, '.gitignore'), 'git.ts\n')
      await writeFile(join(root, '.ignore'), '*.drop.ts\nkeep.ts\n')
      await writeFile(join(root, '.rgignore'), '!keep.ts\n')
      await writeFile(join(root, 'src', 'nested', '.ignore'), '!exception.drop.ts\n')
      await mkdir(join(root, '.git', 'info'), { recursive: true })
      await writeFile(join(root, '.git', 'info', 'exclude'), 'excluded.ts\n')
      const names = ['.hidden.ts', 'a.drop.ts', 'exception.drop.ts', 'excluded.ts', 'git.ts', 'keep.ts']
      for (const name of [...names, 'miss.txt']) {
        await writeFile(join(root, 'src', 'nested', name), 'marker\n')
      }
      for (const gitignore of [undefined, false]) {
        const expected = gitignore === false ? names : ['.hidden.ts', 'exception.drop.ts', 'keep.ts']
        for (const [path, include] of [['.', 'src/nested/*.ts'], ['src/nested', '*.ts']] as const) {
          const grep = await grepTool.execute({ path, include, pattern: 'marker', outputMode: 'files_with_matches', gitignore }, ctx)
          assert.deepEqual(grep.data.split('\n'), ['# src/nested/', ...expected])
          const glob = await globTool.execute({ path, pattern: include, gitignore }, ctx)
          const [directory, ...files] = glob.data.split('\n')
          assert.equal(directory, '# src/nested/')
          assert.deepEqual(files.sort(), expected)
        }
      }
      const explicit = await grepTool.execute({ path: 'src/nested/git.ts', pattern: 'marker' }, ctx)
      assert.equal(explicit.data, 'src/nested/git.ts:1:marker')
      assert.equal((await globTool.execute({ path: 'src', pattern: './*.ts' }, ctx)).data, 'src/alpha.ts')
      assert.equal((await grepTool.execute({ path: 'src', pattern: 'marker', include: './*.ts' }, ctx)).data, '（无匹配）')
    })

    testSearch(' Grep 三种模式按连续目录折叠路径，保留同名文件、正文和顺序', async ({ root, ctx }) => {
      const path = 'packages/example/source'
      await mkdir(join(root, path, 'nested'), { recursive: true })
      await writeFile(join(root, path, 'a.ts'), 'hit https://example.org/a/b:c\n')
      await writeFile(join(root, path, 'nested/a.ts'), 'hit hit\nother\n  hit # nested/\n')
      await writeFile(join(root, path, 'nested/b.ts'), 'hit ./a/b\n')
      await writeFile(join(root, path, 'z.ts'), 'last hit\n')
      const query = { path, pattern: 'hit' }
      const heading = '# ' + path + '/'
      assert.deepEqual((await grepTool.execute(query, ctx)).data.split('\n'), [
        heading, 'a.ts:1:hit https://example.org/a/b:c', '## nested/', 'a.ts', '1:hit hit', '3:  hit # nested/',
        'b.ts:1:hit ./a/b', heading, 'z.ts:1:last hit',
      ])
      const files = await grepTool.execute({ ...query, outputMode: 'files_with_matches' }, ctx)
      assert.deepEqual(files.data.split('\n'), [heading, 'a.ts', '## nested/', 'a.ts', 'b.ts', heading, 'z.ts'])
      const counts = await grepTool.execute({ ...query, outputMode: 'count' }, ctx)
      assert.deepEqual(counts.data.split('\n'), [heading, 'a.ts:1', '## nested/', 'a.ts:2', 'b.ts:1', heading, 'z.ts:1'])
    })

    testSearch(' Grep 区分目录标题和折叠后以井号开头的匹配行', async ({ root, ctx }) => {
      const path = '# packages/example/source'
      await mkdir(join(root, path), { recursive: true })
      await writeFile(join(root, path, '!first.txt'), 'hit\n')
      await writeFile(join(root, path, '## nested'), 'hit/\n')
      await writeFile(join(root, path, 'a.txt'), 'hit\n')
      await writeFile(join(root, path, 'b.txt'), 'hit\n')
      const result = await grepTool.execute({ path, pattern: 'hit' }, ctx)
      assert.deepEqual(result.data.split('\n'), [
        '# ' + path + '/', '!first.txt:1:hit', './## nested:1:hit/', 'a.txt:1:hit', 'b.txt:1:hit',
      ])

      await writeFile(join(root, '# root'), 'hit/\n')
      const flat = await grepTool.execute({ path: '# root', pattern: 'hit' }, ctx)
      assert.equal(flat.data, './# root:1:hit/')
    })

    testSearch(' Grep 按匹配行或文件每页返回 250 条', async ({ root, ctx }) => {
      const path = 'src/nested'
      const heading = '# src/nested/'
      const names = Array.from({ length: 251 }, (_, n) => String(n).padStart(3, '0') + '.txt')
      for (const name of names) await writeFile(join(root, path, name), 'hit hit\nother\nhit\n')
      for (const outputMode of ['files_with_matches', 'count'] as const) {
        const query = { path, pattern: 'hit', outputMode }
        const entries = outputMode === 'count' ? names.map(name => name + ':2') : names
        const first = await grepTool.execute(query, ctx)
        assert.deepEqual(first.data.split('\n'), [heading, ...entries.slice(0, 250), '[用 offset=250 继续]'])
        assert.equal((await grepTool.execute({ ...query, offset: 250 }, ctx)).data, path + '/' + entries[250])
      }
      const query = { path, pattern: 'hit' }
      const first = await grepTool.execute({ ...query, offset: 1 }, ctx)
      const rows = names.slice(1, 125).flatMap(name => [name, '1:hit hit', '3:hit'])
      assert.deepEqual(first.data.split('\n'), [heading, '000.txt:3:hit', ...rows, '125.txt:1:hit hit', '[用 offset=251 继续]'])
      const next = await grepTool.execute({ ...query, offset: 251 }, ctx)
      assert.deepEqual(next.data.split('\n').slice(0, 5), [heading, '125.txt:3:hit', '126.txt', '1:hit hit', '3:hit'])
      assert.equal((await grepTool.execute({ ...query, offset: 500 }, ctx)).data, 'src/nested/250.txt\n1:hit hit\n3:hit')
    })

    testSearch('显式目录作为搜索起点，内部文件仍遵循项目规则', async ({ root, ctx }) => {
      const path = 'logs/inner'
      await mkdir(join(root, path), { recursive: true })
      await writeFile(join(root, '.gitignore'), 'logs/\nlogs/**/private.log\n')
      for (const name of ['debug.log', 'private.log']) await writeFile(join(root, path, name), 'trace')
      assert.equal((await globTool.execute({ pattern: '*.log' }, ctx)).data, '（无匹配文件）')
      assert.equal((await globTool.execute({ path, pattern: '*.log' }, ctx)).data, path + '/debug.log')
      assert.equal((await grepTool.execute({ path, pattern: 'trace' }, ctx)).data, path + '/debug.log:1:trace')
      const both = await globTool.execute({ path, pattern: '*.log', gitignore: false }, ctx)
      assert.deepEqual(both.data.split('\n').sort(), [path + '/debug.log', path + '/private.log'])
    })

    testSearch('搜索的深分页按实际显示行数推进，UTF-8 回包有界', async ({ ctx, root }) => {
      const path = 'deep.log'
      const line = '中'.repeat(100)
      await writeFile(join(root, path), (line + '\n').repeat(5_000))
      let offset = 4_700
      while (offset < 5_000) {
        const result = await grepTool.execute({ path, pattern: '中', offset }, ctx)
        assert.equal(result.isError, false)
        assert.ok(Buffer.byteLength(result.data) <= 32 * 1024)
        const rows = result.data.split('\n')
        assert.equal(rows.shift(), path)
        const next = rows.at(-1)?.match(/offset=(\d+)/)
        if (next) rows.pop()
        assert.ok(rows.length > 0)
        for (const row of rows) assert.equal(row, `${++offset}:${line}`)
        if (next) assert.equal(Number(next[1]), offset)
        else assert.equal(offset, 5_000)
      }
      assert.equal((await grepTool.execute({ path, pattern: '中', offset }, ctx)).data, '（已到结果末尾）')
    })

    testSearch('递归搜索固定跳过 .git 和 node_modules，其余目录按忽略规则筛选', async ({ root, ctx }) => {
      const directories = ['.git', 'node_modules', 'src/nested/.git', 'src/nested/node_modules', 'build', 'dist', 'src/.cache']
      for (const path of directories) {
        const directory = join(root, path)
        await mkdir(directory, { recursive: true })
        await writeFile(join(directory, 'target.txt'), 'needle\n')
      }
      await writeFile(join(root, '.gitignore'), 'dist/\n')

      for (const gitignore of [undefined, false]) {
        const paths = gitignore === false
          ? ['build/target.txt', 'dist/target.txt', 'src/.cache/target.txt']
          : ['build/target.txt', 'src/.cache/target.txt']
        const glob = await globTool.execute({ pattern: '**/target.txt', gitignore }, ctx)
        const grep = await grepTool.execute({ pattern: 'needle', include: '**/target.txt', outputMode: 'files_with_matches', gitignore }, ctx)
        assert.deepEqual(glob.data.split('\n').sort(), paths)
        assert.deepEqual(grep.data.split('\n'), paths)
      }
      const include = 'node_modules/**/*.ts'
      assert.equal((await grepTool.execute({ pattern: 'needle', include, gitignore: false }, ctx)).data, '（无匹配）')
      assert.equal((await globTool.execute({ pattern: include, gitignore: false }, ctx)).data, '（无匹配文件）')
      const path = 'node_modules/hidden'
      assert.equal((await globTool.execute({ path, pattern: '*.ts' }, ctx)).data, path + '/ignored.ts')
      assert.equal((await grepTool.execute({ path, pattern: 'needle', include: '*.ts' }, ctx)).data, path + '/ignored.ts:1:needle ignored')
    })
  }

  it('Glob 的 brace 模式支持递归及相对于搜索目录的匹配', async () => {
    const { ctx } = await fixture()
    const recursive = await globTool.execute({ pattern: '**/*.{ts,tsx}', path: 'src' }, ctx)
    assert.deepEqual(recursive.data.split('\n').sort(), ['src/alpha.ts', 'src/nested/beta.tsx'])
    const direct = await globTool.execute({ pattern: 'src/*.{ts,tsx}' }, ctx)
    assert.equal(direct.data, 'src/alpha.ts')
    for (const pattern of ['{alpha.ts,archive:old}', 'alph{a..c}.ts', '[[:alpha:]]*.ts']) {
      assert.equal((await globTool.execute({ pattern, path: 'src' }, ctx)).data, 'src/alpha.ts')
    }
  })

  it('只将指定搜索路径的缺失归为找不到文件，保留权限与可执行文件故障', async () => {
    const { ctx, root } = await fixture()
    const external = await fixture()
    const target = join(external.root, 'missing')
    await assert.rejects(grepTool.execute({ path: target, pattern: 'x' }, { ...ctx, additionalDirs: [external.root] }),
      { message: '搜索路径不存在' })
    const denied = Object.assign(new Error('permission denied'), { code: 'EACCES' })
    for (const tool of [grepTool, globTool]) {
      await assert.rejects(tool.execute({ pattern: 'x' }, {
        ...ctx, workspaceIO: { ...localWorkspaceIO, fs: { ...localWorkspaceIO.fs, stat: async () => { throw denied } } },
      }), error => error === denied)
      await assert.rejects(tool.execute({ pattern: 'x' }, {
        ...ctx, workspaceIO: { ...localWorkspaceIO, ripgrepPath: join(root, 'missing-ripgrep') },
      }), { code: 'ENOENT' })
    }
  })

  it('Grep 可按文件类型和大小写匹配，只返回匹配行', async () => {
    const { ctx } = await fixture()
    const content = await grepTool.execute(
      {
        pattern: 'needle',
        path: 'src',
        include: '*.{ts,tsx}',
        caseSensitive: false,
        outputMode: 'content',
      },
      ctx,
    )
    assert.deepEqual(content.data.split('\n'), ['src/alpha.ts:2:needle here', 'src/nested/beta.tsx:1:const beta = "Needle"'])
  })
  it('Grep 显式搜索二进制文件时保留搜索引擎的诊断', async () => {
    const { ctx, root } = await fixture()
    await writeFile(join(root, 'bin.dat'), 'some needle\0data\r\n')
    const result = await grepTool.execute({ path: 'bin.dat', pattern: 'needle' }, ctx).catch(error => {
      assert.ok(error instanceof ToolResultError)
      return { data: error.message, isError: true }
    })
    assert.equal(result.isError, true)
    assert.match(result.data, /bin\.dat.*(binary file matches|二进制文件)/i)
  })

  it('ListDir 保留单层目录过滤，并区分空目录和非空目录的页尾', async () => {
    const { ctx, root } = await fixture()
    for (const name of ['empty', '.cache', 'build', 'dist']) await mkdir(join(root, name))
    assert.equal((await listDirTool.execute({ path: '.' }, ctx)).data, 'empty/\nsrc/')
    assert.equal((await listDirTool.execute({ path: 'empty' }, ctx)).data, '（空目录）')
    assert.equal((await listDirTool.execute({ path: 'src', offset: 2 }, ctx)).data, '（已到目录末尾，共 2 项）')
    await mkdir(join(root, 'empty/dist'))
    assert.equal((await listDirTool.execute({ path: 'empty' }, ctx)).data, '（仅含默认省略的目录：dist/）')
    await writeFile(join(root, 'empty/build'), '')
    await symlink(join(root, 'src'), join(root, 'empty/node_modules'), 'junction')
    assert.equal((await listDirTool.execute({ path: 'empty' }, ctx)).data, 'build')
    await assert.rejects(listDirTool.execute({ path: 'empty/build' }, ctx), /ReadFile/)
    await assert.rejects(listDirTool.execute({ path: 'missing' }, ctx), { message: '目录不存在' })
  })

  it('ListDir 超过字节预算时按实际显示条数续读，文件名完整无遗漏', async () => {
    const { ctx, root } = await fixture()
    await mkdir(join(root, 'long'))
    const names = Array.from({ length: 140 }, (_, n) => String(n).padStart(3, '0') + '测'.repeat(80))
    for (const name of names) await writeFile(join(root, 'long', name), '')
    const first = await listDirTool.execute({ path: 'long' }, ctx)
    assert.ok(Buffer.byteLength(first.data) <= 32 * 1024)
    const shown = first.data.split('\n')
    const next = shown.pop()?.match(/offset=(\d+)/)
    assert.ok(next && Number(next[1]) === shown.length && shown.length > 0)
    const rest = await listDirTool.execute({ path: 'long', offset: shown.length }, ctx)
    assert.deepEqual([...shown, ...rest.data.split('\n')], names)
    assert.match((await listDirTool.execute({ path: 'long', limit: 2 }, ctx)).data, /offset=2 /)
  })
})
