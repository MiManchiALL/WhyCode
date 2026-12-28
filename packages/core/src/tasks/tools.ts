import type { ModelMessage } from 'ai'
import { z } from 'zod'
import { buildTool, type ToolDefinition } from '../tools/tool.ts'
import type { TaskMutationResult, TaskPlanController } from './controller.ts'
import { MAX_TASK_ITEMS, MIN_TASK_ITEMS, taskItemStatusSchema } from './types.ts'

export const TASK_PLAN_TOOL_NAME = 'TaskPlan'

const initialStatus = taskItemStatusSchema.exclude(['completed']).optional().describe('初始状态，默认 pending')
const itemId = z.string().regex(/^T\d+$/)

const draftSchema = z.strictObject({
  outcome: z.string().min(1).describe('该里程碑完成后应达到的结果，不写操作步骤'),
  status: initialStatus,
})

const itemChangeSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('add'),
    outcome: z.string().min(1).describe('新增里程碑应达到的结果'),
    status: initialStatus,
    after_item_id: itemId.optional().describe('插在指定项之后，默认追加到末尾'),
  }),
  z.strictObject({
    action: z.literal('edit'),
    item_id: itemId.describe('要修改的计划项编号，如 T1'),
    outcome: z.string().min(1).optional().describe('修订后的结果描述'),
    status: taskItemStatusSchema.exclude(['pending']).optional().describe('更新后的任务状态'),
    after_item_id: itemId.optional().describe('将该项移动到指定项之后'),
  }).refine(
    change => change.status !== undefined || change.outcome !== undefined || change.after_item_id !== undefined,
    'edit 需要指定状态、结果描述或顺序',
  ),
  z.strictObject({
    action: z.literal('delete'),
    item_id: itemId.describe('要删除的计划项编号，如 T2'),
  }),
])

export type TaskPlanDraftItem = z.infer<typeof draftSchema>
export type TaskPlanItemChange = z.infer<typeof itemChangeSchema>

const inputSchema = z.strictObject({
  action: z.enum(['create', 'update', 'close']),
  goal: z.string().min(1).optional().describe('create 必填，整个任务最终要达到的目标'),
  items: z.array(draftSchema).min(MIN_TASK_ITEMS).max(MAX_TASK_ITEMS).optional().describe('create 必填，结果导向的里程碑'),
  changes: z.array(itemChangeSchema).min(1).max(14).optional().describe('update 必填，本次的计划项变更'),
}).superRefine((input, ctx) => {
  for (const key of ['goal', 'items', 'changes'] as const) {
    const required = key === 'changes' ? input.action === 'update' : input.action === 'create'
    if (required !== (input[key] !== undefined)) {
      ctx.addIssue({ code: 'custom', path: [key], message: `${input.action} ${required ? '需要' : '不接受'} ${key}` })
    }
  }
})

function toolResult(result: TaskMutationResult) {
  return {
    data: result.ok ? result.message : `${result.error}：${result.message}`,
    isError: !result.ok,
  }
}

/** SDK 可能在执行前拒绝参数，甚至清空无法解析的输入，须按完整响应的调用顺序绑定目标。 */
export function taskPlanCallTargets(
  messages: readonly ModelMessage[],
  activePlanId: string | null,
): ReadonlyMap<string, string> {
  const targets = new Map<string, string>()
  let targetId = activePlanId
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue
    for (const call of message.content) {
      if (call.type !== 'tool-call' || call.providerExecuted || call.toolName !== TASK_PLAN_TOOL_NAME) continue
      const input = call.input
      const action = typeof input === 'object' && input !== null && 'action' in input ? input.action : undefined
      if (action === 'create') targetId = crypto.randomUUID()
      else if (action !== 'update' && action !== 'close') targetId = null
      if (targetId !== null) targets.set(call.toolCallId, targetId)
    }
  }
  return targets
}

export function createTaskPlanTool(
  controller: TaskPlanController,
  targetForCall: (toolCallId: string) => string | undefined,
): ToolDefinition {
  return buildTool({
    name: TASK_PLAN_TOOL_NAME,
    description: '创建、更新或结束当前任务计划',
    prompt: [
      `action=create 用 goal 和 items 创建 ${MIN_TASK_ITEMS}～${MAX_TASK_ITEMS} 个结果导向的里程碑。建议在创建时将接下来要做的项设为 in_progress，可同时指定多项，其余默认 pending。已有活动计划时直接替换。`,
      'action=update 用 changes 一次更新一项或多项。T1、T2 等按位置编号，整批引用调用开始时的编号，提交后按新顺序编号。add 新增计划项，edit 修改未完成项的结果、顺序或状态，delete 删除未完成项。开始执行时设为 in_progress，达到预期结果后设为 completed。已完成项只读。全部计划项完成后自动关闭计划。',
      'action=close 只填 action。当前计划整体已不再适用，或用户明确放弃时调用。局部调整用 update，暂时等待时保留计划。',
    ].join('\n'),
    inputSchema,
    isReadOnly: false,
    kind: 'control',
    async execute(input, { toolCallId }) {
      const target = toolCallId === undefined ? undefined : targetForCall(toolCallId)
      switch (input.action) {
        case 'create': return toolResult(controller.create(input.goal!, input.items!, target))
        case 'update': return toolResult(controller.update(input.changes!, target ?? null))
        case 'close': return toolResult(controller.close(target ?? null))
      }
    },
  })
}
