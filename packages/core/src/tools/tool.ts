import {
  asSchema,
  type FlexibleSchema,
  type InferSchema,
} from 'ai'
import type { ImageAttachment, ImageTransform } from '../attachments/types.ts'
import type { PdfAttachment } from '../pdf/types.ts'
import type { ToolFileChange } from './file-changes.ts'
import type { SshServerView } from '../workspace/ssh.ts'
import type { WorkspaceIO } from '../workspace/io.ts'
import type { SubagentDefinitionSnapshot } from '../subagents/types.ts'

/** 工具已给出可直接用于修正调用的诊断。 */
export class ToolResultError extends Error {}

/**
 * WhyCode 工具接口。内置工具继续用 Zod；运行时工具可直接使用带验证器的 JSON Schema。
 * fail-closed：未声明的行为标记按最保守处理（buildTool 中填充默认值）。
 */
export interface ToolDefinition<
  InputSchema extends FlexibleSchema = FlexibleSchema<any>,
> {
  /** 工具名（PascalCase），必须从工具目录的常量导出引用 */
  name: string
  /** 给 UI 的一句话描述 */
  description: string
  /** 给模型的完整说明（与实现同目录的 prompt.ts） */
  prompt: string
  inputSchema: InputSchema
  /** 显式承诺可与连续只读调用并发；会改变工作区或运行状态的工具必须为 false。 */
  isReadOnly: boolean
  /** 权限类别：read 读取；control 只限内部/保护性控制；edit/execute 受相应档位约束。 */
  kind: 'read' | 'edit' | 'execute' | 'control'
  /** 多操作工具在参数校验后确定本次调用的权限与并发行为；未提供时使用静态声明。 */
  behavior?: (input: InferSchema<InputSchema>) => ToolBehavior
  /** 成功执行后立即结束当前 turn，不再发起下一次模型调用。 */
  endsTurnOnSuccess: boolean
  /** 隐私或信任边界首次使用也需审批；会话记住或全自动档仍服从常规硬拒绝。 */
  initialApprovalReason?: string
  /** 本次调用涉及的路径（原始输入值），权限引擎据此做边界与敏感检查 */
  extractPaths?: (input: InferSchema<InputSchema>) => string[]
  /**
   * 回滚覆盖契约。它与权限路径分开：权限回答“能否执行”，这里回答“能否完整撤销”。
   * 未声明的写工具按不可回滚处理，避免 UI 给出虚假的成功承诺。
   */
  checkpointScope?: (
    input: InferSchema<InputSchema>,
    ctx: ToolContext,
  ) => ToolCheckpointScope | Promise<ToolCheckpointScope>
  /** 写文件类工具生成变更预览（unified diff），用于审批 UI */
  renderDiff?: (input: InferSchema<InputSchema>, ctx: ToolContext) => Promise<string | undefined>
  execute: (input: InferSchema<InputSchema>, ctx: ToolContext) => Promise<ToolResult>
}

export type ToolCheckpointScope = { kind: 'exact-files'; paths: string[] }

export type ToolBehavior = Pick<ToolDefinition, 'kind' | 'isReadOnly' | 'initialApprovalReason'>

export function toolBehavior(def: ToolDefinition, input: unknown): ToolBehavior {
  return def.behavior?.(input) ?? def
}

/** 首次插话阻止新独占调用，每次插话都可通知唯一正在执行的独占工具。 */
export class ToolSteering {
  private readonly first = new AbortController()
  readonly signal = this.first.signal
  onSteer?: () => void

  request(): void {
    this.first.abort('interrupt')
    this.onSteer?.()
  }
}

export interface ToolContext {
  /** 多机调用的显示名称。SSH 后台任务还需保存单机阶段的所有者。 */
  server?: string
  sshOwner?: { target: string; label: string }
  /** Browser 的网络页面共享会话，仅打开工作区文件时选择服务器。 */
  sshFileServer?: (name?: string) => SshServerView
  /** Workspace operations use this target; omitted for local tools. */
  workspaceIO?: WorkspaceIO
  /** 项目根目录（所有相对路径的基准） */
  projectDir: string
  /** 当前角色拥有的会话临时工作目录，位于 workspaceIO 所指的执行端。 */
  scratchDirectory?: string
  /** 本会话固定 scratch 与额外授权目录（与权限上下文同步） */
  additionalDirs: readonly string[]
  abortSignal: AbortSignal
  /** 执行中的前台命令可响应插话交接到后台。用户停止仍由 abortSignal 控制。 */
  steering?: ToolSteering
  /** 当前父回合与工具调用的稳定身份；异步宿主任务用它建立可追溯所有权。 */
  turnId?: string
  toolCallId?: string
  /** 当前模型请求冻结的定义；启动工具不能另读磁盘改变本步能力。 */
  subagentDefinitions?: readonly SubagentDefinitionSnapshot[]
  /** 长时工具的增量输出回调（终端输出等） */
  onProgress?: (output: string) => void
  /** 整步提交的工具批次被丢弃时，回收本步新建且尚未交付的资源。 */
  onStepDiscard?: (cleanup: () => Promise<void>) => void
}

export interface ToolResult {
  /** 回传给模型的内容 */
  data: string
  isError: boolean
  /** 工具新导入的会话图片；由 AgentSession 在稳定 step 中注入并持久化。 */
  attachments?: readonly ImageAttachment[]
  /** 工具新导入的会话 PDF；由 AgentSession 与当前稳定 step 一起登记。 */
  pdfAttachments?: readonly PdfAttachment[]
  /** 模型读取这些附件时使用的像素策略；不影响持久化原图。 */
  imageTransform?: ImageTransform
  /** 文件编辑工具实际落盘后的逐文件增删行统计。 */
  fileChanges?: readonly ToolFileChange[]
}

const CONSERVATIVE_DEFAULTS = {
  isReadOnly: false,
  kind: 'execute' as const,
  endsTurnOnSuccess: false,
}

/** 集中填充 fail-closed 默认值 */
export function buildTool<InputSchema extends FlexibleSchema>(
  def: Omit<ToolDefinition<InputSchema>, keyof typeof CONSERVATIVE_DEFAULTS> &
    Partial<Pick<ToolDefinition<InputSchema>, keyof typeof CONSERVATIVE_DEFAULTS>>,
): ToolDefinition<InputSchema> {
  return { ...CONSERVATIVE_DEFAULTS, ...def }
}

/** 所有工具参数共用这一条验证边界；没有运行时验证器的 schema 一律拒绝。 */
export async function validateToolInput<InputSchema extends FlexibleSchema>(
  def: ToolDefinition<InputSchema>,
  input: unknown,
): Promise<
  | { success: true; value: InferSchema<InputSchema> }
  | { success: false; error: Error }
> {
  const schema = asSchema(def.inputSchema)
  if (!schema.validate) {
    return {
      success: false,
      error: new Error(`${def.name} 的参数 schema 没有运行时验证器`),
    }
  }
  return schema.validate(input)
}
