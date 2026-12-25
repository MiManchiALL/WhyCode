export const CAPTURE_SCREENSHOT_TOOL_NAME = 'CaptureScreenshot'

export function captureScreenshotPrompt(supportsOriginalDetail: boolean): string {
  return [
    '明确需要查看单个应用时，优先用 target=window 直接查看。用 window_title 指定窗口，未精确匹配或重名时从候选中选择 window_id。无需前置或改变窗口层级。Windows 在权限允许时临时恢复最小化或隐藏的窗口，截完还原原有显示状态。若系统拒绝，请用户手动显示该窗口后再试。应用未打开时可提供 application_path。',
    '仅查看桌面时用 target=screen。窗口截图失败时不要改截桌面。display_id 默认主屏，region 为左上原点的 0～1000 标准化裁剪区域。只提供所选 target 的字段。',
    supportsOriginalDetail
      ? 'detail=high 适合常规检查；只有小字或像素级验收才使用 detail=original。'
      : '当前模型只开放 detail=high。',
  ].join('\n')
}
