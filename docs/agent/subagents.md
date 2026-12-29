# 子代理

[文档地图](../README.md#agent-与模型) · [定义与工具](../../packages/core/src/subagents/) · [提示词](../../packages/core/src/prompts/system.ts) · [宿主管理](../../apps/desktop/src/main/subagent-service.ts)

Main 按定义委派独立任务，按实例 ID 继续工作并接收终态。需要由 B/C 评审和投票时查[多 Agent 协商](consensus.md)。

## 内置角色与工具

| 角色 | 工作范围与交付要求 |
|---|---|
| Explore | 只读探索代码、文件和公开资料。交叉核实事实与调用关系，给出关键位置与未确认事项。 |
| Reviewer | 核对审查基线和目标版本，追踪生产者与消费者，只报告有证据、可行动的缺陷。命令限于 Git 差异与历史、环境检查和必要验证。禁止修改项目，临时验证产物限自己的 scratch。 |
| General | 在继承权限内完成边界明确的实现或转换任务。只在委派要求实施时修改项目，复用已有能力，保留他人改动并按验收标准验证。 |

内置 Explore、Reviewer、General 均可用 `ReadFile` 读取文本与 PDF；具备视觉能力时可读取图片与 PDF 页面图，并提供本地 `CaptureScreenshot`。Reviewer 和 General 加载内置 Office Skill 时可自动准备环境，再通过命令执行工作流；Explore 没有命令权限，只获得环境未准备的说明。Reviewer 无专用文件写入工具；动态视觉能力仍由子代理自身模型决定。越界访问和截图沿用父会话审批链。

内置和自定义子代理的 System 使用冻结的定义指令和工具名单，按可用工具复用[通用执行行为](requests.md#通用执行行为)的文件操作指引。没有命令工具时省略终端指引。脚本保存指引随 `WriteFile` 提供，`RunCommand` 不要求调用写入工具。子代理保留环境和来源引用规则，复杂任务按需使用独立的 `TaskPlan`。子代理直接向父代理交付结论、关键证据、实际验证结果和限制，省略面向用户的进度播报。

文档委派提供可访问的文件路径或原始网址。父会话与子代理的 PDF 附件、[网页副本](../tools/web.md#长网页副本)各自独立。子代理自己通过 `WebFetch` 保存的副本或 PDF 可在后续激活中继续读取。无法查看页面图时，只报告文字或结构证据，视觉核验交给具备相应能力的代理。

## 定义与目录快照

[`catalog.ts`](../../packages/core/src/subagents/catalog.ts)读取定义，[`context.ts`](../../packages/core/src/subagents/context.ts)组装目录基线与增量。

定义来自内置 explore/reviewer/general、本机用户目录 `~/.whycode/agents/*.md` 和当前工作区 `.whycode/agents/*.md`。Markdown 的 YAML frontmatter 仅接受必填 `name`、`description` 与可选 `profile`，正文作为私有系统指令。

`name` 与文件名一致，为不超过 64 字符的小写字母、数字和单连字符组合，须在有效目录内唯一；同名自定义项全部排除并报告诊断，内置名称不能覆盖。`profile` 仅为 explore/reviewer/general，省略时为 general，固定工具上限；不接受 `tools` 或定义 ID。

普通 Main 在项目指令之后、Skill 目录之前获得 `<whycode-subagent-catalog version="1">` 内的 `<available_subagents>`。每项只包含 `name`、`description` 和 `Tools`，不暴露 profile、私有指令或来源路径。`Tools` 列出该定义允许的工具范围及独立计划工具；实际提供项仍按子模型、宿主与资源能力收窄，调用沿用继承权限。

目录与启动使用同一份请求快照：

- 每次普通模型请求前重新读取有界目录；目录级读取失败阻止该请求，单个无效定义排除并报告诊断。
- 缺少基线时注入初始目录；已有基线时保持顶部字节不变，新增、删除或同名公开信息变化仅在消息尾部追加 `<whycode-subagent-catalog-delta version="1">`，载荷为 `added/updated/removed`。只改私有指令不产生公开增量。
- 通知与对应完整模型响应在同一稳定边界提交；未提交的失败或取消响应不记为已通知。启动工具从该请求的定义快照按 name 解析，不再独立读取磁盘；请求中途修改在下一请求生效。
- 已通知状态仅由当前有效历史中的基线和增量还原，不保存独立的“已通知名称”集合。回滚或 Fork 移除通知而配置仍存在时，下一请求补发；冷恢复沿用相同规则。目录变化不单独唤醒模型。
- 只有成功完整压缩才合并更新顶部基线，原基线和全部增量不参与摘要；microcompact、普通请求和恢复均不合并。

## 启动与后续交互

`Subagent` 只接受对应 action 的参数：

- `spawn`：`name,description,prompt`。按名称选择定义，短描述标识本次任务。同一 `name` 可同时启动多个实例。父会话按实例分配 `A1`、`A2` 等 `subagent_id`，列出、发送、停止和完成通知都使用同一编号。
- `send`：`subagent_id,prompt`。运行中先写稳追加消息，再向父模型确认发送。当前工具结束后在稳定步骤边界交付。如果交付前停止或失败，消息保留在子会话中，下次显式继续时按原顺序放在新要求之前。已结束的实例沿用自身历史启动新 activation。
- `stop`：`subagent_id`。仅停止当前父会话拥有的指定实例，等待资源释放，保留结果和历史，之后仍可 send 继续。
- `list`：无其它参数。只返回当前会话保留实例的 `subagent_id,description,status`，不返回完整 prompt、结果或 transcript。

后续交互使用实例 ID。Main 的 `SubagentService` 负责取消、释放和保存终态。停止指定实例只取消该实例的执行与审批。删除或修改定义不改变已创建实例的冻结快照，不能并发激活同一 ID。

## 实例与资源

每个父会话最多并发 8 个子代理，该额度独立于用户会话运行上限。每个实例持久化简短任务描述。

每个实例有独立 transcript、TaskPlanState 和 scratch；新建实例只接收父模型的自包含委派，不复制父完整历史、父计划、用户问题卡或临时控制状态。终态后 AgentSession 立即卸载，后续 activation 沿用该实例的独立历史。子代理不能调用 `AskUserQuestion`、创建或控制其他子代理、Fork、控制父会话或操作父计划，也不能扩大权限。

新建子代理的模型在宿主创建边界冻结：未固定时继承父会话当前模型，固定时只能引用当前已配置连接；推理档位收敛到目标模型能力闭集。后续 continuation 使用 manifest 中的原模型快照，不重新继承父模型或读取新的全局选择。

子代理复用 Main 的 PDF 处理器、Skill 运行环境准备端口与截图调度端口。Core 在能力装配后应用冻结定义的工具白名单。工具附件保存到子会话目录，冷恢复使用同一 PDF 处理器校验附件。宿主在已加载父会话范围内核对归属后读取子代理预览图片，无需重新激活 AgentSession。子代理详情不请求父会话的文件检查点摘要。

## 终态与交付预算

终态由运行时生成，不依赖子模型主动汇报。子代理目录基线统一说明 `<subagent-settlement>` 的含义。每份交付只包装一条含 `subagent_id,description,outcome,result` 的 JSON 记录。outcome 为 `completed | error | aborted | limit | refusal`，父 turn 和 activation 身份仅供内部归属与交付确认。结果不附带继续旧任务的指令。

结果正文最多保留 120,000 个 UTF-16 长度单位，不截断 Unicode 代理对。正常结束采用最近一次可交付正文；取消或最终失败也保留本次运行已产生的最近正文及半截文本，并附未完成说明，不混入推理、工具参数或失败重试已丢弃的草稿。流式片段不能证明模型已完成，只有持久终态确认 completed。进程中断只能恢复已落盘正文，未写入的片段不可恢复；恢复为 aborted，真正的执行失败仍为 error。

父请求按现有压缩尾部预算接收结果：可放下的正文完整交付，多份过长结果留待后续模型步骤；单份仍超预算时进一步裁剪。截断说明置于 result 末尾，未完成结果即使截断也保留未完成说明。子会话时间线保留已记录全文；父历史压缩不能摘要或拆散尚未消费的交付消息。

## 父回合与恢复

settlement 先随子 manifest 持久化为 pending；父 transcript 写稳通知后才标记 delivered。运行中的父回合在稳定边界接收终态；空闲、Stop 或应用重启均不因子代理结果自动请求模型。启动时逐份检查 manifest，完整、中断及混合结果统一保留到下一次用户请求。Core 按需预取有界数量的待交付结果，沿用正常工具目录和中断标记，不另开报告回合。

父回合停止会中止未结束的激活并保留未交付结果。仅当本次确实取消了子代理时，宿主在中断位置向主模型列出这些子代理的稳定 ID、任务描述和停止状态。删除父会话同时清理子记录，单纯切换会话不影响运行。

同一父 turn 内以 `(parentTurnId, activationId)` 跟踪启动和继续产生的 activation。每次请求尾部的模型投影仅含 `remaining` 和 `subagents`；列表只保留尚未交付的 `subagent_id,description,status`。status 为 running 或终态尚待交付的 awaiting_delivery，已交付项省略；本 turn 全部交付后返回零与空列表。

投影不写入 transcript，turn 结束后不再出现，结果正文只存在于 settlement 消息。

交付确认记录实际接收结果的父回合。编辑重发撤回这个回合时，较早委派的结果按原预算重新交付，由撤回回合发起的委派不带入新请求。历史压缩保留交付确认。父回合终止时释放尚未写入其历史的预取结果，下次用户请求从子记录重新读取。

父代理派发后继续执行不与子任务交叉的本地工作。每个 settlement 到达即可作为阶段进展进入下一模型步骤。若父代理只剩等待，仍有未交付的 activation，`runLoop` 保持同一 turn 进入一次性事件等待，不发起空模型请求。用户 steering、任务通知、子代理终态或 Stop 都可唤醒。直接插入用户消息仍属于同一 turn，并在后续请求继续携带更新后的子代理状态。

显式 Stop 会取消本会话全部运行中子代理并结束父 turn，下一条用户消息开启新 turn。只有本 turn 全部 activation 终态已交付后，无工具正文才允许自然结束。等待期间父代理只说明进展，全部结果交付并完成必要工作和核验后，才给出面向用户的最终结论。
