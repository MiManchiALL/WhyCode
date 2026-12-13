import { GLOBSTAR, Minimatch } from 'minimatch'
import { z } from 'zod'

export const SEARCH_EXCLUDED_DIRS: readonly string[] = ['.git', 'node_modules']

export const gitignoreSchema = z.boolean().optional().describe(
  '是否遵循忽略规则，默认 true。设为 false 可搜索被 .gitignore、.ignore、.rgignore 或 Git 排除规则忽略的文件。'
  + `两种设置在递归遍历时都会跳过遇到的 ${SEARCH_EXCLUDED_DIRS.join(' 和 ')} 目录。`,
)

export function fileGlob(pattern: string): Minimatch {
  const path = pattern.replaceAll('\\', '/')
  return new Minimatch(path.replace(/^(?:\.\/|\/)/, ''), {
    platform: 'linux', dot: true, matchBase: !path.includes('/'), noext: true, nonegate: true, nocomment: true,
    braceExpandMax: 1_000,
  })
}

/** 文件名模式可匹配任意层级。路径模式按所有展开分支中最深的一支遍历。 */
export function fileGlobDepth(matcher?: Minimatch): number {
  if (!matcher || matcher.options.matchBase || !matcher.set.length) return Infinity
  let depth = 0
  for (const parts of matcher.set) {
    if (parts.includes(GLOBSTAR)) return Infinity
    depth = Math.max(depth, parts.length)
  }
  return depth
}
