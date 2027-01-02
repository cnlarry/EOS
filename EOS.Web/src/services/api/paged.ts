import { ResponseContractError } from '../../lib/errors'
import type { PageResponse } from '../../types/api'

/**
 * 分页接口响应的统一入口校验。
 *
 * 仅靠 TypeScript 泛型无法阻止后端换字段名后前端把缺失的 items 静默当空列表；
 * 这里在数据进入页面状态前校验一次，让契约漂移进入错误态而不是伪装成“暂无数据”。
 */
export async function expectPage<T>(request: Promise<PageResponse<T>>): Promise<PageResponse<T>> {
  const page = await request
  if (!page || !Array.isArray(page.items)) {
    throw new ResponseContractError('服务器返回的分页数据结构不正确（缺少 items 字段）。')
  }
  return page
}
