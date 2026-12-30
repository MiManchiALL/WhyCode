# 工具注册与权限

[文档地图](../README.md#工具与外部能力) · [工具注册](../../packages/core/src/tools/registry.ts) · [权限引擎](../../packages/core/src/permissions/engine.ts)

新增或调整工具时先检查注册、授权和执行顺序。具体工具的参数、结果与错误归各自主题，[步骤提交](../agent/execution.md#工具结果与多协议配对)规定跨工具的执行顺序。

## 工具注册

普通 Main 获得稳定完整的基础工具目录；工具不会按自然语言类别或 TaskPlanState 动态增删。角色、Provider 能力和宿主能力可以物理移除不适用工具：B/C、协议回合、子代理和非视觉模型各自使用明确白名单。

每个工具由以下部分组成：

- 稳定名称与 Zod 输入 schema；
- 与实现同目录的精简说明；
- 权限与副作用分类；多操作工具在参数校验后确定本次调用的分类与并发行为；
- Core handler 和可选 Desktop host adapter；
- 结构化成功/错误结果；
- 与模型无关的测试。

## 通用规则

- 输入先经过 Zod/AJV 校验，再进入权限判定，最后执行。Main 和 BTW 的参数错误按调用 ID 回传，只列出需要修正的字段和原因。
- 内置工具向模型声明分页和日志偏移量的下限，省略 JavaScript 的最大安全整数。[`ReadFile`](files.md#读取与续读) 的 `offset`、`limit` 和 `column` 只在参数描述中说明下限，整数类型不带 `minimum` 或 `maximum`。执行前仍校验安全整数。工具明确规定的页长和等待时间上限仍向模型声明。
- 普通 Main 使用稳定工具名称；Provider 序列化差异由适配层处理。
- 项目资源通过所属会话的 `WorkspaceIO` 访问；SSH 和 Windows 远端主机复用既有工具名和参数，主机身份不由模型传入。路径、大小写、符号链接及权限边界按目标平台判断，远端路径不落到本机执行；异步路径检查仍按同一步骤合并审批。
- 字符串、集合、递归结构、输出正文、附件和落盘结果都有集中硬上限。[前台完整命令日志](commands.md#前台输出与日志)例外，以流式背压控制内存，不按预览预算丢弃文件内容，写盘错误必须报告。
- 外部网页、MCP 说明、文件和 Office 文档内容都是不可信资料，不能覆盖 System、项目规则或用户要求。
- 错误作为普通工具结果回流模型，除非该工具语义明确等待用户或结束当前 run；不为某个 Provider 建立工具错误特判。

## 权限与审批

权限引擎同时检查模式、工具副作用、目标路径、当前工作区、会话 scratch 和阶段角色。命令审批卡逐条显示命令原文和执行所用的 Shell，包括省略 `shell` 时选用的默认值。审批只扩大当前被列出的精确调用，不改变基础模式，也不能越过只读硬边界。

Windows 文件路径按目标主机解析。普通长路径前缀和 8.3 短名沿用对应文件的权限，项目内搜索和检查点保留项目根的写法。目录联接同时校验入口和真实目标。非全自动模式下，写入或执行涉及敏感路径、短名联接时须确认。

显式 UNC 共享路径须位于项目或已授权目录内，权限引擎在访问共享前检查范围。设备路径、NTFS 数据流和含歧义尾点或空格的路径不作为普通文件处理。命令审批检查可提取的显式路径，无法覆盖脚本运行时生成的所有路径。

在 Windows 上扫描 PowerShell 命令时，`-match`、`-notmatch`、`-replace` 和 `-split` 等运算符后的静态正则有时形似 UNC 路径。只有这类带引号的正则在主机名位置含有 `|`、`<` 或 `>` 时，工具才将其排除。双引号内可能展开变量或子表达式的路径仍须检查。

Git Bash 的 `/e/目录` 形式在命令和 `cwd` 中都按 Windows 盘符路径检查。命令中用引号包住路径或用反斜杠转义空格时，审批检查完整的路径。引号内的分号、管道符和重定向符按文本处理，命令替换中的显式路径仍要检查。`cwd` 在 Shell 启动前解析，不接受 `/`、`/tmp` 等依赖 Git Bash 映射的目录。

PowerShell 命令中引用的单个绝对路径仍需检查。给环境变量赋值时，左侧变量的原值不参与路径检查。`PATH` 等由多个绝对路径组成的搜索列表也不会被当成一个文件名。读取 NTFS 命名流时可用 `Get-Content -LiteralPath 文件路径 -Stream 流名`，按文件路径和命令执行权限审批。

同一模型步骤并行产生的待审批调用合并成一张精确清单；一次批准/拒绝只覆盖该清单。批准后及真正执行前再次用最新权限重查。宿主的项目副作用锁继续串行同项目跨会话的修改；单个工具批次的读取与修改顺序由 `ToolExecutionBatch` 负责。

讨论档允许 Main/B/C 读取项目并在各自 scratch 内写入或执行，禁止修改原项目、提交或产生外部副作用。子代理继承父权限后只能收窄，不能借画像、prompt 或工具参数扩大。

## 基础工具签名

精确 schema 见[工具定义](../../packages/core/src/tools/)。表中列出基础工具的稳定输入，字段变化须同步更新实现、测试和对应说明。

[多服务器 SSH](../workspace/ssh.md#会话服务器与服务器组)在 `ListDir`、`Glob`、`Grep`、`ReadFile`、`WriteFile`、`EditFile`、`RunCommand` 和 `Present` 上增加必填的 `server` 字符串。填该步骤可选的会话内名称，每次调用面向一台服务器。缺失、未知或已移除的目标不执行。路径、命令、审批、工具结果与检查点使用目标工作区。会话级工具继续共享，`ManageCommand` 按任务 ID 定位。通过 `ReadFile` 读取 `attachment://` 时只访问本地归档。普通单台 SSH、本地和 Windows 远端主机均保留基础签名。

| 工具 | 稳定输入与关键语义 |
|---|---|
| [`ListDir`](files.md#目录分页) | `{path,offset?,limit?}`；有界目录分页 |
| [`Glob`](files.md#搜索结果与分页) | `{pattern,path?,gitignore?,offset?}`，递归匹配文件路径 |
| [`Grep`](files.md#搜索结果与分页) | `{pattern,path?,include?,outputMode?,caseSensitive?,gitignore?,offset?}`，按正则逐行搜索文件内容 |
| [`ReadFile`](files.md#读取与续读) | `path` 加可选 `offset`、`limit`、`column`、`pages`，统一读取文本、图片和 PDF |
| [`WriteFile`](files.md#文件操作与审批) | `{path,content}`；只用于新建或整文件重写 |
| [`EditFile`](files.md#文本编辑与失败处理) | `{edits:[{path,oldText,newText,replaceAll?}]}`，1～50 项，基于调用开始时原快照原子预检 |
| [`RunCommand`](commands.md#前台与后台命令) | `{command,shell?,cwd?,timeoutMs?,runInBackground?,tty?}`。省略 `shell` 时使用执行主机的默认选项。普通 Main 默认在前台等待 2 分钟，有空位时自动转后台。`timeoutMs` 限制总运行时间。后台任务由 Header 与 `ManageCommand` 管理，完成、失败或用户手动停止时通知所属会话。支持终端的工作区可用 `tty=true` 启动独立的后台交互终端。不扫描工作区、不建文件检查点 |
| `ListServers` | `{}`，仅多服务器 SSH 提供。返回用户关联的服务器名称、项目目录和连接状态。读取本机记录，不探测网络，不列出凭据、用户主目录或临时目录 |
| [`ManageCommand`](commands.md#后台命令操作) | `{action,taskId?,input?,offset?,endOffset?,waitMs?,reason?}`。用 `list/read/write/close/stop` 管理当前会话的后台命令 |
| [`AskUserQuestion`](../agent/plans.md#提问与回答) | 每次 1～6 问，每题含短标题和问题，可选 2～4 个互斥建议及其说明 |
| [`Present`](delivery.md#成品声明) | `{files:[{path,description?}]}`；声明本次最终回答的成品文件 |
| [`Skill`](../agent/skills.md#目录与正文契约) | `{skillId,resourcePath?}`；只读当前根任务冻结 Skill |
| [`Subagent`](../agent/subagents.md#启动与后续交互) | `{action,name?,description?,prompt?,subagent_id?}`；`spawn/send/stop/list` 启动、发送消息、停止或发现当前会话的子代理 |

## 专项工具

网页访问见[网页搜索与抓取](web.md)和[Browser 网页自动化](browser.md)。外部服务见[MCP 配置与工具发现](mcp.md)。图片与 PDF 见[图片输入与截图](images.md)和[文件、文件夹与 PDF 附件](attachments.md)。[任务计划](../agent/plans.md)与[Office 命令](office.md)分别由计划控制器和工作区运行环境维护。
