export const CAPTURE_SCREENSHOT_TOOL_NAME = 'CaptureScreenshot'

export function captureScreenshotPrompt(supportsOriginalDetail: boolean): string {
  return [
    '明确需要查看单个应用时，优先用 target=window 直接查看。用 window_title 指定完整窗口标题，未找到或重名时从候选中选择 window_id。无需前置、改层级或手动恢复窗口。Windows 截完还原原有显示状态。应用未打开时可提供 application_path。',
    '仅查看桌面整体时用 target=screen。display_id 默认主屏，region 为左上原点的 0～1000 标准化裁剪区域。只提供所选 target 的字段。',
    supportsOriginalDetail
      ? 'detail=high 适合常规检查；只有小字或像素级验收才使用 detail=original。'
      : '当前模型只开放 detail=high。',
  ].join('\n')
}
