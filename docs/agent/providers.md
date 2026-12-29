# 模型目录与连接

[文档地图](../README.md#agent-与模型) · [模型画像](../../packages/core/src/providers/catalog.ts) · [连接解析](../../apps/desktop/src/main/model-connections.ts) · [运行时选型](../../apps/desktop/src/main/runtime-model-selection.ts)

从能力画像确定可用模型，按连接解析凭据、推理强度与网络策略。改变型号或 CLIProxyAPI 路由时先读[模型目录 Skill](../../.agents/skills/whycode-model-catalog/SKILL.md)。

## 能力画像与路由

- `packages/core/src/providers/catalog.ts` 保存内置厂商的精确模型 ID 与官方固有画像。
- `packages/core/src/providers/registry.ts` 保存厂商协议工厂，并从目录自动装配注册表；型号、顺序和能力不重复维护。
- CLIProxyAPI 的审核路由约束集中在 Desktop 的兼容目录中，并由唯一合成函数与厂商画像取安全交集。
- Renderer、Main、自动压缩和工具注册都消费同一有效画像，不各自猜测能力。

能力包括上下文/输出上限、输入模态、工具调用、结构化输出、推理展示与可选强度等。未知字段不是支持；CLI 路由不能反向开启厂商未验证能力。

标准 `/models` 只证明当前实例公布某个 ID，不证明该 ID 的完整能力。实例目录与静态审核候选求交集后才能调用；目录读取失败不得凭旧名称动态创造型号。`modelIds` 保存用户启用偏好，`modelRoutes` 保存实例当前可用路由，两者分别维护；自动刷新只更新路由，提交时以最新连接配置为准，连接已更换时丢弃旧响应。已启用但暂不可用的模型仍在设置中显示勾选与原因，不能因目录缺项删除启用偏好。

CLIProxyAPI 的 Base URL 是 API 根地址，目录请求在其后追加 `/models`。设置提示通常以 `/v1` 结尾，HTTP 404 明确提示检查 API 路径；宿主不猜测或改写用户配置的路径。

模型列表读取时同步实例目录，并发同步共用一次在途请求。当前模型已有密钥但暂不可用时，可见窗口每 15 秒重查，重新获得焦点时立即重查；模型恢复可用或组件卸载后停止。附件入口保留实际连接失败原因，不把暂不可用误报为缺少图片能力。

## 模型选择与退役

`config.ts` 按启用配置解析新会话首选；`runtime-model-selection.ts` 在连接保存后同步运行时，是否已登记会话决定能否重新选型。`model-connections.ts` 独立解析当前连接，并为列表之外的原选择提供名称和不可用原因。普通发送、编辑重发、手动压缩与后台交付共用 Main 的 `ensureSession`，按当前配置准备同一模型的凭据与能力，不复用已删除连接的凭据。

显式模型切换由 `runtime-model-selection.ts` 提交，容量判断复用 Core 的上下文计量（[上下文用量](context.md#上下文用量)）。冷恢复先构建并校验候选 AgentSession，再保存选择、发布运行时和用量；失败释放候选会话，初始化仍归属既有运行时。拒绝原因经命令结果交给 Renderer 的浮动反馈，不写入对话或改变当前工作终态。

模型、推理强度和快速模式在 turn 起点冻结。退役 modelId 的历史可读但没有可发送 AgentSession。用户必须主动选择受支持型号，系统不得静默替换。切换型号仍保留已经发生的历史引用，Fork 按实际复制的事实确定引用范围。

Main 模型选择与连接可用性遵守以下边界：

- 模型仍受支持且连接仍配置、启用时，保留会话选择与新会话首选。代理实例目录暂缺路由、请求超时、鉴权或余额错误都不触发换模；不增加发送前的推理探测或健康检查，发送时返回当前连接解析错误或服务的真实错误。
- 用户明确停用型号、删除连接或密钥，或 WhyCode 移除该型号后，只有尚未提交首条消息的草稿可重新选择已配置候选。已经登记、准备工作区、加载或恢复的会话保留原型号与显示名称，等待用户主动选择。
- 首次使用没有模型偏好时，从已配置候选初始化；无候选则保持未选择。仍启用的已有偏好优先于候选顺序，不因实例目录缺项被替换。
- 编辑重发在取得输入队列名额后、改写历史前准备当前模型连接；此阶段失败保留原历史。请求已启动后的服务错误沿用正常失败交付，不伪报编辑未发生，也不改选其它模型。

视觉辅助模型和固定子代理模型只保存统一连接 ID，不复制密钥或端点。连接失效时逐项清除设置；运行中的既有 AgentSession 不被热替换。

`metadata.json` 是可重建缓存，其中 `referencedModelIds` 从整份 JSONL 的型号选择派生，覆盖切换前和可 Fork 的历史引用。Main 在型号仍受支持时把被引用的原名保存到用户配置 `retiredModelLabels`，与偏好共用串行写入；删除最后一个引用会话时清掉对应名称。原名不依赖源码退役表，缓存缺失通过重读当前 schema 事实源重建，不改写会话。

## 推理展示与强度

Provider 将思考块、推理字段和推理摘要统一映射为 `thinking-delta`。工具续轮按厂商协议回传推理内容和 metadata。MiMo、GLM 和 MiniMax 通过 Chat 的 `reasoning_content` 字段回传已有推理。B/C 的推理内容不进入紫色候选卡片。

DeepSeek 工具调用历史必须回传所有 assistant 的 `reasoning_content`，跨用户轮次仍须保留；缺少推理正文时由 Provider SDK 补齐协议要求的空字段。

Renderer 在工具折叠等展示投影完成后，把最终可见序列中相邻的思考片段合并为同一块，按顺序追加内容并累计已完成时长；仍可见的正文、工具、用户消息等构成合并边界。原始 Block 顺序、持久事件和 Provider 回传均保持不变。

推理展示与计算强度独立：

- `reasoningExposure` 决定是否存在 block/field/summary；
- `reasoningEffort` 为 `default | none | minimal | low | medium | high | xhigh | max` 的当前连接闭集；
- default 表示请求不覆盖连接默认，不等于某个固定强度；
- Renderer 只显示当前有效画像允许的档位，Main 再校验，Provider 翻译为实际协议字段。

## 快速模式

只有官方画像明确支持快速模式的连接才开放开关。通过 CLIProxyAPI 使用时，对应路由还须明确支持该能力。Main 根据当前连接校验选择，Core 在[请求选项](../../packages/core/src/providers/model-selection.ts)中独立设置服务档位和推理强度。

开启后，OpenAI Responses 请求携带 `service_tier: "priority"`。[CLIProxyAPI 的 Codex 转换器](https://github.com/router-for-me/CLIProxyAPI/blob/v8.1.40/internal/translator/codex/openai/responses/codex_openai-responses_request.go)保留这一档位。关闭时省略该字段，沿用服务端默认值。[OpenAI 快速模式](https://developers.openai.com/api/docs/guides/fast-mode)可能增加费用或用量，实际服务档位以服务端响应为准。

会话从[首次发送登记](../sessions/input.md#首次发送登记)起保存开关状态。工具续轮和自动压缩沿用本轮开始时的选择。手动压缩从桌面受理时起固定模型和选项，准备和摘要重试期间的切换只影响后续操作。BTW 沿用启动时的选择。[跟随主模型的新子代理](subagents.md)继承开关，固定模型的子代理、视觉辅助和协商评审不会自动开启。

## 凭据与网络隔离

- 内置厂商、CLIProxyAPI 和搜索服务的密钥由 Electron `safeStorage` 分别加密；Renderer 只接收 `hasKey`。
- `config-storage.ts` 只将文件不存在视为未配置；读取、格式或任一受保护凭据解密失败均抛出不含敏感原文的 `ConfigReadError`，包括 MCP 密钥和 OAuth 状态。每次保存先重新完整读取原文件，失败则拒绝写入；启动迁移和自动设置同步也遵守这一边界。Main 仅在草稿及历史展示所需的可选模型解析中容许配置缺失，连接读取、实际请求和所有写入仍使用严格入口，读取失败通过既有浮动提示显示。配置仍位于 `~/.whycode/config.json`，`pnpm dev` 不另设存储目录。
- 同一 AgentSession 使用稳定且唯一的 `transportSessionId`，不同会话不得复用。CLIProxyAPI 映射为传输 header，官方直连可忽略；该 ID 不写入消息、摘要或可见正文。
- Provider 将各厂商流统一成 Core 事件，并负责工具调用、推理内容和 provider metadata 的后续轮次回传。

桌面模型连接由 Main 注入 Chromium HTTP 传输。模型请求、CLIProxyAPI 目录、网页工具、桌面 HTTP MCP 与 OAuth、工作区 Node 下载共用 `desktop-network.ts`。Main 在应用数据目录的 `network.json` 保存「跟随系统代理」偏好。系统代理和直连各用独立的内存分区，切换后新请求使用对应连接池，在途响应继续读取。系统模式由操作系统决定每个地址的线路，包括 PAC 与绕过规则。内置浏览器使用自己的浏览分区，终端命令使用执行主机的网络环境。

## 请求超时与错误

所有协议工厂通过 `providers/model-transport.ts` 的同一 fetch 包装读取网络。计时只覆盖真实请求等待和每次未完成的响应字节读取，默认连续五分钟无活动才取消单次请求；SSE 心跳、元数据和分片均在 SDK 过滤前计入。消费者处理、本地准备与工具执行不计时，响应结束或取消后释放 reader 和计时器。超时使用请求自己的取消器，不中止所属 Agent 步骤；用户停止或立即插话则取消整个步骤，包括退避等待。

`providers/model-request.ts` 统一分类模型 I/O 错误与有限重试，SDK 内部重试关闭。Main、讨论代理、子代理及 BTW 复用步骤入口，摘要和辅助识图复用同一请求策略；单步成功进入下一模型请求后才重置预算。

`providers/model-request-message.ts` 在此边界提取供应商错误字段并生成简洁原因，HTML 错误页按 HTTP 状态概括，不把页面、JSON 响应或调试字段直接交给展示层；重试分类使用未截短的错误信息。重试与最终失败复用同一原因，超时保留失败阶段和空闲时长，HTTP 错误保留可用的状态码与请求 ID，不记录密钥或请求正文。重试分类、次数和提交边界见[模型响应与重试](execution.md#模型响应与重试)。
