import { win32 } from 'node:path'
import type { ScreenshotCaptureRequest } from '@whycode/core'

const windowOrder = { 前台: 0, 已显示: 1, 最小化: 2, 隐藏: 3 }
const unrelated = 2

export interface ScreenshotSourceLike {
  id: string
  name: string
  display_id: string
  executable?: string
  state?: keyof typeof windowOrder
  dimensions?: string
}

export function selectDisplaySource<T extends ScreenshotSourceLike>(
  sources: readonly T[],
  displayId: string,
): T {
  const selected = sources.find((source) => source.display_id === displayId)
    ?? (sources.length === 1 ? sources[0] : undefined)
  if (selected) return selected
  throw new Error(`系统返回的屏幕源中没有显示器 ${displayId}`)
}

export function selectWindowSource<T extends ScreenshotSourceLike>(
  sources: readonly T[],
  windowTitle: string | undefined,
  windowId?: string,
): T {
  const selected = findWindowSource(sources, windowTitle, windowId)
  if (selected) return selected
  const available = describeWindowSources(sources, { query: windowTitle })
  throw new Error(`找不到窗口「${windowTitle}」的精确匹配${available ? `，请用 window_id 选择：\n${available}` : ''}`)
}

export function findWindowSource<T extends ScreenshotSourceLike>(
  sources: readonly T[],
  windowTitle: string | undefined,
  windowId?: string,
): T | undefined {
  if (windowId) {
    const selected = sources.find(source => source.id === windowId)
    if (!selected) throw new Error('所选 window_id 已失效或不属于指定应用；请按 window_title 重新获取候选窗口')
    return selected
  }
  const wanted = windowTitle?.trim().toLocaleLowerCase()
  if (!wanted) throw new Error('窗口标题不能为空')
  const exact = sources.filter((source) => source.name.toLocaleLowerCase() === wanted)
  if (exact.length === 1) return exact[0]!
  if (exact.length > 1) {
    throw new Error(`窗口标题不唯一，请用 window_id 选择：\n${describeWindowSources(exact)}`)
  }
  return undefined
}

export function describeWindowSources(
  sources: readonly ScreenshotSourceLike[],
  { query, pathConflict = false }: { query?: string; pathConflict?: boolean } = {},
): string {
  const wanted = query?.trim().toLocaleLowerCase()
  const ranked = sources.map(source => {
    const file = win32.basename(source.executable ?? '')
    const app = file.replace(/\.exe$/i, '')
    const key = app.toLocaleLowerCase()
    const exactApp = wanted === key || wanted === file.toLocaleLowerCase()
    const related = !wanted || key.includes(wanted) || source.name.toLocaleLowerCase().includes(wanted)
    const match = exactApp ? 0 : related ? 1 : unrelated
    return { source, app, key, match, state: windowOrder[source.state ?? '已显示'] }
  })
  ranked.sort((a, b) => a.match - b.match || a.state - b.state)

  // 先按相关性分配名额，再按应用展示，避免同一应用的后台窗口挤掉其他应用。
  const groups = new Map<string, { app: string; windows: ScreenshotSourceLike[] }>()
  const selected: ScreenshotSourceLike[] = []
  for (const { source, app, key, match } of ranked) {
    const groupKey = key || source.id
    let group = groups.get(groupKey)
    if (!group) {
      group = { app, windows: [] }
      groups.set(groupKey, group)
    }
    if (match === unrelated && group.windows.length >= 3) continue
    group.windows.push(source)
    selected.push(source)
    if (selected.length === 24) break
  }

  const lines: string[] = []
  for (const { app, windows } of groups.values()) {
    if (app) lines.push(app)
    for (const { name, id, executable, state, dimensions } of windows) {
      const showPath = pathConflict || selected.some(other =>
        other.name.toLocaleLowerCase() === name.toLocaleLowerCase()
        && other.executable?.toLowerCase() !== executable?.toLowerCase())
      const details = [`window_id=${JSON.stringify(id)}`, showPath && executable, state, dimensions].filter(Boolean)
      const title = Array.from(name.trim().replace(/\s+/gu, ' '))
      const label = title.length > 80 ? title.slice(0, 47).join('') + '…' + title.slice(-32).join('') : title.join('')
      lines.push(`  ${label} [${details.join('；')}]`)
    }
  }
  if (sources.length > selected.length) lines.push(`另有 ${sources.length - selected.length} 个窗口未列出`)
  return lines.join('\n')
}

export function regionCrop(
  region: { x: number; y: number; width: number; height: number },
  imageSize: { width: number; height: number },
  coordinateScale: number,
): { x: number; y: number; width: number; height: number } {
  if (
    !Number.isFinite(region.x)
    || !Number.isFinite(region.y)
    || !Number.isFinite(region.width)
    || !Number.isFinite(region.height)
    || region.x < 0
    || region.y < 0
    || region.width <= 0
    || region.height <= 0
    || !Number.isFinite(coordinateScale)
    || coordinateScale <= 0
  ) {
    throw new Error('截图区域必须使用有效的非负标准化坐标和正尺寸')
  }
  if (
    !Number.isFinite(imageSize.width)
    || !Number.isFinite(imageSize.height)
    || imageSize.width <= 0
    || imageSize.height <= 0
  ) {
    throw new Error('截图尺寸无效')
  }
  if (
    region.x + region.width > coordinateScale
    || region.y + region.height > coordinateScale
  ) {
    throw new Error(`截图区域超出 0～${coordinateScale} 标准化边界`)
  }
  const left = Math.floor(region.x / coordinateScale * imageSize.width)
  const top = Math.floor(region.y / coordinateScale * imageSize.height)
  const right = Math.ceil(
    (region.x + region.width) / coordinateScale * imageSize.width,
  )
  const bottom = Math.ceil(
    (region.y + region.height) / coordinateScale * imageSize.height,
  )
  const crop = {
    x: left,
    y: top,
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  }
  crop.width = Math.min(crop.width, imageSize.width - crop.x)
  crop.height = Math.min(crop.height, imageSize.height - crop.y)
  if (crop.width <= 0 || crop.height <= 0) throw new Error('截图区域为空')
  return crop
}

/** 截图在进入 Core 解码器前先满足统一的尺寸/像素边界，保持宽高比。 */
export function fitImageSize(
  size: { width: number; height: number },
  maxDimension: number,
  maxPixels: number,
): { width: number; height: number } {
  if (
    !Number.isFinite(size.width)
    || !Number.isFinite(size.height)
    || size.width <= 0
    || size.height <= 0
    || !Number.isFinite(maxDimension)
    || !Number.isFinite(maxPixels)
    || maxDimension <= 0
    || maxPixels <= 0
  ) throw new Error('截图尺寸边界无效')
  const ratio = Math.min(
    1,
    maxDimension / Math.max(size.width, size.height),
    Math.sqrt(maxPixels / (size.width * size.height)),
  )
  return {
    width: Math.max(1, Math.floor(size.width * ratio)),
    height: Math.max(1, Math.floor(size.height * ratio)),
  }
}

export function screenshotResult(
  request: Pick<ScreenshotCaptureRequest, 'target' | 'region'>,
  label: string,
  image: { bytes: Buffer; extension: 'png' | 'webp'; resized?: boolean },
) {
  const { target, region } = request
  const scope = region ? 'screen-region' : target
  let description = target === 'window' ? `已截取窗口「${label}」` : `已截取显示器 ${label}`
  if (region) description += ` 的标准化区域(${region.x},${region.y},${region.width},${region.height})`
  if (image.resized) description += '；为满足 20 MB 附件上限已等比缩小'
  return {
    name: `screenshot-${scope}-${new Date().toISOString().replaceAll(/[:.]/g, '-')}.${image.extension}`,
    bytes: image.bytes,
    description,
  }
}
