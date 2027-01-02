import { describe, expect, it } from 'vitest'
import { ResponseContractError } from '../../lib/errors'
import { expectPage } from './paged'

describe('expectPage', () => {
  it('返回合法的分页响应', async () => {
    const page = { items: [{ ID: '1' }], total: 1, page: 1, pageSize: 50 }
    await expect(expectPage(Promise.resolve(page))).resolves.toBe(page)
  })

  it('缺 items 时进入契约错误而不是当作空列表', async () => {
    await expect(expectPage(Promise.resolve({ rows: [] } as never))).rejects.toBeInstanceOf(ResponseContractError)
  })

  it('items 不是数组时同样拒绝', async () => {
    await expect(expectPage(Promise.resolve({ items: null } as never))).rejects.toThrow('items')
  })
})
