# 图片输入与截图

[文档地图](../README.md#工具与外部能力) · [图片附件](../../packages/core/src/attachments/) · [截图工具](../../packages/core/src/tools/capture-screenshot/) · [Windows 截图](../../apps/desktop/src/main/windows-screenshot.ts)

区分用户图片、工具返回的图像和应用窗口截图。[Windows 远端主机](../workspace/windows-host.md#主机截图)与[网页截图](browser.md)分别在各自的环境捕获。

## 附件事务与模型能力

附件采用 staging → 校验/哈希 → commit/rollback 事务。JSONL 保存稳定引用，不保存 Base64；请求边界才读取和编码真实字节。当前用户输入支持 PNG/JPEG/WebP；用户消息与工具步骤的数量边界见[图片消息与数量限制](#图片消息与数量限制)。

视觉 Main 原生接收像素。非视觉 Main 需经 `AnalyzeImage` 调用辅助模型。B/C 与协议回合物理移除视觉输入。

`ReadFile` 通过工作区 IO 限量读取图片，再进入本机会话的附件事务；本地与 SSH 使用相同模型能力判定。`workspace/read.ts` 以已打开句柄的元数据检查普通文件和大小，最多并发八个 64 KiB 位置读取，循环处理短读并检测读取期间的尺寸变化；失败、取消或结束均等待在途读取收尾后关闭句柄。

图片处理的取消由 `runSharpOperation` 拒绝调用方 Promise，并无错误地销毁流；Sharp Promise API 不承担流 `error` 事件的订阅。已经进入原生层的处理仍受既有超时限制，迟到的成功或失败由同一 Promise 链接收，不提交取消后的附件。

## 图片消息与数量限制

- 单条用户消息最多 10 张 PNG/JPEG/WebP，与正文共享不可拆分 delivery ID。长期消息保存附件 ID/显示名/路由，不保存绝对路径或 Base64。
- 普通上传图片的原生视觉消息只包含用户正文和按顺序排列的图片块，不附加文件名、附件 ID 或识图提醒；纯图片输入只包含图片块。网页引用保留批注、来源与定位上下文；非视觉 Main 的辅助识图请求提供可调用的附件 ID，包括从原生视觉历史切换模型后的请求。
- `ReadFile` 可读取工作区及授权目录内的 PNG、JPEG、WebP，SSH 路径指向服务器。图片使用固定的 high 视觉输入，附带像素尺寸。经 EXIF 转正时注明方向已校正，缩放时给出显示尺寸、源图尺寸及坐标换算比例，源图坐标以转正后的图像为准。工具不提供 detail 或 region 参数。非视觉模型、讨论和协议回合不开放此读取能力。
- 工具图片随所属调用按顺序返回。会话保存附件引用，视觉回执不逐图列出附件 ID。通用图片投影省略文件名，[Browser 截图](browser.md#快照与坐标)按文件名标明坐标换算关系。OpenAI Chat 单独发送图片，每组标注一次 `tool_call_id`。
- `AnalyzeImage {attachmentIds,question}` 只给非视觉 Main 且必须有有效辅助视觉连接。`attachmentIds` 按查看顺序填写当前对话提供的 `I1`、`I2` 等图片编号，每次 1～10 张。只有活动上下文中的附件可用，正文提到编号不会恢复已失效的引用。辅助请求只接收独立视觉问题和选定图片，不接收主会话历史、项目、文件名、工具或密钥。
- 普通视觉工具和 MCP 在同一模型步骤合计最多 10 张，超限结果返回模型可见错误，后续步骤重新计数。单图尺寸与字节边界不随数量增加而放宽。PDF 页面图单独计数，见[PDF 读取与页图](attachments.md#pdf-读取与页图)。
- Base64 只存在于无路径剪贴板发送前和当前 Provider 内存请求；JSONL、CoreEvent、ViewEvent 与摘要只保存稳定引用。

## 截图参数与权限

- `CaptureScreenshot {target,display_id?,window_title?,window_id?,application_path?,region?,detail}`：target 为 screen/window，region 是 screen 的可选裁剪区域。window 优先按 `window_id` 截图，ID 失效时直接报错。仅提供 `window_title` 时，完整标题唯一匹配才直接截图。重名时列出同名窗口。未精确匹配时，可用部分标题或 Windows 程序名查找候选，再按 ID 截图。
- 候选按应用分组，最多列出 24 个窗口并注明省略数量。程序名完整匹配优先，其次是程序名或标题部分匹配，其他应用各列至多 3 个窗口。同等相关性下依次优先展示前台、已显示、最小化和隐藏窗口。每项保留 `window_id`，超过 80 个字符的标题仅在展示时省略中间部分，保留首尾。Windows 还列出窗口状态和尺寸。仅当程序路径有助于区分同名窗口，或启动时发现同名程序的路径与 `application_path` 不符，才列出可获取的程序路径。
- Windows 自动管理最小化和隐藏状态。提供 `application_path` 时该次调用只后台启动，不截图，不生成图片附件，无需提供标题或 ID。路径须为不含参数的 `.exe` 绝对路径。结果文字包含窗口候选，下一次调用须去掉 `application_path` 再选择已有窗口截图。进程归属、状态恢复、平台和静默边界见[窗口选择与状态恢复](#窗口选择与状态恢复)。
- 截图可启动应用或临时改变窗口状态，按 execute 能力授权；只读档不可调用，全自动档直接执行，其余沿用首次截图隐私审批与应用路径权限检查。screen 仅用于检查桌面整体，默认主显示器；规范化时移除与所选 target 无关的字段，不将窗口捕获失败扩展成桌面截图。
- 截图可与编辑、命令等工具出现在同一步，沿用[工具结果与多协议配对](../agent/execution.md#工具结果与多协议配对)的非只读执行屏障，按模型原调用顺序依次执行，不自动重排。需要验证操作结果时先操作、再截图；后台任务须先等待完成。截图回执保留目标说明，尺寸和坐标换算与 `ReadFile` 一致。

## 窗口选择与状态恢复

本机 Windows 指定应用截图由 `windows-screenshot` 辅助进程管理窗口状态，Electron `desktopCapturer` 按 DWM 返回的实际窗口尺寸获取画面。已显示的后台窗口原位捕获，不改变焦点、样式或层级。最小化或隐藏的窗口先保存状态，再以零透明度、鼠标穿透和不激活的显示命令临时恢复到底层。截图结束、失败或取消时，先归还显示状态与层级，再撤销临时样式。

本机和 [Windows 远端主机](../workspace/windows-host.md#主机截图)都需要权限才能临时修改窗口样式。目标应用的完整性级别高于截图进程时，Windows 会拒绝 [SetWindowLongPtrW](https://learn.microsoft.com/windows/win32/api/winuser/nf-winuser-setwindowlongptrw)。若第一步就被拒绝（Windows 5），工具保留原窗口状态，提示用户手动还原或显示窗口后重试。若样式已写入但设置透明度失败，只撤销样式，不改动窗口位置或显示状态。

临时状态不加入 `WS_EX_NOACTIVATE`，避免普通窗口脱离任务栏管理后以桌面最小化图标显示；窗口成为前台也不视为用户授权放弃恢复。Koffi 原生调用只在有界辅助进程内执行。窗口样式与鼠标命中规则见[Extended Window Styles](https://learn.microsoft.com/en-us/windows/win32/winmsg/extended-window-styles)和[Window Features](https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features)。

已有窗口按完整标题或工具返回的 `window_id` 选择，不把聊天标题中的应用名称子串当成目标应用。Windows ID 包含 HWND 与 PID，失效时明确失败，不回退猜选。进程信息只在单次枚举内复用。候选窗口的返回规则见[截图参数与权限](#截图参数与权限)。

## 应用启动与交付

应用启动与像素捕获是两个独立操作，共用全局串行队列和辅助进程的取消、期限与退出管理。传入 `application_path` 时只执行启动，模型收到文字及窗口候选后再次选择已有窗口截图；该操作不导入图片附件。启动前按程序映像路径检查已有窗口，匹配时返回已有身份且不重启；启动器与运行中同名主程序路径不同时，返回候选让模型确认，不按文件名猜归属。

启动仅接受明确的 `.exe` 路径，不解析 shell 命令。`CreateProcessW` 通过 `PROC_THREAD_ATTRIBUTE_JOB_LIST` 原子关联本次进程树，并指定 `SW_SHOWMINNOACTIVE`。启动前安装 WinEvent 与消息泵，结合窗口快照处理自有窗口的创建、显示、销毁、最小化与还原；渲染子窗口的事件归到所属顶层窗口。

启动中的可见窗口复用截图的临时零透明度与鼠标穿透样式，避免截走用户对其它应用的点击。已占据前台的窗口使用 `SW_MINIMIZE` 交还前台，其余使用 `SW_SHOWMINNOACTIVE`；最近的外部前台窗口随用户切换更新，不把外部输入当作接管。

交付需要至少一个有标题的可见窗口、所有候选均已最小化、前台不属于本次应用，且自有窗口事件已安静 1.5 秒；新事件或状态调整会重新计时。交付前撤销临时样式，保留最小化状态。失败、取消或宿主断开会结束尚未交付的自有进程树，既有应用不在终止范围内。窗口建立及稳定等待上限为 15 秒，辅助进程总期限为 20 秒。启动与截图共用 `windows-screenshot-win32` 中的临时样式保存、穿透与还原逻辑。

截图宿主等待窗口恢复与辅助进程退出后才完成事务，到期或取消后的迟到画面作废。WinEvent 通知为异步，任意外部应用仍可能在通知送达前短暂显示，或在交付后发起新的显示请求。事件安静期只判断窗口状态稳定，不代表应用业务初始化全部完成，也不对任意应用承诺零闪烁；长期执行环境与就绪管理方向见[未来方向](../product/scope.md#未来方向)。

受保护画面和无响应窗口可能无法截取，不以全屏截图替代失败；macOS/Linux 保留已打开、未最小化窗口的原有捕获方式。API 边界见[SetWinEventHook](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setwineventhook)、[ShowWindow](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-showwindow)和[启动属性](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)。

## 交互桌面验证

窗口生命周期回归使用独立 Electron 进程和 .NET Framework 启动器/子程序夹具，覆盖任务栏窗口最小化坐标、鼠标穿透、重名身份、启动与截图分离、启动中的延迟还原、失败、取消和 IPC 断开的清理。

它检查真实系统焦点和层级，需在 Windows 交互桌面单独运行：设置 `WHYCODE_TEST_DESKTOP_CAPTURE=1` 后执行 `pnpm --filter @whycode/desktop exec node --test src/main/windows-screenshot.test.ts`，避免与其它 GUI 用例争用桌面。瞬时启动激活与最终状态分别检查，不能互相替代。
