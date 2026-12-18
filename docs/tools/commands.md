# 命令与后台任务

[文档地图](../README.md#工具与外部能力) · [RunCommand](../../packages/core/src/tools/run-command/) · [ManageCommand](../../packages/core/src/tools/background-command/) · [后台唤醒](../../apps/desktop/src/main/background-task-wakeup.ts)

`RunCommand` 启动命令，`ManageCommand` 管理当前会话的后台任务，参数见[基础工具签名](overview.md#基础工具签名)。用户操作的[交互终端](../workspace/terminal.md)有独立的输入和生命周期。

## 前台与后台命令

普通 Main 的 `RunCommand` 是唯一命令入口：前台分支随当前 turn 取消且不登记后台任务；显式后台分支复用宿主命令管理器并投影到 Header，其中仅 `wakeOnCompletion=true` 的运行任务显示铃铛并登记自然终态续轮。子代理和讨论 Agent 只获得同名的前台 schema。

所有会话的后台管道和交互终端共享 16 个名额。管理器在准备日志前预留名额，准备失败时释放。运行中和停止中的任务占用名额，已结束的任务只保留记录。满额时只报告当前会话的占用数，提示用 `ManageCommand` 查看和停止不再需要的任务。若名额全由其他会话占用，提示等待名额释放或使用前台命令。前台命令和用户终端不占用这些名额。

每次调用启动独立的 Shell。`cwd` 可传项目相对路径或绝对路径，默认使用项目目录。未知参数和空白命令在执行前拒绝。系统报告找不到启动目标时，工具复查指定的工作目录，避免把目录错误误报为缺少 Shell。

只有执行主机提供多个 Shell 时，`RunCommand` 才声明 `shell`。前台、后台管道、模型交互终端和子代理共用同一选择规则。选定的 Shell 启动或执行失败时，工具直接返回错误，避免换用其他 Shell 重复执行。远端重连后，已有会话在下一步刷新可用选项。

- Windows 优先使用标准安装目录或 PATH 中的 `pwsh.exe`，找不到时使用 Windows PowerShell 5.1。本机和 Windows 远端依次从 PATH、常见安装目录和 Git for Windows 注册表项查找 Git Bash。确认安装目录中同时存在 `cmd/git.exe`、`usr/bin/bash.exe` 和 `bin/bash.exe` 后，使用 `bin/bash.exe` 启动，排除系统的 WSL 入口。
- Linux 优先使用 `bash -c`，找不到 Bash 时使用 `/bin/sh -c`。已安装 `pwsh` 时可选择 PowerShell。

PowerShell 的固定引导程序先将输入和输出设为 UTF-8，再解析并执行 Base64 承载的命令正文，以纯文本回传输出和错误，避免启动参数引号重解释与 CLIXML 序列化。正文末尾记录最后命令的成功状态和原生退出码，外层等待 `Out-Default` 完成对象格式化后再按该状态退出。前台关闭 stdin 并禁用交互提示，后台保留 stdin 通道。

## 模型交互终端

只有提供终端能力的工作区才向普通 Main 声明 `tty`。默认使用管道。需要终端的 CLI、REPL 或需要跨调用保留目录和变量的 Shell，同时设置 `runInBackground=true` 和 `tty=true`。例如，用 `node -i` 启动 REPL，随后通过相同的任务 ID 发送表达式。其它 `RunCommand` 调用不会继承这个进程的状态。

每个终端独占一个后台任务，独立于用户终端。启动时收集最多 750 毫秒的输出并提供读取游标。进程启动后取消首屏预览，仍会返回任务 ID 并保留请求的完成通知。任务列表用 `tty` 标记，顶部菜单显示“交互终端”。结束响应、切换会话和空闲卸载都不会关闭交互进程。临时进程用完后应发送退出命令，或按[后台命令操作](#后台命令操作)停止进程。应用重启后仅可查看保留的任务记录与日志。

终端合并标准输出和错误。宿主按流移除颜色、窗口标题等控制序列，将向下移动光标形成的行距保留为换行。日志保留程序回显，不重建全屏界面。

交互程序重绘时，光标可能反复跨越整屏。`RunCommand` 和 `ManageCommand` 在返回终端文本时统一换行，保留一两行的间隔，省去连续三行及以上的空白行。整段只有空白时，回执会说明仅有空白输出。磁盘日志保留这些行，`nextOffset` 和 `hasMore` 始终按日志中的 UTF-8 字节计算。管道输出保留原有格式。

命令和输入会记入会话，终端还可能把输入回显到日志。能运行命令的角色会收到系统提示，避免在命令、输入或输出中暴露明文密钥、令牌或密码。

Windows 持续使用 PowerShell 时，可在新进程中卸载 `PSReadLine`，减少行编辑器重绘造成的重复回显。本机启动和向 Windows 主机发送命令前都会检查编码后的 [Windows 命令行长度](https://learn.microsoft.com/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw)。超限脚本应写入文件后执行。分配本机终端前还会检查工作目录。

## 前台输出与日志

前台 `RunCommand` 的 `CommandOutput` 分别解码 stdout/stderr，再合并到有背压的 Writable。短输出直接保留原始数据块。超限后通过工作区 IO 写入完整日志，用环形缓冲保留尾部，最终生成预览时才拼接。文件流等待 drain，压力沿本地管道或 SSH ACK 窗口传回生产端。正常完成、取消和超时均等待消费端排空、文件关闭，不能用进程 close 代替。写入失败停止命令，不把部分文件报告为完整日志。

延迟落盘和有界尾部参考[Pi OutputAccumulator](https://github.com/earendil-works/pi/blob/b9ab2a6238d2c91cf0c6ebf836dfd05883f9db51/packages/coding-agent/src/core/tools/output-accumulator.ts)的设计。

`RunCommand` 前台输出以 UTF-8 字节和行数双重约束，最多预览尾部 50 KiB、2000 行。未超限时直接返回文本，不创建日志；超限时返回 `command-output` JSON，schema 单源为 `tools/run-command/output-result.ts`，包含 `output`、`totalBytes`、`totalLines`，仅在完整写入并关闭文件后提供 `fullOutputPath`，终态或保存失败说明置于 `diagnostic`。

预览保留完整字符与整行，EOF 的无换行末行可保留；超限单行整行省略，JSON 转义超过结果预算时继续省略最早整行，文件内容不受影响。模型可用 `ReadFile` 分页读取或 `Grep` 搜索日志；Renderer 按同一结构展示预览、路径与诊断。取消和超时仍可返回停止前已完整保存的输出，保存失败使工具失败且不声称日志完整；磁盘上的部分文件仍归会话清理。

日志位置见[临时文件与命令日志](../workspace/lifecycle.md#临时文件与命令日志)。

## 后台日志与停止

后台命令复用前台的两路 UTF-8 解码和流式背压，从启动起持续写入宿主 `userData/command-tasks/<sessionId>/<taskId>.log`，不设日志总大小截断。单个持久文件句柄串行写入，成功写入后才推进字节计数与唤醒读取者；输出排空、句柄关闭后再结算终态，写入失败停止任务并报告不完整。SSH 命令的后台日志同样由宿主管理，模型通过 `ManageCommand` 读取，不把本机路径作为服务器文件路径提供。

每个会话保留全部活动任务和按启动时间最新的 16 个终态任务。清理旧终态任务时移除其日志和 manifest，并在会话目录留下空标记，供重启后的列表识别历史清理。删除会话先停止并结清任务，再清理整个会话目录。重启从日志实际大小恢复游标，读取窗口与参数契约见[后台命令操作](#后台命令操作)。

`CommandSessionManager` 统一处理模型、用户、超时与宿主清理的停止请求。Renderer 的 `stop-background-task` 只提供任务 ID，Main 从目标运行体取得所属 sessionId，以用户来源调用同一管理器，不中断模型步骤、不初始化新会话或修改当前选择。管理器发布 `stopping`，保留进程直到退出；未能确认退出时回到 `running` 并返回可重试错误。

停止本机 Windows 的模型交互终端时，Main 先尝试终止整个进程树，再关闭任务的 ConPTY，回收仍附着在控制台的后代。如果终止进程树失败，但根进程已退出，Main 仍会关闭 ConPTY。此时另开控制台的子进程可能仍在运行，停止详情会提示未能确认全部子进程均已终止。如果无法确认根进程退出，Main 会保留终端，以便用原任务 ID 重试。

并发请求共用首次停止，进程退出与停止结果在同一结算点汇合，日志尾部与终态保存完成后才发布通知。读取输出的消费者登记到结果返回或取消；直接取得终态便消费通知，未取得终态或已取消的读取不消费通知。

用户停止复用 `BackgroundTaskWakeQueue`：工作中的所属模型在下一稳定步骤接收，空闲模型通过已有运行体恢复和并发预留启动续轮。通知遵守等待用户回答、删除会话与关闭应用的边界，并保留用户当前选中的会话。消息语义与自然完成开关见[后台任务通知](#后台任务通知)。

## 后台命令操作

`ManageCommand` 不启动进程；除 `list` 外必须提供 `taskId`，拒绝无关参数。`list/read` 按只读权限和并发规则处理；`write/close` 按 execute 权限处理，经过项目副作用锁并标记为不可回滚；`stop` 为保护性 control，三种非只读操作均按模型原调用顺序独占执行。

`write` 必填 `input`，按原样写入，不追加换行。管道按行提交时通常用 `\n`，终端回车通常用 `\r`。`close` 仅适用于管道，可先写入可选末段，再关闭 stdin 发送 EOF，进程是否结束仍看返回状态。终端拒绝 `close` 时不写入任何内容。取消输入等待不停止后台进程，也不能宣称已提交的输入未送达或自动重发。

终端的 `write` 默认返回响应。管道默认只确认写入，指定 `offset` 或 `waitMs` 后也返回响应。响应从写入前的日志末尾或指定的字节偏移开始，传入上次的 `nextOffset` 可以接续两次输入之间的输出。默认收集 250 毫秒，任务结束或读满窗口时提前返回。没有响应时用 `read` 续读，避免重复发送输入。

`list` 每条命令占一行，包含完整任务 ID、状态和命令预览。`cwd` 表示任务启动目录，项目根目录省略该字段，项目内的子目录显示相对路径，项目外显示绝对路径。活动任务排在前面，显示已运行时长。终态任务显示已知退出码，有其它失败或停止原因时附在行末。仅当本会话确实清理过旧终态记录时，列表末尾说明保留上限。

启动和单个任务操作返回任务 ID、状态和必要的退出诊断，交互任务在状态后标注 `tty`。有日志但本次未返回日志窗口，或仍有未读内容时，摘要附带总字节数。运行中无法继续写入时才提示不可写。对已结束任务写入会提示通过 `read` 查看旧日志。

`read` 默认从字节 0 读取，每次最多 32 KiB。日志窗口返回 `nextOffset` 和 `hasMore`，后者表示最新落盘内容中是否还有未读字节。仅在起点已调整或只显示末尾时提供实际 `offset`。窗口优先在换行处结束，不切碎 UTF-8 字符。单行超过窗口时提示分段，使用 `nextOffset` 可无损续读。无换行的末尾提示符可以立即读取。

`read` 和 `write` 的 `waitMs` 范围是 0～30000 毫秒，超时不会停止任务。`read` 默认不等待，仅在没有新输出且任务仍活动时按指定时长等待，有新输出即可返回。完整日志的存储和保留生命周期见[后台日志与停止](#后台日志与停止)。

## 后台任务通知

只有 `RunCommand(runInBackground=true)` 在离开当前工具步骤后继续，任务状态由宿主投影到 Header 后台任务菜单。`wakeOnCompletion` 默认 `false`，且设为 `true` 时必须同时启用后台模式；已登记任务在自然进入 `completed` 或 `failed` 后通知所属模型会话。用户从菜单手动停止后，无论该开关如何，均以 `stopped` 终态发送同一种内部消息：

```text
<task-notification source="background-command" version="1">
  task_id, status, exit_code?, command, output_bytes, failure_reason?
</task-notification>
```

通知是内部 user 消息，不生成用户气泡。`command` 与 `list` 共用最多 160 个字符的单行预览，仅在有额外诊断时附带 `failure_reason`。自然结束的消息提供日志读取入口，用户手动停止时说明停止来源。模型调用 `ManageCommand(action="stop")` 或应用退出不生成自动唤醒。正在读取输出的模型若已直接得到终态，不再重复交付通知。

`ManageCommand(action="stop")` 发起停止后进入 `stopping`，确认退出后记为 `stopped`，说明为“模型主动停止”；提供 `reason` 时显示“模型主动停止：<reason>”。`reason` 为可选单行文字，去除首尾空白后须为 1～120 字符；它只补充说明，不能改变由实际调用入口确定的停止来源。超时与应用退出保留各自原因。

工具结果、后续命令查询、Header 和重启恢复共用持久化的终态说明；并发停止保留首次请求的原因，对已结束任务再次停止只返回原终态，不改写原原因。停止失败不伪造终态，任务仍可查询或重试；重启时遗留的活动任务恢复为 `interrupted`。
