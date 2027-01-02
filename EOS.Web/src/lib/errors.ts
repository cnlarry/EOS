import { ApiError } from '../types/api'

/** 服务端响应形状不符合前端契约（不是 HTTP 错误，但必须进入错误态而不是按空数据渲染）。 */
export class ResponseContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ResponseContractError'
  }
}

/**
 * 统一错误消息提取：
 * 原 30+ 文件散落 `x instanceof ApiError ? x.body.message : fallback` 逐字拷贝，
 * 收敛到本函数；非 ApiError 或空消息回退 fallback。
 */
export function describeApiError(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const message = error.body.message || fallback
    return error.body.correlationId ? `${message}（报障编号：${error.body.correlationId}）` : message
  }
  if (error instanceof ResponseContractError) return error.message || fallback
  return fallback
}
