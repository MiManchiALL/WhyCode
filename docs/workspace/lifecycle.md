# 工作区与会话清理

[文档地图](../README.md#会话与工作区) · [工作区归属](../../apps/desktop/src/main/workspace-lifecycle.ts) · [会话删除](../../apps/desktop/src/main/session-deletion.ts) · [清理预览](../../apps/desktop/src/shared/workspace-lifecycle.ts)

先区分项目目录、会话临时文件与保留记录，再核对删除权限。远端清理另见[SSH 临时文件](ssh.md#会话临时文件)与[Windows 主机清理](windows-host.md#删除与清理)。

## 工作区模式

| 模式 | 项目/交付目录 | 会话删除 | Fork |
|---|---|---|---|
| Local | 用户选择的真实目录 | 即使为空也不删除，不提供目录清理选项 | 继续引用同一目录 |
| Worktree | WhyCode 管理的 Git worktree | 最后一个会话删除时默认保留非空目录，可明确勾选清理；保留已有分支 | 继续引用同一 worktree |
| managed | `Documents/WhyCode Workspace/<workspaceId>` | 最后一个会话删除时默认保留非空目录，可明确勾选清理 | 继续引用同一目录 |
| SSH | 已绑定服务器上的真实目录 | 保留项目，清理该会话的远端临时目录；失败与连接已删除时的边界见[会话临时文件](ssh.md#会话临时文件) | 共享远端项目，复制独立临时目录 |
| Windows 主机 | 连接包下的默认目录或用户选择的真实目录 | 清理会话临时目录，默认勾选删除独占的默认项目。自选或共享目录保留，详见[主机清理](windows-host.md#删除与清理) | 共享原工作目录，复制独立临时目录 |

## 会话删除流程

删除会话由宿主删除锁阻止目标新工作，先关闭所属终端并停止命令；远端清理在提交前完成。前置步骤成功后在事实源写删除意图，再分阶段释放运行时并删除会话记录、本地临时目录及命令数据；项目目录按[工作区模式](#工作区模式)处理。

清理按目标工作区归属分派；只有会话归属不可读时才从有效外置清单查找目标引用。所有权记录缺失、损坏或不受支持时保留未验证的项目目录，继续删除会话，并通过完成事件提示保留原因，不解析或迁移旧格式。会话和外置清单都无法确定工作区时，删除预览与完成反馈同时说明远端可能还有临时文件。提交后资源删除失败仍保留 delete-only 重试入口。

确认删除后关闭弹窗，远端前置清理和本地资源删除均在后台等待。Main 按会话 ID 持有独立删除租约，Renderer 按相同身份标记“删除中”；不同会话可同时清理，同一会话不能重复删除，只禁用各目标的新工作和恢复。用户仍可新建、切换会话或打开设置；每个完成或失败结果只解除自己的状态。提交成功时仅替换仍选中的被删会话；Renderer 等已发起的导航落定后再判断，保留其它会话与新草稿。

远端清理失败保留目标草稿和历史，确认框提供重试或仅删除本地；并发失败依次展示，不覆盖正在确认的其它目标。前置步骤期间目标后台唤醒延后，提交删除后才丢弃目标唤醒，清理完成后列表移除该项。

## 共享保护与保留清单

`WorkspaceLifecycle` 统一删除预览、释放引用和保留列表。共享目录不提供清理选项，并保留全部文件；引用检查同时包含 manifest、持久会话、活动运行时和未发送草稿，也保护以 Local 模式重新选中的受管目录及其父子路径。不同工作目录独立清理，重叠路径的清理依次执行；会话引用释放在等待结束后重新读取归属与引用，清理期间拒绝重新选择重叠路径。

无引用的受管目录使用 `rmdir` 自动清理，只有空目录才会移除，检查后新增的文件不会被递归删除。若目录被进程占用（`EBUSY`），先将目录登记为保留工作区，再继续删除会话。完成提示说明目录已保留，解除占用后可在“设置 → 保留工作区”清理。

非空目录的“同时删除工作目录”默认不勾选。勾选后清理目录、所有权记录、Git worktree 登记及空的受管仓库父目录。明确勾选的清理因占用失败时，保留会话删除重试入口。Worktree 确认中明确说明未提交改动与未保存到分支的独有提交可能丢失，不删除已有 Git 分支。

managed 与 Worktree 的外置 manifest 保存 `sessionIds` 集合及可空 `retention {name,retainedAt}`，引用变更串行写入；`ManagedWorkspaceStore` 负责默认目录清单的校验和原子替换。最后一个引用释放且保留目录时记录会话名称和时间，重命名只改名称。清单处于保留状态时不参与启动草稿清理；启动按持久会话补齐 managed 共享引用，已有引用不能因历史缺失而自动丢弃。

未发送默认目录只自动回收空目录，非空目录转为保留记录；Worktree 草稿仍沿用 Git 干净状态检查，并排除其它会话使用的路径。

设置中的保留列表只展示无关联会话的受管记录，按保留时间倒序，不收录普通本地项目；再次使用后从列表隐藏，Local 使用结束也不删除其空目录。列表按需读取清单，不轮询、不递归扫描大小，提供打开目录、元数据重命名和二次确认清理。

确认清理后立即关闭弹窗，`App` 持有的 `RetainedWorkspaceCleanup` 按工作区身份跟踪既有异步 IPC，只禁用目标行并显示清理状态；设置页卸载不取消请求，再次进入继续显示。不同目录可独立清理，请求结束后刷新列表；清理失败保留记录并复用顶部浮动提醒，允许重试。

## 临时文件与命令日志

Local、managed 和 Worktree 都拥有 `userData/scratch/<sessionId>/Main/`。协商使用同一会话树下的任务/角色目录；子代理使用 `subagents/<subagentId>/`。scratch 随恢复和后台唤醒保留，删除会话时定向清理，启动时只回收没有会话事实的孤儿。SSH 临时文件的归属见[会话临时文件](ssh.md#会话临时文件)。

前台命令超限日志统一放在当前角色临时工作目录的 `command-output/<随机 UUID>.log`，使用独占创建和仅所有者读写权限；拒绝被链接替换的日志目录。路径由 `ToolContext.scratchDirectory` 从角色上下文传入，不从额外授权目录推断。SSH 进程组件分别解码 stdout 与 stderr，在服务器直接保存合并后的完整日志。实时进度通过进程通道返回，日志随所属会话临时目录复制和删除。

## 删除与保留 IPC

目录契约单源为 `shared/workspace-lifecycle.ts`。`previewSessionDeletion(sessionId)` 返回目录及 `local | remote | host-default | shared | empty | optional | unverified | missing` 判定，Renderer 对 `optional` 默认保留工作目录，对 `host-default` 默认勾选删除独占的主机项目，其他情况不提供勾选框。`unverified` 同时显示 `warning`，说明无法核实的归属和保留范围。

`shared/session.ts` 定义删除契约。`deleteSession(sessionId,{deleteDirectory,remoteCleanup})` 要求显式布尔值和 `required | skip` 策略；`skip` 仅适用于远端会话，由用户明确选择仅删除本地时提交。

远端前置清理失败返回 `ok:false` 与 `remoteCleanupFailure: failed | connection-missing`，尚未提交删除，Renderer 保留原会话并重新打开清理确认框，直接显示失败原因。Main 校验调用窗口、目录归属与当前引用，不把预览结果当作永久清理许可。生命周期与清理范围见[会话删除流程](#会话删除流程)。

`listRetainedWorkspaces()` 返回无关联会话的保留记录和不可读清单说明。`previewRetainedWorkspace`、`openRetainedWorkspace`、`renameRetainedWorkspace`、`deleteRetainedWorkspace` 只接受 `{mode,id}` 寻址，重命名另接收 1～200 字符名称；磁盘路径由 Main 从有效所有权清单解析，不接受 Renderer 路径作为清理依据。

这些调用只允许所属窗口主 Frame，返回统一 `WorkspaceActionResult`，不进入 Agent 工具或 JSONL。

受管默认目录与 Worktree 所有权清单使用 schema 3，必含可空保留信息，不读取或迁移旧 schema。目录保留、共享保护、分支和失败语义见[共享保护与保留清单](#共享保护与保留清单)。
