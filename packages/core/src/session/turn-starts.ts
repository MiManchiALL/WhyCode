import type { ModelMessage } from 'ai'
import type { TurnStart } from './types.ts'

/** 换根时只比较一次共同前缀。回滚、编辑和协商撤回都不能把旧起点套在改写后的正文上。 */
export function turnStartsWithin(
  starts: ReadonlyMap<string, TurnStart>,
  current: readonly ModelMessage[],
  next: readonly ModelMessage[],
  allowed?: ReadonlySet<string>,
): TurnStart[] {
  const candidates = [...starts.values()].filter(start =>
    start.messageCount < next.length && (!allowed || allowed.has(start.turnId)))
  const limit = candidates.reduce((max, start) => Math.max(max, start.messageCount), 0)
  const shared = commonMessageCount(current, next, limit)
  return shared === limit ? candidates : candidates.filter(start => start.messageCount <= shared)
}

export function commonMessageCount(left: readonly ModelMessage[], right: readonly ModelMessage[], limit: number): number {
  for (let index = 0; index < limit; index++) {
    const message = left[index]
    const other = right[index]
    if (message !== other && JSON.stringify(message) !== JSON.stringify(other)) return index
  }
  return limit
}
