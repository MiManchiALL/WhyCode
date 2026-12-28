import type { ModelMessage } from 'ai'
import type { TaskPlanDraftItem, TaskPlanItemChange } from './tools.ts'
import { taskProgressReminder } from './reminder.ts'
import { describeTaskChanges, taskItemLabel, taskItemNumber, taskPlanSummary, taskProgress, taskUpdateReceipt } from './context.ts'
import {
  activeTaskPlanSchema,
  cloneTaskPlanState,
  emptyTaskPlanState,
  MAX_TASK_ITEMS,
  resolveTaskPlanProgress,
  type ActiveTaskPlan,
  type TaskItem,
  type TaskPlan,
  type TaskPlanState,
} from './types.ts'

export type TaskMutationError =
  | 'step_conflict'
  | 'no_active_plan'
  | 'invalid_plan'
  | 'item_not_found'
  | 'invalid_transition'
  | 'no_state_change'

export type TaskMutationResult =
  | { ok: true; message: string }
  | { ok: false; error: TaskMutationError; message: string }

type TaskMutationFailure = Extract<TaskMutationResult, { ok: false }>

function mutationFailure(
  error: TaskMutationError,
  message: string,
): TaskMutationFailure {
  return { ok: false, error, message }
}

export interface TaskPlanCommit {
  state: TaskPlanState
  plan: TaskPlan
}

function createItem(id: string, draft: TaskPlanDraftItem): TaskItem {
  return { id, outcome: draft.outcome.trim(), status: draft.status ?? 'pending' }
}

/**
 * 单活动计划的事务控制器。未提交草稿可撤销，持久提交边界由调用方持有。
 */
export class TaskPlanController {
  private state: TaskPlanState
  private pending: TaskPlanCommit | undefined

  constructor(initialState: TaskPlanState = emptyTaskPlanState()) {
    this.state = cloneTaskPlanState(initialState)
  }

  get activePlanId(): string | null {
    return this.state.activePlan?.id ?? null
  }

  progressReminder(messages: readonly ModelMessage[]): ModelMessage | null {
    return taskProgressReminder(messages, this.state.activePlan)
  }

  compactContext(): string | undefined {
    if (this.state.activePlan) return taskPlanSummary(this.state.activePlan, '当前任务计划')
    return this.state.version > 0 ? '当前没有活动计划。' : undefined
  }

  get stateSnapshot(): TaskPlanState {
    return structuredClone(this.state)
  }

  get pendingUpdate(): TaskPlanCommit | undefined {
    return this.pending && structuredClone(this.pending)
  }

  commitUpdate(): void {
    if (this.pending) this.state = this.pending.state
    this.pending = undefined
  }

  discardUpdate(): void {
    this.pending = undefined
  }

  restore(state: TaskPlanState): void {
    this.state = cloneTaskPlanState(state)
    this.pending = undefined
  }

  create(goal: string, drafts: TaskPlanDraftItem[], planId: string = crypto.randomUUID()): TaskMutationResult {
    const parsed = activeTaskPlanSchema.safeParse({
      id: planId,
      goal: goal.trim(),
      status: 'active',
      items: drafts.map((draft, index) => createItem(taskItemNumber(index), draft)),
      revision: 1,
    })
    if (!parsed.success) {
      return mutationFailure('invalid_plan', parsed.error.issues[0]?.message ?? '计划结构无效。')
    }
    return this.stage(parsed.data, taskPlanSummary(parsed.data, '已建立计划'))
  }

  update(changes: readonly TaskPlanItemChange[], targetId = this.activePlanId): TaskMutationResult {
    const current = this.activePlanFor(targetId)
    if ('error' in current) return current
    if (changes.length === 0) {
      return mutationFailure('no_state_change', '必须提供任务项变化或状态更新。')
    }

    const plan = structuredClone(current)
    // 位置绑定到本批开始时的项。插入、重排或删除都不改变后续指令的引用对象。
    const references = new Map(plan.items.map((item, index) => [taskItemNumber(index), item]))
    let nextId = Math.max(...plan.items.map(item => Number(item.id.slice(1)))) + 1
    for (const change of changes) {
      const failure = change.action === 'add'
        ? this.insertItem(plan, createItem(`T${nextId++}`, change), references, change.after_item_id)
        : this.changeItem(plan, change, references)
      if (failure) {
        if (failure.error === 'item_not_found') {
          return mutationFailure(failure.error, `${failure.message}。当前计划项：${current.items.map(taskItemLabel).join('、')}。`)
        }
        return failure
      }
    }
    if (JSON.stringify(plan.items) === JSON.stringify(current.items)) {
      if (changes.every(change => change.action === 'edit' && change.status && !change.outcome && !change.after_item_id)) {
        return { ok: true, message: taskUpdateReceipt(current, ['计划状态无需更新']) }
      }
      return mutationFailure('no_state_change', '计划内容和状态没有实质变化。')
    }

    plan.revision++
    const parsed = activeTaskPlanSchema.safeParse(plan)
    if (!parsed.success) {
      return mutationFailure('invalid_plan', parsed.error.issues[0]?.message ?? '计划结构无效。')
    }
    const updated = resolveTaskPlanProgress(parsed.data)
    const message = updated.status === 'completed'
      ? `计划已完成并自动关闭，进度 ${taskProgress(updated)}。`
      : taskUpdateReceipt(updated, describeTaskChanges(current, updated, changes))
    return this.stage(updated, message)
  }

  close(targetId = this.activePlanId): TaskMutationResult {
    const plan = this.activePlanFor(targetId)
    if ('error' in plan) return plan
    return this.stage({ ...plan, revision: plan.revision + 1, status: 'ended' }, `计划已按要求结束，已完成 ${taskProgress(plan)}。`)
  }

  private activePlanFor(targetId: string | null): ActiveTaskPlan | TaskMutationFailure {
    const plan = this.state.activePlan
    if (!plan) return mutationFailure('no_active_plan', '当前没有活动任务计划。')
    if (plan.id !== targetId) {
      return mutationFailure('step_conflict', '前序调用未能确定目标计划，已跳过本次操作。')
    }
    return plan
  }

  private changeItem(
    plan: ActiveTaskPlan,
    change: Exclude<TaskPlanItemChange, { action: 'add' }>,
    references: ReadonlyMap<string, TaskItem>,
  ): TaskMutationFailure | null {
    const item = references.get(change.item_id)
    const index = item ? plan.items.indexOf(item) : -1
    if (!item || index < 0) return mutationFailure('item_not_found', `任务项不存在：${change.item_id}`)
    if (item.status === 'completed') {
      if (change.action === 'edit' && change.status === 'completed'
        && change.outcome === undefined && change.after_item_id === undefined) {
        return null
      }
      return mutationFailure('invalid_transition', `${change.item_id} 已完成，不能再修改或删除。`)
    }
    if (change.action === 'delete') {
      plan.items.splice(index, 1)
      return null
    }
    if (change.outcome !== undefined) {
      const outcome = change.outcome.trim()
      if (!outcome) return mutationFailure('invalid_plan', '里程碑结果描述不能为空。')
      item.outcome = outcome
    }
    if (change.status) item.status = change.status
    if (change.after_item_id === undefined) return null
    if (change.after_item_id === change.item_id) {
      return mutationFailure('invalid_plan', '任务项不能排在自身之后。')
    }
    plan.items.splice(index, 1)
    return this.insertItem(plan, item, references, change.after_item_id)
  }

  private insertItem(
    plan: ActiveTaskPlan,
    item: TaskItem,
    references: ReadonlyMap<string, TaskItem>,
    afterItemId?: string,
  ): TaskMutationFailure | null {
    if (plan.items.length >= MAX_TASK_ITEMS) {
      return mutationFailure('invalid_plan', `计划最多保留 ${MAX_TASK_ITEMS} 个里程碑，请先合并或删除未来项。`)
    }
    if (afterItemId === undefined) {
      plan.items.push(item)
      return null
    }
    const reference = references.get(afterItemId)
    const referenceIndex = reference ? plan.items.indexOf(reference) : -1
    if (referenceIndex < 0) {
      return mutationFailure('item_not_found', `定位任务项不存在：${afterItemId}`)
    }
    plan.items.splice(referenceIndex + 1, 0, item)
    return null
  }

  private stage(plan: TaskPlan, message: string): TaskMutationResult {
    if (this.pending) return mutationFailure('step_conflict', '上一项计划变更尚未提交。')
    const activePlan = plan.status === 'active' ? plan : null
    this.pending = { state: { version: this.state.version + 1, activePlan }, plan }
    return { ok: true, message }
  }
}
