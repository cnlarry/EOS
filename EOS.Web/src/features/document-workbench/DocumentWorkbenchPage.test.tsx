import { renderWithProviders } from '../../test/renderWithProviders'
import { apiClientMock } from '../../test/apiMock'
import { firePointer, stubRect } from '../../test/pointer'
import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError } from '../../types/api'
import { ToastProvider } from '../../components/ui/Toast'
import { useAuth } from '../auth/authContext'
import { WORKBENCH_SPLIT_KEY } from '../../lib/storageKeys'
import { DocumentWorkbenchPage } from './DocumentWorkbenchPage'

vi.mock('../../services/api', async () => ({ apiClient: (await import('../../test/apiMock')).apiClientMock }))
vi.mock('../auth/authContext', () => ({ useAuth: vi.fn() }))

const definition = {
  moduleId: 1209,
  title: '产品版次',
  masterTable: 'PRODUCT_EDITION',
  masterFields: [
    { key: 'PRO_NO', label: '产品编号', dataType: 'nvarchar', width: 120, align: 'left', isPrimaryKey: true, isQueryable: true, headerAlign: 'center', format: null, browseUrl: null, browseModuleId: null, browseKeyFields: null },
    { key: 'EDITION', label: '版次', dataType: 'nvarchar', width: 80, align: 'center', isPrimaryKey: true, isQueryable: true, headerAlign: 'center', format: null, browseUrl: null, browseModuleId: null, browseKeyFields: null },
    { key: 'QTY', label: '数量', dataType: 'decimal', width: 100, align: 'right', isPrimaryKey: false, isQueryable: true, headerAlign: 'right', format: null, browseUrl: null, browseModuleId: null, browseKeyFields: null },
    { key: 'FLAG', label: '启用', dataType: 'bit', width: 60, align: 'center', isPrimaryKey: false, isQueryable: true, headerAlign: 'center', format: null, browseUrl: null, browseModuleId: null, browseKeyFields: null },
  ],
  detailFields: [
    { key: 'ITEM', label: '明细项', dataType: 'nvarchar', width: 100, align: 'left', isPrimaryKey: false, isQueryable: true, headerAlign: 'center', format: null, browseUrl: null, browseModuleId: null, browseKeyFields: null },
  ],
  detailTables: [
    {
      tableId: 'PRODUCT_DETAIL',
      displayTitle: '产品明细',
      fields: [
        { key: 'ITEM', label: '明细项', dataType: 'nvarchar', width: 100, align: 'left', isPrimaryKey: false, isQueryable: true, headerAlign: 'center', format: null, browseUrl: null, browseModuleId: null, browseKeyFields: null },
      ],
    },
  ],
  hasAdd: true,
  hasEdit: true,
  masterPkOrder: ['PRO_NO', 'EDITION'],
}

const pairedDefinition = {
  ...definition,
  masterFields: [
    { ...definition.masterFields[0], label: '产品编号', cellGroup: 'PRO', cellRole: 1 },
    { ...definition.masterFields[1], key: 'PRO_NAME', label: '产品名称', width: 200, isPrimaryKey: false, isQueryable: false, cellGroup: 'PRO', cellRole: 2 },
    ...definition.masterFields.slice(1),
  ],
}

const records = {
  items: [
    { PRO_NO: 'P1', EDITION: 'A', QTY: '10', FLAG: true },
    { PRO_NO: 'P2', EDITION: 'B', QTY: '20', FLAG: false },
  ],
  total: 2,
  page: 1,
  pageSize: 16,
}

const details = { items: [{ ITEM: 'X1' }], total: 1, page: 1, pageSize: 10 }

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = []
  callback: IntersectionObserverCallback

  constructor(callback: IntersectionObserverCallback) {
    this.callback = callback
    FakeIntersectionObserver.instances.push(this)
  }

  observe = vi.fn()
  unobserve = vi.fn()
  disconnect = vi.fn()

  trigger(entries: IntersectionObserverEntry[]) {
    this.callback(entries, this as unknown as IntersectionObserver)
  }
}

const columnEditor = {
  current: {
    master: [
      { key: 'PRO_NO', label: '产品编号', isVisible: true, order: 1 },
      { key: 'EDITION', label: '版次', isVisible: true, order: 2 },
      { key: 'QTY', label: '数量', isVisible: true, order: 3 },
    ],
    detail: [{ key: 'ITEM', label: '明细项', isVisible: true, order: 1 }],
    detailTables: [
      { tableId: 'PRODUCT_DETAIL', columns: [{ key: 'ITEM', label: '明细项', isVisible: true, order: 1 }] },
    ],
  },
  defaults: {
    master: [{ key: 'PRO_NO', label: '产品编号', isVisible: true, order: 1 }],
    detail: [],
    detailTables: [{ tableId: 'PRODUCT_DETAIL', columns: [] }],
  },
}

const detailFieldBase = definition.detailFields[0]
const multiDetailDefinition = {
  ...definition,
  detailTables: [
    { tableId: 'DETAIL_A', displayTitle: '甲明细', fields: [{ ...detailFieldBase, key: 'ITEM', label: '明细项' }] },
    {
      tableId: 'DETAIL_B',
      displayTitle: '乙明细',
      fields: [
        { ...detailFieldBase, key: 'SPEC', label: '规格' },
        { ...detailFieldBase, key: 'COLOR', label: '颜色' },
      ],
    },
  ],
}

const multiDetailColumnEditor = {
  current: {
    master: columnEditor.current.master,
    detail: [{ key: 'ITEM', label: '明细项', isVisible: true, order: 1 }],
    detailTables: [
      { tableId: 'DETAIL_A', columns: [{ key: 'ITEM', label: '明细项', isVisible: true, order: 1 }] },
      {
        tableId: 'DETAIL_B',
        columns: [
          { key: 'SPEC', label: '规格', isVisible: true, order: 1 },
          { key: 'COLOR', label: '颜色', isVisible: true, order: 2 },
        ],
      },
    ],
  },
  defaults: {
    master: columnEditor.defaults.master,
    detail: [],
    detailTables: [
      { tableId: 'DETAIL_A', columns: [] },
      { tableId: 'DETAIL_B', columns: [] },
    ],
  },
}

type RecordsMock = ((query: Record<string, string | undefined>) => unknown) | Record<string, unknown>

function installApiMocks(overrides: {
  records?: RecordsMock
  details?: unknown
  definition?: unknown | (() => unknown)
  columnEditor?: unknown
} = {}) {
  const recordData = overrides.records ?? records
  const detailData = overrides.details ?? details
  const definitionData = overrides.definition ?? definition
  const columnEditorData = overrides.columnEditor ?? columnEditor
  apiClientMock.get.mockImplementation(async (path: string, options?: { query?: Record<string, string | undefined> }) => {
    const p = String(path)
    if (p.endsWith('/definition')) return typeof definitionData === 'function' ? (definitionData as () => unknown)() : definitionData
    if (p.includes('/records')) return typeof recordData === 'function' ? recordData(options?.query ?? {}) : recordData
    if (p.includes('/details')) return detailData
    if (p.includes('/column-editor')) return columnEditorData
    if (p.includes('/lookups/')) return []
    if (p.includes('/groups/') && p.includes('/values')) return { values: ['NO', 'YES'] }
    if (p.includes('/groups')) return { groups: [{ groupId: 1, description: '结案', available: true }] }
    throw new Error(`unexpected GET ${p}`)
  })
  apiClientMock.post.mockImplementation(async (path: string) =>
    String(path).includes('/query')
      ? (typeof recordData === 'function' ? recordData({}) : recordData)
      : { key: [] },
  )
  apiClientMock.put.mockResolvedValue(undefined)
  apiClientMock.delete.mockResolvedValue(undefined)
  apiClientMock.postFile.mockResolvedValue(new Blob(['a,b']))
}

function renderPage(initialEntry = '/workbench/1209') {
  return renderWithProviders(
    <ToastProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Routes>
          <Route path="/dashboard" element={<div>DASHBOARD</div>} />
          <Route path="/workbench/:moduleId" element={<DocumentWorkbenchPage />} />
          <Route path="/admin/fields/:tableId/:fieldId" element={<div>FIELD_PAGE</div>} />
          <Route path="/workbench/:moduleId/new" element={<div>NEW_FORM</div>} />
          <Route path="/workbench/:moduleId/edit/*" element={<div>EDIT_FORM</div>} />
          <Route path="/workbench/:moduleId/view/*" element={<div>VIEW_FORM</div>} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  )
}

async function loaded() {
  await waitFor(() => expect(screen.queryByText('正在加载单据定义…')).not.toBeInTheDocument())
  await waitFor(() => expect(screen.queryByText('正在加载主表数据…')).not.toBeInTheDocument())
}

describe('DocumentWorkbenchPage', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.stubGlobal('IntersectionObserver', FakeIntersectionObserver)
    FakeIntersectionObserver.instances = []
    vi.mocked(useAuth).mockReturnValue({ bootstrap: null, loading: false, login: vi.fn(), logout: vi.fn(), hasPermission: () => true })
    installApiMocks()
    if (!('createObjectURL' in URL)) {
      Object.defineProperty(URL, 'createObjectURL', { writable: true, value: vi.fn(() => 'blob:mock') })
    }
    Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: vi.fn() })
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined)
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('定义加载中显示 LoadingState', () => {
    apiClientMock.get.mockReturnValue(new Promise(() => undefined))
    renderPage()
    expect(screen.getByText('正在加载单据定义…')).toBeInTheDocument()
  })

  it('定义加载失败显示错误并可重试', async () => {
    apiClientMock.get.mockRejectedValue(new ApiError(500, { code: 'X', message: 'boom' }))
    renderPage()
    await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '重新加载' })).toBeInTheDocument()
  })

  it('旧标签页指向不存在的模块（404）时给出迁移提示与返回首页', async () => {
    apiClientMock.get.mockRejectedValue(new ApiError(404, { code: 'NOT_FOUND', message: '模块不存在' }))
    renderPage()
    expect(await screen.findByText('无法打开该模块')).toBeInTheDocument()
    expect(screen.getByText(/旧标签页或旧链接/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回首页' }))
    expect(await screen.findByText('DASHBOARD')).toBeInTheDocument()
  })

  it('主表数据加载失败显示错误并可重试', async () => {
    apiClientMock.get.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith('/definition')) return definition
      throw new ApiError(503, { code: 'DOWN', message: '模拟服务暂时不可用，请清除关键词后重试。' })
    })
    renderPage()
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('模拟服务暂时不可用，请清除关键词后重试。'))
    const before = apiClientMock.get.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    await waitFor(() => expect(apiClientMock.get.mock.calls.length).toBeGreaterThan(before))
  })

  it('渲染主表行、布尔开关与空值', async () => {
    renderPage()
    await loaded()
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.getByText('P2')).toBeInTheDocument()
    expect(screen.getByText('10')).toBeInTheDocument()
    const bitSwitches = screen.getAllByRole('switch', { name: '启用' })
    expect(bitSwitches[0]).toBeChecked()
    expect(bitSwitches[0]).toBeDisabled()
    expect(bitSwitches[1]).not.toBeChecked()
  })

  it('批核/结案状态位显示语义状态徽标，BOOLEAN 字段渲染为只读开关', async () => {
    const statusField = { ...definition.masterFields[3], align: 'left', headerAlign: 'left' }
    installApiMocks({
      definition: {
        ...definition,
        masterFields: [
          ...definition.masterFields,
          { ...statusField, key: 'APPROVED', label: '批核状态', dataType: 'BOOLEAN' },
          { ...statusField, key: 'FINISHED', label: '结案状态', dataType: 'BOOLEAN' },
          { ...statusField, key: 'ENABLED', label: '是否启用', dataType: 'BOOLEAN' },
        ],
      },
      records: {
        items: [
          { PRO_NO: 'P1', EDITION: 'A', QTY: '10', FLAG: true, APPROVED: true, FINISHED: false, ENABLED: true },
          { PRO_NO: 'P2', EDITION: 'B', QTY: '20', FLAG: false, APPROVED: false, FINISHED: true, ENABLED: false },
        ],
        total: 2,
        page: 1,
        pageSize: 16,
      },
    })
    renderPage()
    await loaded()
    expect(screen.getByText('已批核')).toBeInTheDocument()
    expect(screen.getByText('未批核')).toBeInTheDocument()
    expect(screen.getByText('已结案')).toBeInTheDocument()
    expect(screen.getByText('未结案')).toBeInTheDocument()
    expect(screen.queryByText('是')).not.toBeInTheDocument()
    expect(screen.queryByText('否')).not.toBeInTheDocument()
    const enabledSwitches = screen.getAllByRole('switch', { name: '是否启用' })
    expect(enabledSwitches).toHaveLength(2)
    expect(enabledSwitches[0]).toBeChecked()
    expect(enabledSwitches[0]).toBeDisabled()
    expect(enabledSwitches[1]).not.toBeChecked()
  })

  it('点击主表行后加载并渲染明细', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getByText('P1'))
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/details',
      expect.objectContaining({ query: expect.objectContaining({ PRO_NO: 'P1', EDITION: 'A' }) }),
    ))
    await waitFor(() => expect(screen.getByText('X1')).toBeInTheDocument())
  })

  it('明细加载失败显示错误与重新加载', async () => {
    apiClientMock.get.mockImplementation(async (path: string) => {
      const p = String(path)
      if (p.endsWith('/definition')) return definition
      if (p.includes('/records')) return records
      if (p.includes('/details')) throw new ApiError(500, { code: 'X', message: '明细挂了' })
      throw new Error(`unexpected ${p}`)
    })
    renderPage()
    await loaded()
    fireEvent.click(screen.getByText('P1'))
    await waitFor(() => expect(screen.getByText('明细挂了')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '重新加载' })).toBeInTheDocument()
  })

  it('行选择后导出按钮变为“导出所选”并调用 export-selected', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getAllByLabelText('选择此行')[0])
    await waitFor(() => expect(screen.getByRole('button', { name: /导出所选 \(1\)/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /导出所选 \(1\)/ }))
    await waitFor(() => expect(apiClientMock.postFile).toHaveBeenCalledWith(
      '/document-workbench/1209/export-selected',
      { keys: [['P1', 'A']] },
      { query: { format: 'csv', columns: 'PRO_NO,EDITION,QTY,FLAG' } },
    ))
  })

  it('URL 携带分组参数时列表请求带 groupId/groupValue 并显示分组筛选', async () => {
    renderPage('/workbench/1209?groupId=1&groupValue=YES')
    await loaded()
    await waitFor(() => {
      const recordCall = apiClientMock.get.mock.calls.find(([path]) => String(path).includes('/records'))
      expect(recordCall?.[1]).toMatchObject({ query: { groupId: 1, groupValue: 'YES' } })
    })
    expect(screen.getByText('分组筛选：YES')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '清除分组' }))
    await waitFor(() => expect(screen.queryByText('分组筛选：YES')).not.toBeInTheDocument())
  })

  it('工具条分组下拉选择组值后应用筛选', async () => {
    renderPage()
    await loaded()
    fireEvent.click(await screen.findByRole('button', { name: '分组' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: '结案' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'NO' }))
    await waitFor(() => expect(screen.getByText('分组筛选：NO')).toBeInTheDocument())
    await waitFor(() => {
      const recordCalls = apiClientMock.get.mock.calls.filter(([path]) => String(path).includes('/records'))
      expect(recordCalls[recordCalls.length - 1]?.[1]).toMatchObject({ query: expect.objectContaining({ groupId: 1, groupValue: 'NO' }) })
    })
  })

  it('未选中行时导出当前查询（按钮文案随选中变化）', async () => {
    renderPage()
    await loaded()
    const exportBtn = screen.getByRole('button', { name: '导出当前查询' })
    expect(exportBtn).not.toBeDisabled()
    fireEvent.click(exportBtn)
    await waitFor(() => expect(apiClientMock.postFile).toHaveBeenCalledWith(
      '/document-workbench/1209/export',
      { conditions: [] },
      expect.anything(),
    ))
  })

  it('hasAdd 控制新增按钮（主操作样式、工具栏最右），点击后跳转新增页', async () => {
    installApiMocks({ definition: { ...definition, hasAdd: false } })
    const { unmount } = renderPage()
    await loaded()
    expect(screen.queryByRole('button', { name: '新增' })).not.toBeInTheDocument()
    unmount()
    installApiMocks()
    renderPage()
    await loaded()
    const addNew = screen.getByRole('button', { name: '新增' })
    expect(addNew).toHaveClass('erp-btn-primary')
    const toolbar = addNew.closest('[role="toolbar"]')!
    expect(toolbar.children[toolbar.children.length - 1]).toContainElement(addNew)
    fireEvent.click(addNew)
    expect(screen.getByText('NEW_FORM')).toBeInTheDocument()
  })

  it('列表不提供编辑按钮（收敛到浏览态）；双击主表行进入浏览态并携带导航上下文', async () => {
    renderPage()
    await loaded()
    // List toolbar convergence: document-level actions are not in the list
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '批核' })).not.toBeInTheDocument()
    // 双击主表行进入浏览态（明细行双击不进入由 ErpTable 仅主表接线保证）
    fireEvent.doubleClick(screen.getByText('P1'))
    expect(screen.getByText('VIEW_FORM')).toBeInTheDocument()
  })

  it('搜索关键字触发带 keyword 的记录查询', async () => {
    renderPage()
    await loaded()
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索' }), { target: { value: 'P1' } })
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/records',
      expect.objectContaining({ query: expect.objectContaining({ keyword: 'P1' }) }),
    ))
  })

  it('列表工具栏不提供通用查询与帮助入口（检索中心不是列表工具，帮助不占工具栏）', async () => {
    installApiMocks({ definition: { ...definition, searchMaster: true, searchDetail: true } })
    renderPage()
    await loaded()
    expect(screen.queryByRole('button', { name: '通用查询' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '帮助' })).not.toBeInTheDocument()
  })

  it('表头菜单升序触发服务端排序参数', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '表头操作产品编号' }))
    fireEvent.click(screen.getByRole('button', { name: '升序' }))
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/records',
      expect.objectContaining({ query: expect.objectContaining({ sortFields: 'PRO_NO', sortDirections: 'asc' }) }),
    ))
  })

  it('从列头/单元格设的筛选在高级查询弹窗里可见（角标与弹窗草稿同源）', async () => {
    const condition = { field: 'PRO_NO', operator: 'contains', value: 'P1', valueTo: '', logic: 'and' }
    renderPage(`/workbench/1209?q=${encodeURIComponent(JSON.stringify([condition]))}`)
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '高级查询 (1)' }))
    expect(screen.getByLabelText('条件1字段')).toHaveValue('PRO_NO')
    expect(screen.getByLabelText('条件1运算符')).toHaveValue('contains')
    expect(screen.getByLabelText('条件1值')).toHaveValue('P1')
  })

  it('高级查询应用条件后展示计数并走 POST 查询', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '高级查询' }))
    fireEvent.change(screen.getByLabelText('条件1字段'), { target: { value: 'PRO_NO' } })
    fireEvent.click(screen.getByRole('button', { name: '应用查询' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '高级查询 (1)' })).toBeInTheDocument())
    expect(apiClientMock.post).toHaveBeenCalledWith(
      '/document-workbench/1209/query?page=1&pageSize=50',
      { conditions: [expect.objectContaining({ field: 'PRO_NO' })] },
    )
    fireEvent.click(screen.getByRole('button', { name: '高级查询 (1)' }))
    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '高级查询' })).toBeInTheDocument())
  })

  it('选择列弹窗加载配置并保存列顺序', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '选择列' }))
    await waitFor(() => expect(screen.getByText('主表字段可选字段')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/columns',
      { master: ['PRO_NO', 'EDITION', 'QTY'], detail: ['ITEM'] },
    ))
  })

  it('子表拖拽列头保存子表顺序，主表顺序原样带上', async () => {
    const detailField = definition.detailTables[0].fields[0]
    installApiMocks({
      definition: {
        ...definition,
        detailFields: [
          { ...detailField, key: 'ITEM', label: '明细项' },
          { ...detailField, key: 'SPEC', label: '规格' },
          { ...detailField, key: 'QTY_D', label: '明细数量' },
        ],
        detailTables: [
          {
            ...definition.detailTables[0],
            fields: [
              { ...detailField, key: 'ITEM', label: '明细项' },
              { ...detailField, key: 'SPEC', label: '规格' },
              { ...detailField, key: 'QTY_D', label: '明细数量' },
            ],
          },
        ],
      },
    })
    renderPage()
    await loaded()
    const detailCard = document.querySelector('.erp-detail-card') as HTMLElement
    const itemTh = detailCard.querySelector('th[data-col-key="ITEM"]') as HTMLElement
    const specTh = detailCard.querySelector('th[data-col-key="SPEC"]') as HTMLElement
    stubRect(itemTh, 0, 100)
    stubRect(specTh, 100, 100)
    firePointer('pointerdown', specTh.querySelector('.erp-header-label')!, { clientX: 150, clientY: 12, button: 0 })
    firePointer('pointermove', window, { clientX: 40, clientY: 12 })
    firePointer('pointerup', window, { clientX: 40, clientY: 12 })
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/columns',
      { master: ['PRO_NO', 'EDITION', 'QTY', 'FLAG'], detail: ['SPEC', 'ITEM', 'QTY_D'] },
    ))
  })

  it('主表拖拽列头保存主表顺序，子表顺序原样带上', async () => {
    renderPage()
    await loaded()
    const region = document.querySelector('.erp-master-table-region') as HTMLElement
    const proNoTh = region.querySelector('th[data-col-key="PRO_NO"]') as HTMLElement
    const editionTh = region.querySelector('th[data-col-key="EDITION"]') as HTMLElement
    stubRect(proNoTh, 0, 100)
    stubRect(editionTh, 100, 100)
    firePointer('pointerdown', editionTh.querySelector('.erp-header-label')!, { clientX: 150, clientY: 12, button: 0 })
    firePointer('pointermove', window, { clientX: 40, clientY: 12 })
    firePointer('pointerup', window, { clientX: 40, clientY: 12 })
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/columns',
      { master: ['EDITION', 'PRO_NO', 'QTY', 'FLAG'], detail: ['ITEM'] },
    ))
  })

  it('拖拽落位先按新顺序渲染，不等保存返回', async () => {
    let resolvePut: (() => void) | undefined
    apiClientMock.put.mockImplementation(() => new Promise<void>((resolve) => { resolvePut = resolve }))
    renderPage()
    await loaded()
    const region = document.querySelector('.erp-master-table-region') as HTMLElement
    const proNoTh = region.querySelector('th[data-col-key="PRO_NO"]') as HTMLElement
    const editionTh = region.querySelector('th[data-col-key="EDITION"]') as HTMLElement
    stubRect(proNoTh, 0, 100)
    stubRect(editionTh, 100, 100)
    const headerKeys = () => [...region.querySelectorAll('thead th[data-col-key]')].map((th) => th.getAttribute('data-col-key'))

    firePointer('pointerdown', editionTh.querySelector('.erp-header-label')!, { clientX: 150, clientY: 12, button: 0 })
    firePointer('pointermove', window, { clientX: 40, clientY: 12 })
    firePointer('pointerup', window, { clientX: 40, clientY: 12 })
    // PUT 还悬着，表头已经按拖出来的顺序重排（乐观落位）
    await waitFor(() => expect(headerKeys()).toEqual(['select', 'EDITION', 'PRO_NO', 'QTY', 'FLAG']))
    await act(async () => { resolvePut?.() })
  })

  it('列顺序调整成功后可在提示里撤销，撤销落库并恢复原顺序', async () => {
    renderPage()
    await loaded()
    const region = document.querySelector('.erp-master-table-region') as HTMLElement
    const proNoTh = region.querySelector('th[data-col-key="PRO_NO"]') as HTMLElement
    const editionTh = region.querySelector('th[data-col-key="EDITION"]') as HTMLElement
    stubRect(proNoTh, 0, 100)
    stubRect(editionTh, 100, 100)
    const headerKeys = () => [...region.querySelectorAll('thead th[data-col-key]')].map((th) => th.getAttribute('data-col-key'))

    firePointer('pointerdown', editionTh.querySelector('.erp-header-label')!, { clientX: 150, clientY: 12, button: 0 })
    firePointer('pointermove', window, { clientX: 40, clientY: 12 })
    firePointer('pointerup', window, { clientX: 40, clientY: 12 })
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/columns',
      { master: ['EDITION', 'PRO_NO', 'QTY', 'FLAG'], detail: ['ITEM'] },
    ))
    expect(await screen.findByText('列顺序已调整')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenLastCalledWith(
      '/document-workbench/1209/columns',
      { master: ['PRO_NO', 'EDITION', 'QTY', 'FLAG'], detail: ['ITEM'] },
    ))
    await waitFor(() => expect(headerKeys()).toEqual(['select', 'PRO_NO', 'EDITION', 'QTY', 'FLAG']))
    expect(await screen.findByText('已撤销列顺序调整')).toBeInTheDocument()
  })

  it('列顺序保存失败时回滚并给出非阻塞重试，重试成功后恢复新顺序', async () => {
    let rejectFirst: ((error: unknown) => void) | undefined
    let attempts = 0
    apiClientMock.put.mockImplementation(() => {
      attempts += 1
      if (attempts === 1) return new Promise<void>((_, reject) => { rejectFirst = reject })
      return Promise.resolve(undefined)
    })
    renderPage()
    await loaded()
    const region = document.querySelector('.erp-master-table-region') as HTMLElement
    const proNoTh = region.querySelector('th[data-col-key="PRO_NO"]') as HTMLElement
    const editionTh = region.querySelector('th[data-col-key="EDITION"]') as HTMLElement
    stubRect(proNoTh, 0, 100)
    stubRect(editionTh, 100, 100)
    const headerKeys = () => [...region.querySelectorAll('thead th[data-col-key]')].map((th) => th.getAttribute('data-col-key'))

    firePointer('pointerdown', editionTh.querySelector('.erp-header-label')!, { clientX: 150, clientY: 12, button: 0 })
    firePointer('pointermove', window, { clientX: 40, clientY: 12 })
    firePointer('pointerup', window, { clientX: 40, clientY: 12 })
    await waitFor(() => expect(headerKeys()).toEqual(['select', 'EDITION', 'PRO_NO', 'QTY', 'FLAG']))
    await act(async () => { rejectFirst?.(new ApiError(500, { code: 'X', message: '保存挂了' })) })
    await waitFor(() => expect(headerKeys()).toEqual(['select', 'PRO_NO', 'EDITION', 'QTY', 'FLAG']))
    const failure = await screen.findByRole('alert')
    expect(failure).toHaveTextContent('列顺序未保存，已恢复原顺序')
    expect(failure).toHaveTextContent('保存挂了')

    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(attempts).toBe(2))
    await waitFor(() => expect(headerKeys()).toEqual(['select', 'EDITION', 'PRO_NO', 'QTY', 'FLAG']))
    expect(await screen.findByText('列顺序已调整')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('表头菜单「右移一列」走同一份列顺序保存，并立即换序', async () => {
    renderPage()
    await loaded()
    const region = document.querySelector('.erp-master-table-region') as HTMLElement
    fireEvent.click(screen.getByRole('button', { name: '表头操作产品编号' }))
    fireEvent.click(screen.getByRole('button', { name: '右移一列' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/columns',
      { master: ['EDITION', 'PRO_NO', 'QTY', 'FLAG'], detail: ['ITEM'] },
    ))
    expect([...region.querySelectorAll('thead th[data-col-key]')].map((th) => th.getAttribute('data-col-key')))
      .toEqual(['select', 'EDITION', 'PRO_NO', 'QTY', 'FLAG'])
  })

  it('显示列超过 30 列时不截断（第 31 列起仍渲染表头）', async () => {
    const wideFields = Array.from({ length: 35 }, (_, index) => ({
      key: `F${String(index + 1).padStart(2, '0')}`, label: `列${index + 1}`, dataType: 'nvarchar',
      width: 100, align: 'left', isPrimaryKey: false, isQueryable: true,
      headerAlign: 'center', format: null, browseUrl: null, browseModuleId: null, browseKeyFields: null,
    }))
    installApiMocks({ definition: { ...definition, masterFields: wideFields } })
    renderPage()
    await loaded()
    expect(screen.getByRole('button', { name: '表头操作列31' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '表头操作列35' })).toBeInTheDocument()
  })

  it('表头菜单跳转全尺寸字段设置页（带模块返回上下文）', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '表头操作产品编号' }))
    fireEvent.click(screen.getByRole('button', { name: '字段设置' }))
    await waitFor(() => expect(screen.getByText('FIELD_PAGE')).toBeInTheDocument())
  })

  it('单表模块默认每页 50 条（滚动加载块大小）且不提供每页条数选择', async () => {
    installApiMocks({ definition: { ...definition, detailTables: [] } })
    renderPage()
    await loaded()
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/records',
      expect.objectContaining({ query: expect.objectContaining({ pageSize: 50 }) }),
    ))
    expect(screen.queryByLabelText('每页数量')).not.toBeInTheDocument()
  })

  it('主子表模块默认每页 50 条', async () => {
    renderPage()
    await loaded()
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/records',
      expect.objectContaining({ query: expect.objectContaining({ pageSize: 50 }) }),
    ))
  })

  it('自适应列宽一次性批量写回主表全部可见字段与子表字段，不逐列保存', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '自适应列宽' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/column-widths',
      { master: { PRO_NO: 48, EDITION: 48, QTY: 48, FLAG: 48 }, detail: { ITEM: 48 } },
    ))
    expect(apiClientMock.put).not.toHaveBeenCalledWith(expect.stringContaining('/field-settings/'), expect.anything())
  })

  it('合并列列宽只取主字段宽度，不叠加从字段宽度', async () => {
    installApiMocks({ definition: pairedDefinition })
    renderPage()
    await loaded()
    const th = document.querySelector('th[data-col-key="PRO_NO"]') as HTMLElement
    expect(th).toHaveAttribute('data-col-min-width', '120')
  })

  it('合并列自适应后定义回读仍保持新宽度，不再被从字段默认宽度撑回', async () => {
    let current = JSON.parse(JSON.stringify(pairedDefinition))
    installApiMocks({ definition: () => current })
    apiClientMock.put.mockImplementation(async (path: string, body?: unknown) => {
      if (String(path) === '/document-workbench/1209/column-widths') {
        const master = (body as { master?: Record<string, number> })?.master ?? {}
        current = {
          ...current,
          masterFields: current.masterFields.map((field: { key: string; width: number }) =>
            field.key in master ? { ...field, width: master[field.key] } : field,
          ),
        }
      }
      return undefined
    })
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '自适应列宽' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/column-widths',
      expect.objectContaining({ master: expect.objectContaining({ PRO_NO: 48 }) }),
    ))
    const th = document.querySelector('th[data-col-key="PRO_NO"]') as HTMLElement
    const table = th.closest('table') as HTMLTableElement
    await waitFor(() => expect(th).toHaveAttribute('data-col-min-width', '48'))
    const col = table.querySelectorAll('colgroup col')[1] as HTMLTableColElement
    expect(col.style.width).toBe('48px')
  })

  it('不提供行高切换按钮', async () => {
    renderPage()
    await loaded()
    expect(screen.queryByRole('button', { name: '紧凑行高' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '标准行高' })).not.toBeInTheDocument()
  })

  it('URL 携带 page 参数时仍从第 1 页开始滚动加载', async () => {
    renderPage('/workbench/1209?page=2')
    await loaded()
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/records',
      expect.objectContaining({ query: expect.objectContaining({ page: 1 }) }),
    ))
  })

  it('主表滚动到底自动加载下一页并追加行', async () => {
    installApiMocks({
      records: (query) => {
        const page = Number(query.page ?? 1)
        return page === 1
          ? { items: [{ PRO_NO: 'P1', EDITION: 'A', QTY: '10', FLAG: true }], total: 60, page: 1, pageSize: 50 }
          : { items: [{ PRO_NO: 'P2', EDITION: 'B', QTY: '20', FLAG: false }], total: 60, page: 2, pageSize: 50 }
      },
    })
    renderPage()
    await loaded()
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.queryByText('P2')).not.toBeInTheDocument()
    expect(screen.getByText(/共 60 条，已加载 1 条/)).toBeInTheDocument()
    const observer = FakeIntersectionObserver.instances.at(-1)!
    act(() => observer.trigger([{ isIntersecting: true } as IntersectionObserverEntry]))
    await waitFor(() => expect(screen.getByText('P2')).toBeInTheDocument())
    expect(screen.getByText(/共 60 条，已加载 2 条/)).toBeInTheDocument()
    expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/records',
      expect.objectContaining({ query: expect.objectContaining({ page: 2 }) }),
    )
  })

  it('空数据时渲染空态而非错误', async () => {
    installApiMocks({ records: { items: [], total: 0, page: 1, pageSize: 16 } })
    renderPage()
    await loaded()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('暂无数据')).toBeInTheDocument()
    expect(screen.getByText('还没有产品版次记录，点击工具栏「新增」录入第一条。')).toBeInTheDocument()
  })

  it('有搜索条件且无结果时显示清除筛选入口', async () => {
    installApiMocks({ records: { items: [], total: 0, page: 1, pageSize: 16 } })
    renderPage()
    await loaded()
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '不存在' } })
    expect(await screen.findByText('未找到匹配记录')).toBeInTheDocument()
    expect(screen.getByText('没有找到与“不存在”匹配的产品版次记录，可尝试其它关键词或清除筛选。')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '清除筛选条件' }))
    await waitFor(() => expect(screen.getByText('暂无数据')).toBeInTheDocument())
  })

  it('无权限浏览链接时按纯文本渲染', async () => {
    const withBrowse = {
      ...definition,
      masterFields: definition.masterFields.map((field: { key: string }) => field.key === 'PRO_NO'
        ? { ...field, browseUrl: '/x', browseModuleId: 1305 }
        : field),
    }
    installApiMocks({ definition: withBrowse })
    vi.mocked(useAuth).mockReturnValue({ bootstrap: null, loading: false, login: vi.fn(), logout: vi.fn(), hasPermission: (permission: string) => !permission.includes('1305') })
    renderPage()
    await loaded()
    expect(screen.getByText('P1')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'P1' })).not.toBeInTheDocument()
  })

  it('有权限且键源列完整时渲染为目标记录浏览链接', async () => {
    const withBrowse = {
      ...definition,
      masterFields: definition.masterFields.map((field: { key: string }) => field.key === 'PRO_NO'
        ? { ...field, browseModuleId: 1305, browseKeyFields: ['PRO_NO'] }
        : field),
    }
    installApiMocks({ definition: withBrowse })
    renderPage()
    await loaded()
    const link = screen.getByRole('link', { name: 'P1' })
    // 链接只带 `from`（来源模块，仅用于目标页的"← 来源"提示）：返回统一回目标模块列表，
    // 不再携带 `back` 这类"来源页完整地址"参数（ADR-040 §2.4）
    const href = link.getAttribute('href') ?? ''
    expect(href).toBe('/workbench/1305/view/P1?from=1209')
    expect(href).not.toContain('back=')
  })

  it('有权限但无键源列时降级为目标模块列表链接', async () => {
    const withBrowse = {
      ...definition,
      masterFields: definition.masterFields.map((field: { key: string }) => field.key === 'PRO_NO'
        ? { ...field, browseModuleId: 1305, browseKeyFields: null }
        : field),
    }
    installApiMocks({ definition: withBrowse })
    renderPage()
    await loaded()
    expect(screen.getByRole('link', { name: 'P1' })).toHaveAttribute('href', '/workbench/1305')
  })

  it('hasEdit=false 时编辑按钮始终禁用', async () => {
    installApiMocks({ definition: { ...definition, hasEdit: false } })
    renderPage()
    await loaded()
    expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('P1'))
    await waitFor(() => expect(screen.queryByRole('button', { name: '编辑' })).not.toBeInTheDocument())
  })

  it('导出失败显示错误提示', async () => {
    apiClientMock.postFile.mockRejectedValue(new Error('网络断了'))
    renderPage()
    await loaded()
    fireEvent.click(screen.getAllByLabelText('选择此行')[0])
    await waitFor(() => expect(screen.getByRole('button', { name: /导出所选 \(1\)/ })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /导出所选 \(1\)/ }))
    expect(await screen.findByText('导出失败，请稍后重试。')).toBeInTheDocument()
  })

  it('刷新按钮触发主表与明细重新查询', async () => {
    renderPage()
    await loaded()
    fireEvent.click(screen.getByText('P1'))
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/details',
      expect.anything(),
    ))
    const before = apiClientMock.get.mock.calls.length
    fireEvent.click(screen.getByRole('button', { name: '刷新' }))
    await waitFor(() => expect(apiClientMock.get.mock.calls.length).toBeGreaterThan(before))
  })

  it('列表工具栏统一为图标 + 文字（统一按钮契约），新增靠主色区分', async () => {
    renderPage()
    await loaded()
    for (const name of ['刷新', '选择列', '自适应列宽', '高级查询']) {
      const button = screen.getByRole('button', { name })
      expect(button).toHaveClass('erp-btn', 'erp-btn-sm')
      expect(button).toHaveAttribute('title', name)
      expect(button.textContent?.trim()).toBe(name)
    }
    const addNew = screen.getByRole('button', { name: '新增' })
    expect(addNew).toHaveClass('erp-btn', 'erp-btn-primary', 'erp-btn-sm')
    expect(addNew.textContent?.trim()).toBe('新增')
  })

  it('单表模块（无子表）列表区使用全高自适应修饰类', async () => {
    installApiMocks({ definition: { ...definition, detailTables: [] } })
    const { container } = renderPage()
    await loaded()
    expect(container.querySelector('.erp-workbench-page')).toHaveClass('erp-workbench-single')
  })

  it('带子表模块不加全高自适应修饰类', async () => {
    const { container } = renderPage()
    await loaded()
    expect(container.querySelector('.erp-workbench-page')).not.toHaveClass('erp-workbench-single')
  })

  it('子表卡上方有高度分割条，已保存的比例应用到明细卡', async () => {
    localStorage.setItem(WORKBENCH_SPLIT_KEY, '0.42')
    renderPage()
    await loaded()
    expect(screen.getByRole('separator', { name: '调整主表与明细高度' })).toBeInTheDocument()
    const card = document.querySelector('.erp-detail-card') as HTMLElement
    expect(card.style.flexBasis).toBe('42%')
  })

  it('单表模块不渲染高度分割条', async () => {
    installApiMocks({ definition: { ...definition, detailTables: [] } })
    renderPage()
    await loaded()
    expect(screen.queryByRole('separator', { name: '调整主表与明细高度' })).not.toBeInTheDocument()
  })

  it('多明细表：切换页签按 tableId 查询明细，自适应列宽只写当前明细表', async () => {
    installApiMocks({ definition: multiDetailDefinition })
    renderPage()
    await loaded()
    fireEvent.click(screen.getByText('P1'))
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/details',
      expect.objectContaining({ query: expect.objectContaining({ tableId: 'DETAIL_A' }) }),
    ))
    fireEvent.click(screen.getByRole('tab', { name: '乙明细' }))
    await waitFor(() => expect(apiClientMock.get).toHaveBeenCalledWith(
      '/document-workbench/1209/details',
      expect.objectContaining({ query: expect.objectContaining({ tableId: 'DETAIL_B' }) }),
    ))
    fireEvent.click(screen.getByRole('button', { name: '自适应列宽' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/column-widths',
      {
        master: { PRO_NO: 48, EDITION: 48, QTY: 48, FLAG: 48 },
        detail: {},
        detailTables: { DETAIL_B: { SPEC: 48, COLOR: 48 } },
      },
    ))
  })

  it('多明细表：第二张明细表拖拽列头按表保存，首表顺序原样带上', async () => {
    installApiMocks({ definition: multiDetailDefinition })
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('tab', { name: '乙明细' }))
    const detailCard = document.querySelector('.erp-detail-card') as HTMLElement
    const specTh = detailCard.querySelector('th[data-col-key="SPEC"]') as HTMLElement
    const colorTh = detailCard.querySelector('th[data-col-key="COLOR"]') as HTMLElement
    stubRect(specTh, 0, 100)
    stubRect(colorTh, 100, 100)
    firePointer('pointerdown', colorTh.querySelector('.erp-header-label')!, { clientX: 150, clientY: 12, button: 0 })
    firePointer('pointermove', window, { clientX: 40, clientY: 12 })
    firePointer('pointerup', window, { clientX: 40, clientY: 12 })
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/columns',
      {
        master: ['PRO_NO', 'EDITION', 'QTY', 'FLAG'],
        detail: ['ITEM'],
        detailTables: [
          { tableId: 'DETAIL_A', fields: ['ITEM'] },
          { tableId: 'DETAIL_B', fields: ['COLOR', 'SPEC'] },
        ],
      },
    ))
  })

  it('多明细表：第二张明细表拖拽列宽按表写回个人列宽', async () => {
    installApiMocks({ definition: multiDetailDefinition })
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('tab', { name: '乙明细' }))
    const detailCard = document.querySelector('.erp-detail-card') as HTMLElement
    await waitFor(() => expect(detailCard.querySelector('th[data-col-key="SPEC"] .erp-col-resizer')).toBeTruthy())
    const resizer = detailCard.querySelector('th[data-col-key="SPEC"] .erp-col-resizer') as HTMLElement
    firePointer('pointerdown', resizer, { clientX: 10, clientY: 12 })
    firePointer('pointermove', resizer, { clientX: 40, clientY: 12 })
    firePointer('pointerup', resizer, { clientX: 40, clientY: 12 })
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/column-widths',
      expect.objectContaining({
        master: {},
        detail: {},
        detailTables: expect.objectContaining({ DETAIL_B: { SPEC: expect.any(Number) } }),
      }),
    ))
  })

  it('多明细表：选择列按表分组，保存按 detailTables 整组提交', async () => {
    installApiMocks({ definition: multiDetailDefinition, columnEditor: multiDetailColumnEditor })
    renderPage()
    await loaded()
    fireEvent.click(screen.getByRole('button', { name: '选择列' }))
    await waitFor(() => expect(screen.getByRole('tab', { name: '子表字段（DETAIL_A）' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('tab', { name: '子表字段（DETAIL_A）' }))
    expect(screen.getByLabelText('子表字段（DETAIL_A）已选字段')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('tab', { name: '子表字段（DETAIL_B）' }))
    expect(screen.getByLabelText('子表字段（DETAIL_B）已选字段')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/document-workbench/1209/columns',
      {
        master: ['PRO_NO', 'EDITION', 'QTY'],
        detail: ['ITEM'],
        detailTables: [
          { tableId: 'DETAIL_A', fields: ['ITEM'] },
          { tableId: 'DETAIL_B', fields: ['SPEC', 'COLOR'] },
        ],
      },
    ))
  })

})


