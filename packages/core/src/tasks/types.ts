import { z } from 'zod'

export const taskItemStatusSchema = z.enum([
  'pending',
  'in_progress',
  'completed',
])

export const taskItemSchema = z.strictObject({
  id: z.string().regex(/^T\d+$/),
  outcome: z.string().min(1, '里程碑结果描述不能为空。'),
  status: taskItemStatusSchema,
})

export const MIN_TASK_ITEMS = 2
export const MAX_TASK_ITEMS = 7

const taskItemsSchema = z.array(taskItemSchema)
  .min(MIN_TASK_ITEMS, `计划至少保留 ${MIN_TASK_ITEMS} 个里程碑。`)
  .max(MAX_TASK_ITEMS, `计划最多保留 ${MAX_TASK_ITEMS} 个里程碑。`)
  .refine(items => new Set(items.map(item => item.id)).size === items.length, '计划任务项 ID 必须唯一')

const taskPlanBaseSchema = z.strictObject({
  id: z.string().uuid(),
  goal: z.string().min(1, '计划目标不能为空。'),
  items: taskItemsSchema,
  revision: z.number().int().positive(),
})

export const activeTaskPlanSchema = taskPlanBaseSchema.extend({
  status: z.literal('active'),
})

export const completedTaskPlanSchema = taskPlanBaseSchema.extend({
  status: z.literal('completed'),
}).superRefine((plan, ctx) => {
  if (plan.items.some((item) => item.status !== 'completed')) {
    ctx.addIssue({ code: 'custom', message: 'completed 计划的全部任务项都必须完成' })
  }
})

export const endedTaskPlanSchema = taskPlanBaseSchema.extend({
  status: z.literal('ended'),
})

export type CompletedTaskPlan = z.infer<typeof completedTaskPlanSchema>

export const terminalTaskPlanSchema = z.discriminatedUnion('status', [completedTaskPlanSchema, endedTaskPlanSchema])
export type TerminalTaskPlan = z.infer<typeof terminalTaskPlanSchema>

export const taskPlanSchema = z.discriminatedUnion('status', [
  activeTaskPlanSchema.transform(resolveTaskPlanProgress),
  completedTaskPlanSchema,
  endedTaskPlanSchema,
])

export type TaskItemStatus = z.infer<typeof taskItemStatusSchema>
export type TaskItem = z.infer<typeof taskItemSchema>
export type ActiveTaskPlan = z.infer<typeof activeTaskPlanSchema>
export type TaskPlan = z.infer<typeof taskPlanSchema>

export function resolveTaskPlanProgress(plan: ActiveTaskPlan): ActiveTaskPlan | CompletedTaskPlan {
  return plan.items.every(item => item.status === 'completed') ? { ...plan, status: 'completed' } : plan
}

export const taskPlanStateSchema = z.object({
  version: z.number().int().nonnegative(),
  activePlan: activeTaskPlanSchema.nullable(),
})

export type TaskPlanState = z.infer<typeof taskPlanStateSchema>

export function emptyTaskPlanState(): TaskPlanState {
  return {
    version: 0,
    activePlan: null,
  }
}

export function cloneTaskPlanState(state: TaskPlanState): TaskPlanState {
  const copy = taskPlanStateSchema.parse(state)
  if (copy.activePlan && resolveTaskPlanProgress(copy.activePlan).status === 'completed') copy.activePlan = null
  return copy
}
