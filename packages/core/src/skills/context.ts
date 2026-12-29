import type { ModelMessage } from 'ai'
import { isProjectInstructionsMessage } from '../instructions/project.ts'
import { isSubagentCatalogSnapshotMessage } from '../subagents/context.ts'
import { skillToolIds, type ActivatedSkill, type SkillTurnSnapshot } from './types.ts'
import { escapeSkillXmlAttribute } from './xml.ts'

const EXPIRED_SKILL_RESULT = '[Skill 工具正文不作为长期历史；激活状态以本次请求末尾的活动 Skill 正文为准]'

export function isSkillCatalogMessage(message: ModelMessage): boolean {
  return message.role === 'user'
    && typeof message.content === 'string'
    && message.content.startsWith('<system-reminder>\n<whycode-skill-catalog revision="')
    && message.content.endsWith('</whycode-skill-catalog>\n</system-reminder>')
}

export function skillCatalogMessage(snapshot: SkillTurnSnapshot): ModelMessage | null {
  if (!snapshot.modelContext) return null
  return {
    role: 'user',
    content: [
      '<system-reminder>',
      `<whycode-skill-catalog revision="${snapshot.revision}">`,
      snapshot.modelContext,
      '</whycode-skill-catalog>',
      '</system-reminder>',
    ].join('\n'),
  }
}

export function activeSkillsMessage(skills: readonly ActivatedSkill[], catalog?: SkillTurnSnapshot | null): ModelMessage | null {
  if (skills.length === 0) return null
  const ids = skillToolIds(catalog?.skills ?? skills)
  const sections = skills.map((skill) => [
    '<whycode-active-skill'
      + ` id="${escapeSkillXmlAttribute(ids.get(skill.id) ?? skill.name)}"`
      + ` digest="${escapeSkillXmlAttribute(skill.digest)}"`
      + ` path="${escapeSkillXmlAttribute(skill.path)}">`,
    skill.content,
    '</whycode-active-skill>',
  ].join('\n'))
  return {
    role: 'user',
    content: [
      '<system-reminder>',
      '以下 Skill 仅在当前根任务中激活，请遵循其正文。',
      ...sections,
      '</system-reminder>',
    ].join('\n\n'),
  }
}

/** 请求时投影，不写入长期消息历史；同时冻结上一根任务的 Skill 工具输出语义。 */
export function applySkillContext(
  messages: readonly ModelMessage[],
  catalog: SkillTurnSnapshot | null,
  activeSkills: readonly ActivatedSkill[],
  preservedSkillResultCallIds: ReadonlySet<string>,
): ModelMessage[] {
  const projected = expirePreviousSkillResults(messages, preservedSkillResultCallIds)
  const catalogReminder = catalog ? skillCatalogMessage(catalog) : null
  const activeReminder = activeSkillsMessage(activeSkills, catalog)
  if (!catalogReminder && !activeReminder) return projected
  let firstConversationIndex = projected[0] && isProjectInstructionsMessage(projected[0]) ? 1 : 0
  if (projected[firstConversationIndex] && isSubagentCatalogSnapshotMessage(projected[firstConversationIndex]!)) {
    firstConversationIndex++
  }
  return [
    ...projected.slice(0, firstConversationIndex),
    ...(catalogReminder ? [catalogReminder] : []),
    ...projected.slice(firstConversationIndex),
    // 活动正文紧贴本次请求尾部，避免每个新根任务改写整段历史的缓存前缀。
    ...(activeReminder ? [activeReminder] : []),
  ]
}

function expirePreviousSkillResults(
  messages: readonly ModelMessage[],
  preservedSkillResultCallIds: ReadonlySet<string>,
): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== 'tool' || typeof message.content === 'string') return message
    let changed = false
    const content = message.content.map((part) => {
      if (
        part.type !== 'tool-result'
        || part.toolName !== 'Skill'
        || preservedSkillResultCallIds.has(part.toolCallId)
      ) return part
      changed = true
      return { ...part, output: { type: 'text' as const, value: EXPIRED_SKILL_RESULT } }
    })
    return changed ? { ...message, content } : message
  })
}
