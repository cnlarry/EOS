import { renderWithProviders } from '../../test/renderWithProviders'
import { apiClientMock } from '../../test/apiMock'
import { screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BomProductListPage } from './BomProductListPage'

vi.mock('../../services/api', async () => ({ apiClient: (await import('../../test/apiMock')).apiClientMock }))

describe('BomProductListPage', () => {
  beforeEach(() => {
    apiClientMock.get.mockImplementation(async (path: string) => {
      if (path.endsWith('/definition')) return { masterPkOrder: ['PRO_NO', 'EDITION'], hasAdd: true }
      if (path.endsWith('/records')) {
        return {
          items: [
            {
              PRO_NO: 'BOM-1',
              EDITION: '01',
              BATCH_QTY: 10,
              PLAN_PERSON: '张三',
              ATTENTION: '',
              REMARK: '',
              MODIFIED_TIME: '2026-10-18T10:00:00',
            },
          ],
          total: 1,
          page: 1,
          pageSize: 50,
        }
      }
      return {}
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('按 items 读取分页响应并渲染 BOM 列表行', async () => {
    renderWithProviders(
      <MemoryRouter>
        <BomProductListPage />
      </MemoryRouter>,
    )

    expect(await screen.findByText('BOM-1')).toBeInTheDocument()
    expect(screen.queryByText('还没有 BOM。点「新增」选料号后录入明细。')).not.toBeInTheDocument()
  })
})
