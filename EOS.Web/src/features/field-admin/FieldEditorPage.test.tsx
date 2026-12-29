import { renderWithProviders } from '../../test/renderWithProviders'
import { apiClientMock } from '../../test/apiMock'
import { fireEvent, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PageBreadcrumbContext } from '../../components/layout/PageBreadcrumbContext'
import { WorkspaceDirtyContext, WorkspaceTabContext, type TabDirtyHandlers } from '../../components/layout/workspaceDirty'
import { FieldEditorRoute } from './FieldEditorPage'
import type { FieldInput } from './FieldEditorForm'


vi.mock('../../services/api', async () => ({ apiClient: (await import('../../test/apiMock')).apiClientMock }))

const tables = [
  { tableId: 'PRODUCT_EDITION', description: '产品版次', kind: '主表', type: 'M' },
]

const fieldsPage = {
  items: [
    { tableId: 'PRODUCT_EDITION', fieldId: 'PRO_NO', description: '产品编号', dataType: 'nvarchar', isVirtual: false, isVisible: true, isDefault: true, isQueryable: true, isReadonly: false, isCost: false, isSecrecy: false, isPrimaryKey: true, physicalExists: true },
    { tableId: 'PRODUCT_EDITION', fieldId: 'QTY', description: '数量', dataType: 'decimal', isVirtual: false, isVisible: true, isDefault: true, isQueryable: true, isReadonly: false, isCost: false, isSecrecy: false, isPrimaryKey: false, physicalExists: true },
  ],
  total: 2,
}

function fieldInput(overrides: Partial<FieldInput> = {}): FieldInput {
  return {
    label: '产品编号', dataType: 'nvarchar', width: 120, align: 'left', headerAlign: 'center',
    format: null, isVisible: true, isDefault: true, isQueryable: true, isReadonly: false, isRequired: true,
    isCost: false, isSecrecy: false, defaultValue: null, verifyIndex: null, regex: null, remark: null,
    browseUrl: null, browseModuleId: null, onlyChoose: false, chooseMultiple: false, choosePage: null,
    choosers: [], canCopy: true,
    options: null, help: null, placeholder: null, minValue: null, maxValue: null, verifyMessage: null, regexMessage: null, ...overrides,
  }
}

const history = [
  {
    occurredAt: '2026-08-28 10:00:00',
    actorUserId: 'admin',
    actorName: '管理员',
    action: 'UPDATE',
    summary: '字段维护更新',
    changes: [{ name: 'F_DESC', oldValue: '原标题', newValue: '产品编号' }],
  },
]

function renderPage(initialEntry = '/admin/fields/PRODUCT_EDITION/PRO_NO', dirty?: {
  setDirty: (tabId: string, dirty: boolean) => void
  register: (tabId: string, handlers: TabDirtyHandlers) => () => void
}) {
  const router = createMemoryRouter(
    [
      { path: '/admin/fields/:tableId/:fieldId', element: <FieldEditorRoute /> },
      { path: '/admin/tables/:tableId/fields', element: <div>字段维护列表</div> },
    ],
    { initialEntries: [initialEntry] },
  )
  // 脏位登记给外壳（WorkspaceDirtyContext），未注入时按无外壳独立渲染
  return renderWithProviders(
    <WorkspaceTabContext.Provider value="t1">
      <WorkspaceDirtyContext.Provider value={dirty ? { register: dirty.register, setDirty: dirty.setDirty } : null}>
        <RouterProvider router={router} />
      </WorkspaceDirtyContext.Provider>
    </WorkspaceTabContext.Provider>,
  )
}

function installMocks() {
  apiClientMock.get.mockImplementation((path: string) => {
    if (path === '/admin/tables') return Promise.resolve(tables)
    if (path === '/admin/fields/PRODUCT_EDITION/PRO_NO/history') return Promise.resolve(history)
    if (path.startsWith('/admin/tables/PRODUCT_EDITION/fields')) return Promise.resolve(fieldsPage)
    if (path === '/admin/lookups/modules') return Promise.resolve([])
    if (path === '/admin/fields/PRODUCT_EDITION/PRO_NO') {
      return Promise.resolve({
        tableId: 'PRODUCT_EDITION',
        fieldId: 'PRO_NO',
        field: fieldInput(),
        isVirtual: false,
        virtualExpression: null,
        isAutoIncrement: false,
        convertFunction: null,
        lastUpdatedBy: 'admin',
        lastUpdatedAt: '2026-08-01T00:00:00Z',
      })
    }
    return Promise.resolve(null)
  })
  apiClientMock.put.mockResolvedValue(undefined)
  apiClientMock.post.mockResolvedValue(undefined)
}

describe('FieldEditorRoute', () => {
  beforeEach(() => {
    installMocks()
  })
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('渲染全页两栏与选项卡，加载字段元数据与变更历史', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('PRODUCT_EDITION.PRO_NO')).toBeInTheDocument())
    // 页内标题：描述在前（表 · 字段），ID 在后；只给 ID 时用户认不出是哪个表
    await waitFor(() => {
      expect(document.querySelector('.erp-field-editor-context')?.textContent)
        .toContain('产品版次 · 产品编号')
    })
    // 左栏字段导航
    await waitFor(() => expect(screen.getAllByText('PRO_NO').length).toBeGreaterThan(0))
    expect(screen.getAllByText('QTY').length).toBeGreaterThan(0)
    // 字段元数据加载
    await waitFor(() => expect(screen.getByDisplayValue('产品编号')).toBeInTheDocument())
    // 4 个分组 + 变更历史选项卡（表单排布归模块级版式，字段维护不再有「表单布局」页签）
    expect(screen.getByRole('tab', { name: '基本信息' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '数据来源' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '权限与行为' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '高级设置' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: '变更历史' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '表单布局' })).toBeNull()
    // 变更历史内容
    fireEvent.click(screen.getByRole('tab', { name: '变更历史' }))
    await waitFor(() => expect(screen.getByText('修改')).toBeInTheDocument())
    expect(screen.getByText('原标题')).toBeInTheDocument()
    // 操作人显示姓名（SYS_EMPLOYEE 解析）
    expect(screen.getByText(/管理员/)).toBeInTheDocument()
  })

  it('左栏搜索按字段名与中文名过滤同表字段', async () => {
    renderPage()
    const proNo = await screen.findByRole('button', { name: /PRO_NO/ })
    expect(proNo).toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索字段' }), { target: { value: '数量' } })
    await waitFor(() => expect(screen.queryByRole('button', { name: /PRO_NO/ })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /QTY/ })).toBeInTheDocument()

    fireEvent.change(screen.getByRole('searchbox', { name: '搜索字段' }), { target: { value: 'QTY' } })
    await waitFor(() => expect(screen.queryByRole('button', { name: /PRO_NO/ })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /QTY/ })).toBeInTheDocument()
  })

  it('标签名固定为「字段设置」，页内标题为「表.字段」跟随选中字段', async () => {
    const setBreadcrumb = vi.fn()
    const router = createMemoryRouter(
      [{ path: '/admin/fields/:tableId/:fieldId', element: <FieldEditorRoute /> }],
      { initialEntries: ['/admin/fields/PRODUCT_EDITION/PRO_NO'] },
    )
    renderWithProviders(
      <PageBreadcrumbContext.Provider value={{ breadcrumb: null, setBreadcrumb }}>
        <WorkspaceTabContext.Provider value="t1">
          <RouterProvider router={router} />
        </WorkspaceTabContext.Provider>
      </PageBreadcrumbContext.Provider>,
    )
    await waitFor(() => expect(setBreadcrumb).toHaveBeenCalledWith(expect.objectContaining({ title: '字段设置' })))
    await waitFor(() => expect(screen.getByText('PRODUCT_EDITION.PRO_NO')).toBeInTheDocument())
  })

  it('有未保存修改时把脏位登记给外壳（离开确认与保存由外壳统一处理）', async () => {
    const setDirty = vi.fn()
    renderPage('/admin/fields/PRODUCT_EDITION/PRO_NO', { setDirty, register: vi.fn() })
    await waitFor(() => expect(screen.getByDisplayValue('产品编号')).toBeInTheDocument())
    fireEvent.change(screen.getByDisplayValue('产品编号'), { target: { value: '改过的标题' } })
    await waitFor(() => expect(setDirty).toHaveBeenCalledWith('t1', true))
  })

  it('无未保存修改时返回不弹确认直接离开', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderPage()
    await waitFor(() => expect(screen.getByDisplayValue('产品编号')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    await waitFor(() => expect(screen.getByText('字段维护列表')).toBeInTheDocument())
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('保存成功后自动返回且不弹离开确认', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false)
    renderPage()
    await waitFor(() => expect(screen.getByDisplayValue('产品编号')).toBeInTheDocument())
    fireEvent.change(screen.getByDisplayValue('产品编号'), { target: { value: '新标题' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(screen.getByText('字段维护列表')).toBeInTheDocument())
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('编辑态保存调用 PUT 字段维护接口', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByDisplayValue('产品编号')).toBeInTheDocument())
    fireEvent.change(screen.getByDisplayValue('产品编号'), { target: { value: '新标题' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalled())
    const [url, body] = apiClientMock.put.mock.calls[0]
    expect(url).toBe('/admin/fields/PRODUCT_EDITION/PRO_NO')
    expect(body).toEqual(expect.objectContaining({ field: expect.objectContaining({ label: '新标题' }) }))
  })

  it('新增态显示空表单且保存调用 POST 字段维护接口', async () => {
    renderPage('/admin/fields/PRODUCT_EDITION/new')
    await waitFor(() => expect(screen.getByText('新增字段 · 产品版次')).toBeInTheDocument())
    const keyInput = screen.getAllByText('字段名称')[0].closest('.col-md-4')!.querySelector('input') as HTMLInputElement
    fireEvent.change(keyInput, { target: { value: 'NEW_CODE' } })
    const labelInput = screen.getAllByText('字段标题')[0].closest('.col-md-4')!.querySelector('input') as HTMLInputElement
    fireEvent.change(labelInput, { target: { value: '新字段' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.post).toHaveBeenCalled())
    const [url, body] = apiClientMock.post.mock.calls[0]
    expect(url).toBe('/admin/fields')
    expect(body).toEqual(expect.objectContaining({ tableId: 'PRODUCT_EDITION', fieldId: 'NEW_CODE' }))
  })
})
