# WhyCode 文档地图

WhyCode 是 Windows 优先的桌面 Agent。第一次运行先看[本地运行](../README.md#本地运行)，了解各进程如何分工看[系统架构](architecture.md)。接手已有工作先核对 Git 状态和[交接便签](handoff.md)。

按要解决的问题选一页。技术主题把实现机制和对应的模型、事件、存储或 IPC 契约放在一起。跨模块改动沿页内链接检查相邻调用方。精确类型、schema 和常量在源码中维护。

## 开发与维护

| 任务 | 入口 |
|---|---|
| 开发约定、分支与本地验证 | [项目约定](../AGENTS.md) · [贡献指南](../CONTRIBUTING.md) |
| 确认当前事实、安排开发与交接 | [开发流程与检查清单](development.md) · [未竟事项](handoff.md) |
| 变更模型、工具、事件、存储或 IPC | [修改契约的检查清单](development.md#修改契约的检查清单) |
| 修改异步任务、取消、进程或清理 | [异步、错误与资源](development.md#异步错误与资源) |
| 定位模块、准备依赖与构建资源 | [架构与源码目录](architecture.md) · [开发依赖与缓存](architecture.md#开发依赖与缓存) · [依赖安全例外](dependency-security.md) |
| 新增、替换、退役或审核型号与 CLIProxyAPI 路由 | [模型目录 Skill](../.agents/skills/whycode-model-catalog/SKILL.md) |
| 按需查找或实施代码简化 | [只读审计](../.agents/skills/whycode-find-simplifications/SKILL.md) · [简化已选范围](../.agents/skills/whycode-simplify/SKILL.md) |
| 编写、审查或重组项目文档 | [文档治理 Skill](../.agents/skills/whycode-doc-standards/SKILL.md) · [文字规范 Skill](../.agents/skills/whycode-prose-standard/SKILL.md) |

## 产品与验收

| 任务 | 入口 |
|---|---|
| 确认已支持的能力、明确排除项与未来触发条件 | [产品定位与能力范围](product/scope.md) |
| 验收任务执行、排队与停止、Fork、BTW、SSH 和 MCP | [任务流程与验收](product/workflows.md) |
| 验收会话切换、消息、附件、工具卡片和设置 | [桌面交互验收](product/desktop.md) |

## Agent 与模型

| 任务 | 入口 |
|---|---|
| 理解请求循环、结构化输出、重试、工具并发与取消 | [Agent 回合与步骤提交](agent/execution.md) |
| 修改系统提示、AGENTS.md 发现、消息顺序或日期提醒 | [System 与模型请求](agent/requests.md) |
| 查能力画像、CLIProxyAPI、推理强度、快速模式、凭据与网络 | [模型目录与连接](agent/providers.md) |
| 计算 token 用量、选择摘要范围或处理超限 | [上下文计量与压缩](agent/context.md) · [设计取舍](decisions/context-compaction.md) |
| 修改 TaskPlan、AskUserQuestion 或未答题恢复 | [任务计划与用户提问](agent/plans.md) |
| 调整子代理提示词、角色工具、委派和结果交付 | [子代理](agent/subagents.md) |
| 修改 Main、B、C 的候选评审、投票与讨论权限 | [多 Agent 协商](agent/consensus.md) |
| 修改运行时 Skill 目录、激活、SSH 索引或远端同步 | [Skill 发现与激活](agent/skills.md) |

## 工具与外部能力

| 任务 | 入口 |
|---|---|
| 定义工具、查参数和审批范围 | [工具注册与权限](tools/overview.md) |
| 修改 ReadFile、ListDir、Glob、Grep、WriteFile 或 EditFile | [文件读写与搜索](tools/files.md) |
| 修改 RunCommand、ManageCommand、输出日志或后台唤醒 | [命令与后台任务](tools/commands.md) |
| 处理视觉输入、辅助识图、桌面或窗口截图 | [图片输入与截图](tools/images.md) |
| 上传文件或文件夹、读取 PDF 与页图 | [文件、文件夹与 PDF 附件](tools/attachments.md) |
| 准备 Office 依赖、生成、检查、渲染与重算 | [Office 环境与命令](tools/office.md) |
| 修改 WebSearch、WebFetch、抓取和筛选策略 | [网页搜索与抓取](tools/web.md) |
| 调整 Browser 的接管、点击、观察、截图与失败结果 | [Browser 网页自动化](tools/browser.md) |
| 配置 MCP、ToolSearch、OAuth 或远端项目服务 | [MCP 配置与工具发现](tools/mcp.md) |
| 修改 Present、回答格式、文件链接或来源胶囊 | [成品与来源引用](tools/delivery.md) |

## 会话与工作区

| 任务 | 入口 |
|---|---|
| 检查 transcript、JSONL 编码、快照、中断恢复或 Fork | [会话存储、恢复与 Fork](sessions/storage.md) |
| 跟踪首次发送、草稿登记、消息排队与插话 | [会话登记与输入交付](sessions/input.md) |
| 修改 BTW、BBTW 的续接、工具与上下文隔离 | [BTW 临时侧对话](sessions/btw.md) |
| 追踪文件版本、净改动、撤销与用户消息编辑 | [检查点、回滚与编辑重发](sessions/checkpoints.md) |
| 删除会话，核对本地、受管工作区、Worktree 与共享目录的保留范围 | [工作区与会话清理](workspace/lifecycle.md) |
| 管理 Linux 连接、组件、SFTP、临时文件或进程通道 | [SSH 连接与工作区](workspace/ssh.md) |
| 处理配对、组网、默认项目、主机命令与截图 | [Windows 远端主机](workspace/windows-host.md) |
| 修改 Git 环境卡片、比较、提交与推送 | [Git 仓库与变更](workspace/git.md) |
| 调整用户终端、PTY、输入与资源释放 | [交互终端](workspace/terminal.md) |

## 桌面界面

| 任务 | 入口 |
|---|---|
| 开发 Renderer，复用控件、动效、滚动条或图片预览 | [Renderer 开发约束与视觉基线](desktop/ui.md) |
| 调整项目分组、会话名、侧栏宽度、右侧标签与后台菜单 | [项目侧栏与面板布局](desktop/navigation.md) |
| 修改设置加载、完成提示音、诊断日志与导出 | [设置与本地诊断](desktop/settings.md) |
| 调整编辑、附件、斜杠菜单、草稿恢复与提交反馈 | [输入框与草稿](desktop/composer.md) |
| 修改事件投影、切换、分页、定位、工具卡片与本轮改动 | [会话历史与时间线](desktop/history.md) |
| 调整字号、公式、表格、代码、Mermaid 与链接 | [排版与 Markdown](desktop/markdown.md) |
| 修改目录树、文件引用、预览隔离、高亮与保存 | [文件树与文档预览](desktop/preview.md) |
| 修改网页标签、导航、证书、网页引用与数据清理 | [内置浏览器](desktop/browser.md) |
