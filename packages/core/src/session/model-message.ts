import {
  assistantModelMessageSchema,
  systemModelMessageSchema,
  toolModelMessageSchema,
  userModelMessageSchema,
  type ModelMessage,
} from 'ai'
import { z } from 'zod'

// SDK 只声明通用的 ZodType。组装时确认各角色使用对象校验器，字段校验仍由 SDK 负责。
function messageObject<T extends z.ZodType<ModelMessage>>(schema: T) {
  if (!(schema instanceof z.ZodObject)) throw new TypeError('AI SDK 的消息校验器必须为对象类型')
  return schema
}

/** 按角色直接选择 SDK 校验器，避免为每条工具结果解析其它角色的内容并构造错误。 */
export const sessionModelMessageSchema: z.ZodType<ModelMessage> = z.discriminatedUnion('role', [
  messageObject(systemModelMessageSchema),
  messageObject(userModelMessageSchema),
  messageObject(assistantModelMessageSchema),
  messageObject(toolModelMessageSchema),
])
