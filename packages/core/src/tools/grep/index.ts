import { z } from 'zod'
import { localWorkspaceIO } from '../../workspace/io.ts'
import { buildTool, ToolResultError } from '../tool.ts'
import { unicodeSafePrefix } from '../../text.ts'
import { displayToolPath, resolveAllowed, rethrowTargetError } from '../fs-utils.ts'
import { optionalOffset } from '../offset.ts'
import { fallbackGrep } from '../search/fallback-grep.ts'
import { fileGlob, gitignoreSchema } from '../search/file-filters.ts'
import { ripgrepFileArgs, runRipgrepLines } from '../search/ripgrep.ts'
import { withSearchDeadline } from '../search/deadline.ts'
import { SearchPage, searchPagePrompt } from '../search/page.ts'

export const GREP_TOOL_NAME = 'Grep'
const GREP_PAGE_SIZE = 250

export const grepTool = buildTool({
  name: GREP_TOOL_NAME,
  description: '按正则表达式搜索文件内容',
  prompt:
    '用 ripgrep 默认正则语法（Rust regex）逐行搜索文件或目录，默认按文件列出行号和匹配行。'
    + searchPagePrompt(GREP_PAGE_SIZE),
  inputSchema: z.strictObject({
    pattern: z.string().min(1).describe('匹配文件内容的正则表达式'),
    path: z.string().optional().describe('搜索文件或目录，默认项目根目录'),
    include: z.string().optional().describe(
      '使用与 Glob.pattern 相同的 glob 规则筛选文件，例如 src/**/*.{ts,tsx}。目录搜索以 path（默认项目根目录）为基准，只筛选 gitignore 设置允许搜索的文件。显式指定单个文件时，按文件名匹配。',
    ),
    outputMode: z
      .enum(['content', 'files_with_matches', 'count'])
      .optional()
      .describe('content 返回匹配行（默认），files_with_matches 返回文件路径，count 返回每个文件的匹配行数'),
    caseSensitive: z.boolean().optional().describe('是否区分大小写，默认 true'),
    gitignore: gitignoreSchema,
    offset: optionalOffset(0).describe('跳过的结果数，默认 0。content 按匹配行计，files_with_matches 和 count 按文件计。'),
  }),
  isReadOnly: true,
  kind: 'read',
  extractPaths: (input) => (input.path ? [input.path] : []),
  async execute(input, ctx) {
    return withSearchDeadline(ctx, async ctx => {
      const io = ctx.workspaceIO ?? localWorkspaceIO
      const path = await resolveAllowed(ctx, input.path ?? '.')
      ctx.abortSignal.throwIfAborted()
      const stats = await io.fs.stat(path).catch(error => rethrowTargetError(error, '搜索路径'))
      ctx.abortSignal.throwIfAborted()
      if (!stats.isDirectory() && !stats.isFile()) {
        return { data: `搜索失败：${input.path ?? '.'} 不是普通文件或目录`, isError: true }
      }
      const root = stats.isDirectory() ? path : io.path.dirname(path)
      const target = stats.isDirectory() ? '.' : io.path.basename(path)
      const mode = input.outputMode ?? 'content'
      const page = new SearchPage(input.offset ?? 0, GREP_PAGE_SIZE)
      const gitignore = input.gitignore ?? true
      const include = input.include ? fileGlob(input.include) : undefined
      const inScope = (path: string) => !include || include.match(path.replaceAll('\\', '/').replace(/^\.\//, ''))
      const args = ['--sort', 'path', ...ripgrepFileArgs(gitignore, include), '--color', 'never', '--with-filename']
      if (mode === 'content') {
        args.push('--null', '--line-number', '--no-heading', '--max-columns', '500', '--max-columns-preview')
      } else if (mode === 'count') args.push('--null', '--count')
      else args.push('--files-with-matches')
      if (input.caseSensitive === false) args.push('--ignore-case')
      args.push('--regexp', input.pattern, '--', target)

      let lastPath: string | undefined
      let displayPath = ''
      const native = await runRipgrepLines(args, root, ctx.abortSignal, line => {
        const end = mode === 'files_with_matches' ? line.length : line.indexOf('\0')
        if (end < 0) {
          // rg 的二进制诊断没有 NUL 分隔符。目录搜索中它紧跟该文件的匹配行，
          // 显式搜索单文件时可能只有诊断。仅忽略能归属到已排除文件的诊断。
          const source = stats.isFile() ? target : lastPath
          if (source && line.startsWith(source + ': ') && !inScope(source)) return true
          throw new ToolResultError(`ripgrep：${unicodeSafePrefix(line, 512)}`)
        }
        const rawPath = line.slice(0, end)
        if (lastPath !== rawPath) {
          lastPath = rawPath
          displayPath = inScope(rawPath) ? displayToolPath(ctx.projectDir, root, rawPath, io) : ''
        }
        if (!displayPath) return true
        return page.add(displayPath, mode === 'files_with_matches' ? undefined : line.slice(end + 1))
      }, io)
      if (native) return page.result('（无匹配）')
      return fallbackGrep({ root, onlyFile: stats.isFile() ? path : undefined, include, gitignore }, {
        pattern: input.pattern, mode, caseSensitive: input.caseSensitive ?? true,
      }, page, ctx)
    })
  },
})
