# WhyCode prose calibration

Use these examples for borderline edits. They illustrate the contract; do not copy their project facts into unrelated sections.

## Preserve modality and interruption semantics

Weak:

> Plans normally close when a turn finishes.

Contract-preserving:

> The runtime closes a plan automatically when an update completes its last remaining item. An ordinary reply or a user interruption leaves unfinished work available for the next turn.

The second version retains the actor, trigger, exception, and consequence. See [plan transitions](../../../../docs/agent/plans.md#计划工具与状态转换).

## Replace edit history with current state

Weak:

> We recently moved global Skills out of the application-data directory.

Current-state form:

> WhyCode discovers user-level Skills in ordinary subdirectories of `~/.whycode/skills/` and `~/.agents/skills/`.

The [discovery rules](../../../../docs/agent/skills.md#来源与扫描顺序) own the current locations. Keep migration history only when the reader needs it.

## Keep the local safety contract

Over-trimmed:

> See the architecture document for session deletion.

Contract-preserving:

> Session deletion must preserve other sessions’ background work and shared directories. See the [deletion workflow](../../../../docs/workspace/lifecycle.md#会话删除流程) for cleanup order and ownership.

The local rule remains actionable while broader rationale stays with its owner.

## Remove discovery transcripts

Weak:

> I first thought the renderer caused the mismatch, but after checking several conversations I found that the persisted event merge was actually responsible.

Current-state form:

> Persisted and streaming conversation events use the same merge rule so their rendered semantics cannot drift.

Keep the investigation only when it is evidence in a postmortem or active handoff note.

## Keep verifiable transient handoff state

Weak:

> This still seems a little strange and probably needs another look later.

Example of a verifiable handoff entry

> Pending validation: after reopening a long conversation containing a table, verify that the saved scroll anchor restores without a visible correction frame. The root cause is not yet confirmed.

The second version states the boundary, observable check, and uncertainty without inventing a conclusion.

## Do not erase provenance

Over-trimmed:

> The retained tail is large enough.

Contract-preserving:

> Automatic compaction budgets 16% of the window after reserving output space for the message tail. It rounds the budget down and may retain more to keep each tool batch together.

The [compaction rules](../../../../docs/agent/context.md#自动压缩范围与摘要归属) explain the budget, its basis, and the exception. Preserve all three.
