import { z } from 'zod'

// 偏移量只向模型声明起点，Zod 仍在执行前校验安全整数上限。
export function optionalOffset(minimum: 0 | 1) {
  return z.number().int().min(minimum).meta({ maximum: undefined }).optional()
}
