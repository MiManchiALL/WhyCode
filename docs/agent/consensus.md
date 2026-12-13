# 多 Agent 协商

[文档地图](../README.md#agent-与模型) · [协调器](../../packages/core/src/consensus/orchestrator.ts) · [协议工具](../../packages/core/src/consensus/protocol-tool.ts)

协商模式决定是否请 B、C 评审 Main 的候选方案。无论采用哪种模式，最终都由 Main 执行。并行委派单项工作见[子代理](subagents.md)。

## 模式与依据

Main 在首份候选 M1 中给出 `protocol_mode`。用户明确要求多方协商或命中硬性风险规则时，协调器强制选择 `full_consensus`。

- `main_only` 由 Main 直接执行，跳过 B、C 评审。
- `quick_review` 由 B、C 并行评审 M1，只投票，不提交自己的候选。
- `full_consensus` 在[完整协商流程](../../packages/core/src/consensus/full-consensus.ts)中安排独立初判、候选提交与投票。

协议原文位于仓库外 `E:\Agent\multi-agent-decision-protocol.md`。修改 `packages/core/src/consensus/` 时必须同时核对该文档与现有协议回归。

## 投票与执行

协议类型见[`types.ts`](../../packages/core/src/consensus/types.ts)，候选与投票指引见[`prompts.ts`](../../packages/core/src/consensus/prompts.ts)。

候选、投票与最终协议输出通过 `SubmitProtocolOutput` 合成工具提交。`agent_id`、round 和 candidate_id 由 Orchestrator 分配；schema 随轮次收窄。成功提交立即结束当前协议 turn，普通正文不作为第二结果。失败把结构化错误交还模型修正；连续失败按协议标记 invalid 并降级 Main 终判。

讨论阶段 Main/B/C 可读项目并在自己的 scratch 写/执行，不能修改原项目或产生外部副作用。Web、MCP、Skill、视觉、PDF、Office、TaskPlan 等执行工具物理移除。协议输入、candidate 事件、memory summary 和最终执行包各有独立类型，不能用 UI 卡片反推模型上下文。

B/C 以独立受限会话工作，各自使用独立 scratch。任务结束后丢弃本次会话，只保留从协议输出提取的[结构化记忆](../../packages/core/src/consensus/memory.ts)。
