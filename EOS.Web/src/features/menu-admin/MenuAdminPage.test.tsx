import { renderWithProviders } from '../../test/renderWithProviders'
import { apiClientMock } from '../../test/apiMock'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MenuAdminPage, type MenuAdminModule } from './MenuAdminPage'

vi.mock('../../services/api', async () => ({ apiClient: (await import('../../test/apiMock')).apiClientMock }))

const moduleNode = (id: number, desc: string, parent: number | null): MenuAdminModule => ({
  M_IDX: id, M_ALIAS: null, M_DESC: desc, M_URL: null,
  DETAIL_NO_FIELDS: null, DETAIL_NO_SAVE: false, SEARCH_1: false, SEARCH_2: false, M_P_IDX: parent,
  SORT_IDX: 0, M_TAG: true, AUTO_APPROVE: false, IF_COPY: false, ERROR_NO_SAVE: false, SORT_FIELDS: null,
  MASTER_TABLE: null, FILTER: null, DETAIL_TABLE: null,
  NOT_BACK_FIELDS_M: null, NOT_BACK_FIELDS: null,
  FORM_TABS: null, FORM_COLUMNS: null,
  MODIFIED_BY: null, MODIFIED_TIME: null,
  M_ICON: null,
  Icon: null,
  APPROVE_ENABLED: false,
  UNIFIED_FORM_ENABLED: false,
  UNIFIED_FORM_EDIT_ENABLED: false,
  REMARK: null,
})

const modules = [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), moduleNode(110101, '公司基本资料', 1101)]
const twoRoots = [moduleNode(11, '基本参数', null), moduleNode(12, '产品管理', null), moduleNode(1101, '系统参数', 11)]
const twoLeafRoots = [moduleNode(11, '基本参数', null), moduleNode(12, '产品管理', null)]
const nestedModules = [
  moduleNode(11, '基本参数', null),
  moduleNode(12, '产品管理', null),
  moduleNode(1101, '系统参数', 11),
  moduleNode(110101, '公司基本资料', 1101),
]
const threeLeaves = [
  moduleNode(11, '基本参数', null),
  moduleNode(1101, '系统参数', 11),
  moduleNode(1102, '产品参数', 11),
  moduleNode(1103, '报表查询', 11),
]
const withTables: MenuAdminModule = { ...moduleNode(110101, '公司基本资料', 1101), MASTER_TABLE: 'COMPANY', DETAIL_TABLE: 'COMPANY_D' }

/** 行为配置的接口数据：一条效果动作 + 目录 + Schema（页签级用例共用）。 */
const businessConfig = {
  moduleId: 110101,
  actions: [
    {
      seq: 1,
      eventCode: 'APPROVE_EFFECT',
      effectKey: 'field-accumulate',
      effectName: '收料量回写采购单',
      enabled: true,
      failMode: 'BLOCK',
      ops: [],
    },
  ],
  validationRules: [],
}

const businessCatalog = {
  events: ['SAVE', 'APPROVE_EFFECT', 'MANUAL'],
  failModes: ['BLOCK', 'WARN'],
  effectKeys: ['field-accumulate'],
  opCodes: ['ACCUM'],
  sourceScopes: ['MASTER', 'DETAIL'],
  sourceAggregates: ['SUM'],
  validationStages: ['SAVE'],
  validationKeys: ['qty-not-exceed'],
  labels: {
    events: { SAVE: '保存后', APPROVE_EFFECT: '批核生效', MANUAL: '用户点击（自定义按钮）' },
    failModes: { BLOCK: '失败整链回滚' },
    effectKeys: { 'field-accumulate': '量额/日期累加回写' },
    opCodes: { ACCUM: '累加' },
    sourceScopes: { MASTER: '本单主表', DETAIL: '本单明细' },
    validationStages: { SAVE: '保存前' },
    validationKeys: { 'qty-not-exceed': '不超量' },
  },
  documentActions: [{ key: 'recalc-account', label: '重算账面数量', placement: 'detail' }],
}

/** 含表模块 + 行为配置的统一桩：extra 可先截获特定路径，capabilities 可换成本用例需要的能力。 */
function mockPageWithBusinessConfig(
  extra?: (path: string, config?: unknown) => unknown,
  capabilities: unknown = PAGE_CAPABILITIES,
) {
  mockPageGet(async (path: string, config?: unknown) => {
    const handled = extra?.(path, config)
    if (handled !== undefined) return handled
    if (path === '/admin/module-business-config/meta') return businessCatalog
    if (path === '/admin/module-business-config/110101') return businessConfig
    if (path === '/admin/module-business-config/110101/field-labels') return {}
    if (path === '/admin/module-business-config/schemas') {
      return { effects: [], reverseKinds: ['no-reverse'], reverseKindLabels: {}, validationParams: [] }
    }
    if (path.endsWith('/relations')) return []
    if (path === '/settings/system') return { groups: [] }
    return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), withTables] }
  }, capabilities)
}

/** 渲染页面并进入含表模块（默认打开「行为动作」页签；行为页签只在编辑态可开）。 */
/** 导航到 110101 公司基本资料并进入编辑态；给了页签名再切过去。
 *  行为页签已迁出本页（ADR-033），故默认停在「基础」页。 */
async function openModuleTab(tab?: string) {
  renderPage()
  await waitForMenuTree()
  fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
  fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
  fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
  enterEdit()
  if (tab) fireEvent.click(screen.getByRole('tab', { name: tab }))
}

/**
 * 页面首屏会读一次 230101 能力（决定是否渲染配置页签）。
 * 统一包一层：能力查询固定返回全权，其余请求交给用例自己的实现，
 * 这样各用例不必为它单独分支。
 */
const PAGE_CAPABILITIES = { canBrowse: true, canSetup: true, canModuleConfig: true }

function mockPageGet(handler: (path: string, config?: unknown) => unknown, capabilities: unknown = PAGE_CAPABILITIES) {
  apiClientMock.get.mockImplementation(async (path: string, config?: unknown) =>
    path === '/admin/menus/capabilities' ? capabilities : handler(path, config))
}

/** 同上，但非能力请求一律返回同一个值。 */
function mockPageGetValue(value: unknown) {
  mockPageGet(async () => value)
}

const tableChooserData = {
  columns: [
    { key: 'T_ID', label: '表名', dataType: 'nvarchar', format: null },
    { key: 'T_DESC', label: '描述', dataType: 'nvarchar', format: null },
    { key: 'T_KIND', label: '类型', dataType: 'nvarchar', format: null },
    { key: 'T_TYPE', label: '种类', dataType: 'nvarchar', format: null },
  ],
  rows: [{ T_ID: 'COMPANY', T_DESC: '公司基本资料', T_KIND: '', T_TYPE: '' }],
  total: 1,
}

function fieldChooserData(fieldRows: { F_ID: string; F_DESC: string; F_TYPE: string }[]) {
  return {
    columns: [
      { key: 'F_ID', label: '字段名', dataType: 'nvarchar', format: null },
      { key: 'F_DESC', label: '描述', dataType: 'nvarchar', format: null },
      { key: 'F_TYPE', label: '类型', dataType: 'nvarchar', format: null },
    ],
    rows: fieldRows.map(({ F_ID, F_DESC, F_TYPE }) => ({ F_ID, F_DESC, F_TYPE })),
    total: fieldRows.length,
  }
}

function renderPage() {
  return renderWithProviders(
      <MenuAdminPage />
)
}

/** 等待菜单树初始渲染（全量并发测试下放宽超时，避免首帧超时抖动）。 */
async function waitForMenuTree() {
  await waitFor(() => expect(screen.getByRole('button', { name: /基本参数/ })).toBeInTheDocument(), { timeout: 5000 })
}

/**
 * 进入编辑态：选中节点后右侧默认是**浏览态**（改名/启停/排序/移动都在左侧菜单上做，
 * 一选中就摆出可输入的表单容易被误改），改任何东西之前先点「编辑」。
 */
function enterEdit() {
  fireEvent.click(screen.getByRole('button', { name: '编辑' }))
}

describe('MenuAdminPage', () => {
  beforeEach(() => {
    mockPageGetValue({ total: modules.length, modules })
    apiClientMock.post.mockResolvedValue({ id: 999 })
    apiClientMock.put.mockResolvedValue(undefined)
    apiClientMock.delete.mockResolvedValue(undefined)
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('渲染菜单树并选中节点填充表单', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    expect(screen.getByText('已选择：基本参数（ID：11）')).toBeInTheDocument()
  })

  it('保存已有节点调用 PUT', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    enterEdit()
    fireEvent.change(screen.getByLabelText('菜单名称'), { target: { value: '基本参数-改' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/11',
      expect.objectContaining({ module: expect.objectContaining({ M_DESC: '基本参数-改' }) })))
  })

  it('基础页签的「备注」可编辑，并随保存载荷一起提交', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))

    // 备注是基础页签里的多行文本域（库列 MODULES.REMARK）：写"这个模块是干什么的"
    enterEdit()
    const remark = screen.getByLabelText('备注')
    expect(remark.tagName).toBe('TEXTAREA')
    fireEvent.change(remark, { target: { value: '系统级参数维护：单位/币种/编码规则等' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/11',
      expect.objectContaining({
        module: expect.objectContaining({ REMARK: '系统级参数维护：单位/币种/编码规则等' }),
      })))
  })

  it('保存已有节点后仍停留在该节点，表单不被清空', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    enterEdit()
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    // onSuccess 以「保存成功」提示收尾，此时草稿回填已完成
    await waitFor(() => expect(screen.getByText('菜单保存成功。')).toBeInTheDocument())
    expect(screen.getByText('已选择：基本参数（ID：11）')).toBeInTheDocument()
    expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数')
    expect(screen.queryByText(/请在左侧选择菜单节点/)).not.toBeInTheDocument()
  })

  it('按服务端状态显示模块发布徽标并在改动后转为未保存', async () => {
    mockPageGetValue({
      total: 1,
      modules: [{
        ...moduleNode(11, '基本参数', null),
        DIRTY_TAG: true,
        PUBLISH_VERSION: 3,
        PUBLISHED_AT: '2026-09-11T10:00:00',
      }],
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    expect(screen.getByText('已保存未发布')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('菜单名称'), { target: { value: '基本参数-改' } })
    expect(screen.getByText('已修改未保存')).toBeInTheDocument()
  })

  it('未改动且未置脏时显示当前发布版本', async () => {
    mockPageGetValue({
      total: 1,
      modules: [{ ...moduleNode(11, '基本参数', null), DIRTY_TAG: false, PUBLISH_VERSION: 7 }],
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    expect(screen.getByText('已发布 module-11-v7')).toBeInTheDocument()
  })

  it('发布返回"未写入"但无失败项时提示快照已是最新', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    apiClientMock.put.mockResolvedValue(11)
    apiClientMock.post.mockResolvedValue([
      {
        moduleId: 11, title: '基本参数', published: false, version: 5,
        definitionVersion: 'module-11-v5', passed: true, checks: [], error: null,
      },
    ])
    fireEvent.click(screen.getByRole('button', { name: '发布' }))

    expect(await screen.findByText(/快照已是最新，无需重发布/)).toBeInTheDocument()
    expect(screen.queryByText(/发布未通过校验/)).not.toBeInTheDocument()
  })

  it('发布返回未通过项时逐条列出校验失败原因', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    apiClientMock.put.mockResolvedValue(11)
    apiClientMock.post.mockResolvedValue([
      {
        moduleId: 11, title: '基本参数', published: false, version: 4,
        definitionVersion: 'module-11-v4', passed: false,
        checks: [{ code: 'master_pk_exists', passed: false, message: '主表缺少主键。', severity: 'error' }],
        error: null,
      },
    ])
    fireEvent.click(screen.getByRole('button', { name: '发布' }))

    expect(await screen.findByText(/发布未通过校验/)).toBeInTheDocument()
    expect(screen.getByText('主表缺少主键。')).toBeInTheDocument()
  })

  it('版本历史弹窗展示该模块的历史发布版本', async () => {
    mockPageGet(async (path: string) => {
      if (path.endsWith('/versions')) {
        return [
          { version: 2, definitionVersion: 'module-11-v2', publishedBy: 'SYSTEM', publishedAt: '2026-09-11T09:00:00', validationStatus: 'PASS', isCurrent: true },
          { version: 1, definitionVersion: 'module-11-v1', publishedBy: 'SYSTEM', publishedAt: '2026-09-10T09:00:00', validationStatus: 'PASS', isCurrent: false },
        ]
      }
      return { total: 1, modules: [moduleNode(11, '基本参数', null)] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '版本历史' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '版本历史' }))

    expect(await screen.findByText('module-11-v2')).toBeInTheDocument()
    expect(screen.getByText('module-11-v1')).toBeInTheDocument()
    expect(screen.getByText('是')).toBeInTheDocument()
  })

  it('新增根节点调用 POST', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByRole('button', { name: '新增根节点' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '新增根节点' }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue(''))
    fireEvent.change(screen.getByLabelText('菜单名称'), { target: { value: '新菜单' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.post).toHaveBeenCalledWith('/admin/menus',
      expect.objectContaining({ module: expect.objectContaining({ M_IDX: 0, M_DESC: '新菜单' }) })))
  })

  it('新增根节点保存后选中服务端返回的新编号', async () => {
    let posted = false
    mockPageGet(async () => {
      if (!posted) return { total: 1, modules: [moduleNode(11, '基本参数', null)] }
      return { total: 2, modules: [moduleNode(11, '基本参数', null), moduleNode(999, '新菜单', null)] }
    })
    apiClientMock.post.mockImplementation(async (path: string) => {
      if (path === '/admin/menus') {
        posted = true
        return { id: 999 }
      }
      throw new Error(`unexpected POST ${path}`)
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: '新增根节点' }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue(''))
    fireEvent.change(screen.getByLabelText('菜单名称'), { target: { value: '新菜单' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(screen.getByText('已选择：新菜单（ID：999）')).toBeInTheDocument())
  })

  it('默认查询列弹窗加载并保存主表默认列', async () => {
    mockPageGet(async (path: string) => {
      if (path.includes('/default-columns')) {
        return {
          table: 'COMPANY', tableKind: 'master',
          fields: [
            { key: 'C_ID', label: '公司编号', isSelected: true, order: 1 },
            { key: 'C_NAME', label: '公司名称', isSelected: false, order: 2 },
            { key: 'ADDR', label: '地址', isSelected: true, order: 3 },
          ],
        }
      }
      return { total: modules.length, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), withTables] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '默认列' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: '默认列' }))
    await waitFor(() => expect(screen.getByText('主表默认查询列')).toBeInTheDocument())
    // 等弹窗把默认勾选字段同步进“已选字段”后再保存，避免时序抖动导致空选择提交
    await waitFor(() => {
      const selectedBox = screen.getByRole('listbox', { name: '主表字段已选字段' })
      expect(within(selectedBox).getAllByRole('option').map((option) => option.getAttribute('data-column-key')))
        .toEqual(expect.arrayContaining(['C_ID', 'ADDR']))
    })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    // 默认查询列不再即时落库，随模块「保存」在同一事务内提交
    expect(apiClientMock.put).not.toHaveBeenCalledWith('/admin/menus/110101/default-columns', expect.anything())
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/admin/menus/110101',
      expect.objectContaining({
        module: expect.objectContaining({ M_IDX: 110101 }),
        defaultColumns: [{ table: 'master', fieldIds: ['C_ID', 'ADDR'] }],
      }),
    ))
  })

  it('渲染同级排序按钮：最前/前一步/后一步/最后', async () => {
    mockPageGetValue({ total: twoRoots.length, modules: twoRoots })
    renderPage()
    await waitForMenuTree()
    for (const name of ['最前', '前一步', '后一步', '最后']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
  })

  it('展开/折叠全部为单一切换按钮：随树状态切换文案', async () => {
    renderPage()
    await waitForMenuTree()
    // 初始全部折叠：子节点不可见，按钮显示展开全部
    expect(screen.queryByRole('button', { name: /系统参数/ })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '展开全部' }))
    await waitFor(() => expect(screen.getByRole('button', { name: /系统参数/ })).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /公司基本资料/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '折叠全部' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '折叠全部' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: /系统参数/ })).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: '展开全部' })).toBeInTheDocument()
  })

  it('排序按钮调用 PUT /sort 并按动作移动同级节点', async () => {
    const state = twoRoots.map((module) => ({ ...module }))
    const parentKeyOf = (module: MenuAdminModule) => (module.M_P_IDX != null && module.M_P_IDX > 0 ? module.M_P_IDX : 0)
    const applySort = (id: number, action: string) => {
      const target = state.find((module) => module.M_IDX === id)!
      const siblings = state
        .filter((module) => parentKeyOf(module) === parentKeyOf(target))
        .sort((a, b) => a.SORT_IDX - b.SORT_IDX || a.M_IDX - b.M_IDX)
      const ids = siblings.map((module) => module.M_IDX)
      const index = ids.indexOf(id)
      ids.splice(index, 1)
      const targetIndex = action === 'top' ? 0 : action === 'up' ? index - 1 : action === 'down' ? index + 1 : ids.length
      ids.splice(targetIndex, 0, id)
      ids.forEach((siblingId, position) => {
        const module = state.find((item) => item.M_IDX === siblingId)!
        module.SORT_IDX = (position + 1) * 10
      })
    }
    apiClientMock.get.mockImplementation(async () => ({ total: state.length, modules: state.map((module) => ({ ...module })) }))
    apiClientMock.put.mockImplementation(async (path: string, body?: { action?: string }) => {
      const match = /\/admin\/menus\/(\d+)\/sort$/.exec(path)
      if (match && body?.action) applySort(Number(match[1]), body.action)
      return undefined
    })
    vi.spyOn(window, 'confirm').mockImplementation(() => true)
    renderPage()
    await waitForMenuTree()

    // 选中第二个根节点后向上移动一位
    fireEvent.click(screen.getByRole('button', { name: /产品管理/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('产品管理'))
    const upButton = screen.getByRole('button', { name: '前一步' }) as HTMLButtonElement
    fireEvent.click(upButton)
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/12/sort', { action: 'up' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '最后' })).toBeEnabled())

    // 移到同级最后
    fireEvent.click(screen.getByRole('button', { name: '最后' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/12/sort', { action: 'bottom' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '最前' })).toBeEnabled())

    // 移到同级最前
    fireEvent.click(screen.getByRole('button', { name: '最前' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/12/sort', { action: 'top' }))
  })

  it('排序按钮在边界自动禁用：首节点不可上移，末节点不可下移', async () => {
    mockPageGetValue({ total: twoRoots.length, modules: twoRoots })
    renderPage()
    await waitForMenuTree()

    // 未选中节点时全部禁用
    expect(screen.getByRole('button', { name: '最前' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '前一步' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '后一步' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '最后' })).toBeDisabled()

    // 首节点：最前/前一步禁用，后一步/最后可用
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '最前' })).toBeDisabled())
    expect(screen.getByRole('button', { name: '前一步' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '后一步' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '最后' })).toBeEnabled()

    // 末节点：后一步/最后禁用，最前/前一步可用
    fireEvent.click(screen.getByRole('button', { name: /产品管理/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: '最前' })).toBeEnabled())
    expect(screen.getByRole('button', { name: '前一步' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '后一步' })).toBeDisabled()
    expect(screen.getByRole('button', { name: '最后' })).toBeDisabled()
  })

  it('拖拽模块到同级节点前：调用 PUT /move 同级重排', async () => {
    mockPageGetValue({ total: twoRoots.length, modules: twoRoots.map((module) => ({ ...module })) })
    renderPage()
    await waitForMenuTree()

    const dragNode = screen.getByText('产品管理').closest('.erp-menu-node') as HTMLElement
    const targetNode = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    vi.spyOn(targetNode, 'getBoundingClientRect').mockReturnValue(rect(100))
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' }

    fireEvent.dragStart(dragNode, { dataTransfer })
    fireEvent(targetNode, new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 10 }))
    fireEvent(targetNode, new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 10 }))

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/12/move', { parentId: null, beforeId: 11 }))
  })

  it('拖拽模块放入其它节点内：调用 PUT /move 跨父级移动', async () => {
    mockPageGetValue({ total: nestedModules.length, modules: nestedModules.map((module) => ({ ...module })) })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /系统参数/ })).toBeInTheDocument())

    const dragNode = screen.getByText('产品管理').closest('.erp-menu-node') as HTMLElement
    const targetNode = screen.getByText('系统参数').closest('.erp-menu-node') as HTMLElement
    vi.spyOn(targetNode, 'getBoundingClientRect').mockReturnValue(rect(100))
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' }

    fireEvent.dragStart(dragNode, { dataTransfer })
    fireEvent(targetNode, new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 50 }))
    fireEvent(targetNode, new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 50 }))

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/12/move', { parentId: 1101, beforeId: null }))
  })

  it('拖到叶子行中间=插入到该行之前（不会误拖入叶子）', async () => {
    mockPageGetValue({ total: twoLeafRoots.length, modules: twoLeafRoots.map((module) => ({ ...module })) })
    renderPage()
    await waitForMenuTree()

    // 基本参数（11）是叶子；把产品管理（12）拖到其中间 → 视为插到 11 之前（同级排序），而非拖入
    const dragNode = screen.getByText('产品管理').closest('.erp-menu-node') as HTMLElement
    const targetNode = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    vi.spyOn(targetNode, 'getBoundingClientRect').mockReturnValue(rect(100))
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' }

    fireEvent.dragStart(dragNode, { dataTransfer })
    fireEvent(targetNode, new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 50 }))
    fireEvent(targetNode, new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 50 }))

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/12/move', { parentId: null, beforeId: 11 }))
  })

  it('拖到上一行中间即可上移一位（回归：此前被解析成 after 自身而成为无操作）', async () => {
    mockPageGetValue({ total: threeLeaves.length, modules: threeLeaves.map((module) => ({ ...module })) })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /系统参数/ })).toBeInTheDocument())

    // 报表查询（1103）拖到产品参数（1102）中间 → 插到 1102 之前，即 1103 上移一位
    const dragNode = screen.getByText('报表查询').closest('.erp-menu-node') as HTMLElement
    const targetNode = screen.getByText('产品参数').closest('.erp-menu-node') as HTMLElement
    vi.spyOn(targetNode, 'getBoundingClientRect').mockReturnValue(rect(100))
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' }

    fireEvent.dragStart(dragNode, { dataTransfer })
    fireEvent(targetNode, new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 50 }))
    fireEvent(targetNode, new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 50 }))

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith('/admin/menus/1103/move', { parentId: 11, beforeId: 1102 }))
  })

  it('拖到上一行下缘（after 自身）视为原位，不发起移动请求', async () => {
    mockPageGetValue({ total: threeLeaves.length, modules: threeLeaves.map((module) => ({ ...module })) })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /系统参数/ })).toBeInTheDocument())

    // 报表查询（1103）拖到产品参数（1102）下缘 → after 1102 的下一个是 1103 自身 → 无操作
    const dragNode = screen.getByText('报表查询').closest('.erp-menu-node') as HTMLElement
    const targetNode = screen.getByText('产品参数').closest('.erp-menu-node') as HTMLElement
    vi.spyOn(targetNode, 'getBoundingClientRect').mockReturnValue(rect(100))
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' }

    fireEvent.dragStart(dragNode, { dataTransfer })
    fireEvent(targetNode, new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 90 }))
    fireEvent(targetNode, new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 90 }))
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(apiClientMock.put).not.toHaveBeenCalledWith(expect.stringContaining('/move'))
  })

  it('不能拖拽到自身子孙节点（防止循环引用）', async () => {
    mockPageGetValue({ total: twoRoots.length, modules: twoRoots.map((module) => ({ ...module })) })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /系统参数/ })).toBeInTheDocument())

    const dragNode = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    const targetNode = screen.getByText('系统参数').closest('.erp-menu-node') as HTMLElement
    vi.spyOn(targetNode, 'getBoundingClientRect').mockReturnValue(rect(100))
    const dataTransfer = { setData: vi.fn(), effectAllowed: '' }

    fireEvent.dragStart(dragNode, { dataTransfer })
    fireEvent(targetNode, new MouseEvent('dragover', { bubbles: true, cancelable: true, clientY: 50 }))
    fireEvent(targetNode, new MouseEvent('drop', { bubbles: true, cancelable: true, clientY: 50 }))
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(apiClientMock.put).not.toHaveBeenCalledWith(expect.stringContaining('/move'))
  })

  it('表单不再展示编号/排序号/上级菜单/启用与删除按钮', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))
    expect(screen.queryByLabelText('菜单编号')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('排序号')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('上级菜单')).not.toBeInTheDocument()
    expect(screen.queryByLabelText('启用')).not.toBeInTheDocument()
    expect(screen.queryByText('菜单图标')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '删除' })).not.toBeInTheDocument()
  })

  it('一级菜单右键菜单提供重命名/启停/添加子节点/更换图标/删除', async () => {
    renderPage()
    await waitForMenuTree()
    const row = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 })
    expect(screen.getByRole('menuitem', { name: '重命名' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '停用' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '添加子节点' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '更换图标' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '删除' })).toBeInTheDocument()
  })

  it('非一级菜单右键菜单不显示更换图标', async () => {
    mockPageGetValue({ total: nestedModules.length, modules: nestedModules.map((module) => ({ ...module })) })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByRole('button', { name: /系统参数/ })).toBeInTheDocument())
    const row = screen.getByText('系统参数').closest('.erp-menu-node') as HTMLElement
    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 })
    expect(screen.queryByRole('menuitem', { name: '更换图标' })).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: '重命名' })).toBeInTheDocument()
  })

  it('右键重命名以内联输入保存', async () => {
    const dispatchSpy = vi.spyOn(window, 'dispatchEvent')
    renderPage()
    await waitForMenuTree()
    const row = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 })
    fireEvent.click(screen.getByRole('menuitem', { name: '重命名' }))

    const renameInput = document.querySelector('.erp-menu-rename-input') as HTMLInputElement
    expect(renameInput).toBeInTheDocument()
    fireEvent.change(renameInput, { target: { value: '基本参数-新名' } })
    fireEvent.keyDown(renameInput, { key: 'Enter' })

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/admin/menus/11/rename',
      { description: '基本参数-新名' },
    ))
    expect(dispatchSpy.mock.calls.some(([event]) => (event as Event).type === 'eos:menu-changed')).toBe(true)
  })

  it('右键停用/启用切换 M_TAG', async () => {
    renderPage()
    await waitForMenuTree()
    const row = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 })
    fireEvent.click(screen.getByRole('menuitem', { name: '停用' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/admin/menus/11/enabled',
      { enabled: false },
    ))
  })

  it('停用节点在左侧树上有停用标记', async () => {
    mockPageGetValue({
      total: 1,
      modules: [{ ...moduleNode(11, '基本参数', null), M_TAG: false }],
    })
    renderPage()
    await waitForMenuTree()
    expect(screen.getByText('停用')).toBeInTheDocument()
  })

  it('右键删除经确认后调用 DELETE', async () => {
    vi.spyOn(window, 'confirm').mockImplementation(() => true)
    renderPage()
    await waitForMenuTree()
    const row = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 })
    fireEvent.click(screen.getByRole('menuitem', { name: '删除' }))
    await waitFor(() => expect(apiClientMock.delete).toHaveBeenCalledWith('/admin/menus/11'))
  })

  it('右键「更换图标」选择后保存到一级菜单', async () => {
    renderPage()
    await waitForMenuTree()
    const row = screen.getByText('基本参数').closest('.erp-menu-node') as HTMLElement
    fireEvent.contextMenu(row, { clientX: 120, clientY: 80 })
    fireEvent.click(screen.getByRole('menuitem', { name: '更换图标' }))
    await waitFor(() => expect(screen.getByTitle('product')).toBeInTheDocument())
    fireEvent.click(screen.getByTitle('product'))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledWith(
      '/admin/menus/11',
      expect.objectContaining({ module: expect.objectContaining({ M_ICON: 'product' }) }),
    ))
  })

  it('表选择器选择操作主表并回填', async () => {
    mockPageGetValue({ total: modules.length, modules })
    apiClientMock.post.mockImplementation(async (path: string) => {
      if (path === '/chooser/query') return tableChooserData
      throw new Error(`unexpected POST ${path}`)
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '选择操作主表' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '选择操作主表' }))
    await waitFor(() => expect(screen.getByText('公司基本资料')).toBeInTheDocument())
    fireEvent.click(screen.getByText('公司基本资料'))
    fireEvent.click(screen.getByRole('button', { name: '确认' }))
    await waitFor(() => expect(screen.getByLabelText('操作主表名')).toHaveValue('COMPANY'))
  })

  it('排序字段选择器：多选并设置升降序后回填', async () => {
    const fieldRows = [
      { F_ID: 'C_ID', F_DESC: '公司编号', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
      { F_ID: 'C_NAME', F_DESC: '公司名称', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
    ]
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) return fieldRows
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), withTables] }
    })
    apiClientMock.post.mockImplementation(async (path: string) => {
      if (path === '/chooser/query') return fieldChooserData(fieldRows)
      throw new Error(`unexpected POST ${path}`)
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '默认列' })).toBeEnabled())

    fireEvent.click(screen.getByTitle('选择排序字段'))
    await waitFor(() => expect(screen.getByLabelText('选择字段 C_ID')).toBeInTheDocument())
    fireEvent.click(screen.getByLabelText('选择字段 C_ID'))
    fireEvent.click(screen.getAllByRole('button', { name: '升序' })[0])
    fireEvent.click(screen.getByRole('button', { name: '确认' }))
    await waitFor(() => expect(screen.getByLabelText('排序字段')).toHaveValue('C_ID DESC'))
  })

  it('新增明细必需字段选择器：多选后按分号回填', async () => {
    const fieldRows = [
      { F_ID: 'C_ID', F_DESC: '公司编号', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
      { F_ID: 'C_NAME', F_DESC: '公司名称', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
    ]
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) return fieldRows
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), withTables] }
    })
    apiClientMock.post.mockImplementation(async (path: string) => {
      if (path === '/chooser/query') return fieldChooserData(fieldRows)
      throw new Error(`unexpected POST ${path}`)
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '子表' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '默认列' })).toBeEnabled())

    fireEvent.click(screen.getByTitle('选择新增明细必需字段'))
    await waitFor(() => expect(screen.getByLabelText('选择字段 C_ID')).toBeInTheDocument())
    fireEvent.click(screen.getByLabelText('选择字段 C_ID'))
    fireEvent.click(screen.getByLabelText('选择字段 C_NAME'))
    fireEvent.click(screen.getByRole('button', { name: '确认' }))
    await waitFor(() => expect(screen.getByLabelText('新增明细时必需字段')).toHaveValue('C_ID;C_NAME'))
  })

  it('主表过滤条件构建器：添加条件后回填谓词', async () => {
    const fieldRows = [
      { F_ID: 'C_ID', F_DESC: '公司编号', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
    ]
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) return fieldRows
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), withTables] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByRole('button', { name: '默认列' })).toBeEnabled())

    fireEvent.click(screen.getByTitle('构建主表过滤条件'))
    await waitFor(() => expect(screen.getByRole('button', { name: '添加条件' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '添加条件' }))
    const [fieldSelect, opSelect] = screen.getAllByRole('combobox')
    fireEvent.change(fieldSelect, { target: { value: 'C_ID' } })
    fireEvent.change(opSelect, { target: { value: '=' } })
    fireEvent.change(screen.getByPlaceholderText('值'), { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    await waitFor(() => expect(screen.getByLabelText('主表过滤条件')).toHaveValue('(C_ID = 1)'))
  })

  it('编辑表单按页签分组：基础/主表/子表（分组与表单呈现都不在这里）', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))

    expect(screen.getByRole('tab', { name: '基础' })).toHaveAttribute('aria-selected', 'true')
    // 路由只剩一个承载页输入：新增/修改/帮助三个旧 URL 输入已随迁移 321 退场
    expect(screen.getByLabelText('页面链接（承载页）')).toBeInTheDocument()
    expect(screen.queryByLabelText('新增URL地址')).toBeNull()
    expect(screen.queryByLabelText('修改URL地址')).toBeNull()
    expect(screen.queryByLabelText('帮助文件URL地址')).toBeNull()

    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    expect(screen.getByLabelText('操作主表名')).toBeInTheDocument()
    expect(screen.getByLabelText('主表过滤条件')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('tab', { name: '子表' }))
    expect(screen.getByLabelText('操作副表名')).toBeInTheDocument()
    expect(screen.getByLabelText('新增明细时必需字段')).toBeInTheDocument()

    // 「分组」页签已迁走：列表分组是 MODULE_GROUPS 的配置面（230102 模块分组），随模块保存即发布，
    // 不再占模块管理的一个页签，模块记录上也没有那 15 个字段。
    expect(screen.queryByRole('tab', { name: '分组' })).toBeNull()
    expect(screen.queryByLabelText('表达式1（如 TABLE.COL、CASE 或日期函数）')).toBeNull()

    // 「统一表单」页签已删（2026-10-06）：表单呈现（打开方式 / 弹窗宽高 / 一行几列）只在表单设计器里配，
    // 模块管理既不显示也不写它——连只读摘要与设计器入口按钮都不再占一个页签。
    // 同时确认三处更早退役的旧字段没有借尸还魂：页签定义 / 每行对数 / 内置动作（受控注册码）。
    expect(screen.queryByRole('tab', { name: '统一表单' })).toBeNull()
    expect(screen.queryByLabelText('页签定义（FORM_TABS）')).toBeNull()
    expect(screen.queryByLabelText('每行对数（FORM_COLUMNS）')).toBeNull()
    expect(screen.queryByLabelText('内置动作（受控注册码）')).toBeNull()
    expect(screen.queryByLabelText('打开方式')).toBeNull()
    expect(screen.queryByLabelText('弹窗宽度（px）')).toBeNull()
    expect(screen.queryByLabelText('表单布局列数')).toBeNull()
    expect(screen.queryByRole('button', { name: '打开表单设计器' })).toBeNull()
  })

  it('选中节点默认为浏览态：表单只读且没有保存钮，点「编辑」后才可输入', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))

    expect(screen.getByLabelText('菜单名称')).toHaveAttribute('readonly')
    expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '保存' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '取消' })).not.toBeInTheDocument()

    enterEdit()
    expect(screen.getByLabelText('菜单名称')).not.toHaveAttribute('readonly')
    expect(screen.getByRole('button', { name: '保存' })).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('菜单名称'), { target: { value: '基本参数-改' } })
    expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数-改')
  })

  it('目录节点：只出现基础/主表/子表页签，没有行为页签与版本历史（发布快照不存在）', async () => {
    mockPageGetValue({
      total: 1,
      modules: [{ ...moduleNode(11, '基本参数', null), NODE_KIND: 'DIRECTORY' }],
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))

    // 形态只在页签面上体现：目录节点右侧只剩它真正用得上的三个
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['基础', '主表', '子表'])
    expect(screen.queryByRole('tab', { name: '行为动作' })).toBeNull()
    expect(screen.queryByRole('button', { name: /版本历史/ })).toBeNull()
  })

  it('自定义承载页：主表只读、无行为页签，发布与默认列入口不出现', async () => {
    mockPageGetValue({
      total: 2,
      modules: [
        moduleNode(11, '基本参数', null),
        {
          ...moduleNode(2306, '用户权限设定', null),
          NODE_KIND: 'CUSTOMPAGE',
          M_URL: '/admin/users',
          MASTER_TABLE: 'SYS_USER_ACCOUNT',
        },
      ],
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /用户权限设定/ }))
    await waitFor(() => expect(screen.getByLabelText('页面链接（承载页）')).toHaveValue('/admin/users'))

    expect(screen.queryByRole('tab', { name: '行为动作' })).toBeNull()
    expect(screen.queryByRole('button', { name: '发布' })).toBeNull()
    expect(screen.queryByRole('button', { name: /版本历史/ })).toBeNull()

    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    // 数据源锚点由开发团队定义：只读，且没有选择/清除/默认列入口
    expect(screen.getByLabelText('数据源主表名')).toHaveValue('SYS_USER_ACCOUNT')
    expect(screen.getByLabelText('数据源主表名')).toHaveAttribute('readonly')
    expect(screen.queryByRole('button', { name: '选择操作主表' })).toBeNull()
    expect(screen.queryByRole('button', { name: '默认列' })).toBeNull()
    // 数据范围仍可改（受控：只能经构建器写、不能手输）——报表与选择器实时读它，不经快照
    expect(screen.getByLabelText('数据源过滤条件')).toHaveAttribute('readonly')
    expect(screen.getByTitle('构建主表过滤条件')).toBeEnabled()
    expect(screen.queryByRole('button', { name: '清除主表过滤条件' })).toBeNull()
    // 单据行为只属于统一工作台：这些开关在自定义承载页上不出现
    expect(screen.queryByRole('checkbox', { name: '自动批核' })).toBeNull()
    // 但通用查询留着：搜索中心是独立于承载页的可达面
    expect(screen.getByRole('checkbox', { name: '通用查询（主表）' })).toBeEnabled()
  })

  it('统一表单两开关：写入位依赖「统一表单」，取消时一并清掉', async () => {
    mockPageGetValue({
      total: 2,
      modules: [
        moduleNode(11, '基本参数', null),
        {
          ...moduleNode(2316, '操作审计', null),
          NODE_KIND: 'WORKBENCH',
          M_URL: '/workbench',
          MASTER_TABLE: 'AUDIT_EVENT',
        },
      ],
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /操作审计/ }))
    await waitFor(() => expect(screen.getByLabelText('页面链接（承载页）')).toHaveValue('/workbench'))

    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    const formSwitch = screen.getByRole('checkbox', { name: '统一表单（浏览、新增、编辑）' })
    const writeSwitch = screen.getByRole('checkbox', { name: '允许写入（新增、修改、删除）' })
    // 未启用表单 ⇒ 写入位不可勾（与库约束 CK_MODULES_UNIFIED_FORM_EDIT 同口径）
    expect(writeSwitch).toBeDisabled()
    fireEvent.click(formSwitch)
    expect(writeSwitch).toBeEnabled()
    // 勾「允许写入」自动带上「统一表单」；取消「统一表单」则写入位一并清掉
    fireEvent.click(writeSwitch)
    expect(formSwitch).toBeChecked()
    expect(writeSwitch).toBeChecked()
    fireEvent.click(formSwitch)
    expect(writeSwitch).not.toBeChecked()
    expect(writeSwitch).toBeDisabled()
  })

  it('过滤条件构建器：未选择字段时给出错误并禁止保存', async () => {
    const fieldRows = [
      { F_ID: 'C_ID', F_DESC: '公司编号', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
    ]
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) return fieldRows
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), withTables] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByTitle('构建主表过滤条件')).toBeEnabled())

    fireEvent.click(screen.getByTitle('构建主表过滤条件'))
    await waitFor(() => expect(screen.getByRole('button', { name: '添加条件' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '添加条件' }))

    expect(screen.getByText('请选择字段')).toBeInTheDocument()
    expect(screen.getByText(/还有 1 处条件不完整/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确定' })).toBeDisabled()
  })

  it('过滤条件构建器：数值字段填入非数字时阻止保存并提示', async () => {
    const fieldRows = [
      { F_ID: 'QTY', F_DESC: '数量', F_TYPE: 'decimal', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
    ]
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) return fieldRows
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), withTables] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByTitle('构建主表过滤条件')).toBeEnabled())

    fireEvent.click(screen.getByTitle('构建主表过滤条件'))
    await waitFor(() => expect(screen.getByRole('button', { name: '添加条件' })).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '添加条件' }))
    fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: 'QTY' } })
    fireEvent.change(screen.getByPlaceholderText('值'), { target: { value: 'abc' } })

    expect(screen.getByText(/为数值类型，比较值应为数字/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '确定' })).toBeDisabled()
  })

  it('过滤条件构建器：保留无法解析的既有复杂条件，不静默清空', async () => {
    const complexModule = { ...withTables, FILTER: "ISNULL(C_ID,'')=''" }
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) {
        return [{ F_ID: 'C_ID', F_DESC: '公司编号', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true }]
      }
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), complexModule] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByTitle('构建主表过滤条件')).toBeEnabled())

    fireEvent.click(screen.getByTitle('构建主表过滤条件'))
    await waitFor(() => expect(screen.getByText(/已保留原值/)).toBeInTheDocument())
    expect(screen.getByRole('button', { name: '确定' })).toBeEnabled()
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    await waitFor(() => expect(screen.getByLabelText('主表过滤条件')).toHaveValue("ISNULL(C_ID,'')=''"))
  })

  it('表/字段/过滤/存储过程等配置输入为只读，防止手工录入', async () => {
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('基本参数'))

    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    for (const label of ['操作主表名', '主表过滤条件', '排序字段', '字段有值时不可解批（主表）']) {
      expect(screen.getByLabelText(label)).toHaveAttribute('readonly')
    }

    fireEvent.click(screen.getByRole('tab', { name: '子表' }))
    for (const label of ['操作副表名', '新增明细时必需字段', '字段有值时不可解批（副表）']) {
      expect(screen.getByLabelText(label)).toHaveAttribute('readonly')
    }
  })

  it('选入型输入紧贴图标按钮，Backspace/Delete 整值清空主表与过滤条件', async () => {
    const filterModule = { ...withTables, FILTER: "(C_ID = '1')" }
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) return []
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), filterModule] }
    })
    await openModuleTab('主表')

    expect(screen.getByRole('button', { name: '选择操作主表' })).toHaveClass('erp-chooser-btn')
    expect(screen.getByRole('button', { name: '构建主表过滤条件' })).toHaveClass('erp-chooser-btn')
    expect(screen.queryByRole('button', { name: /清除/ })).toBeNull()

    const master = screen.getByLabelText('操作主表名')
    const filter = screen.getByLabelText('主表过滤条件')
    expect(master).toHaveValue('COMPANY')
    expect(filter).toHaveValue("(C_ID = '1')")
    fireEvent.keyDown(master, { key: 'Delete' })
    expect(master).toHaveValue('')
    fireEvent.keyDown(filter, { key: 'Backspace' })
    expect(filter).toHaveValue('')
  })

  it('多明细表：关联列、必需字段与不可解批字段用贴合选择器录入，退格逐字段删除', async () => {
    const multiDetail = {
      ...withTables,
      DETAIL_TABLES: [{
        T_ID: 'COMPANY_D',
        TITLE: '公司明细',
        FOREIGN_KEY: 'COMPANY_ID;SEQ',
        DETAIL_NO_FIELDS: 'MASTER_ID;MASTER_NO',
        NOT_BACK_FIELDS: 'QTY;AMT',
      }],
    }
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/menus/fields')) {
        return [
          { F_ID: 'COMPANY_ID', F_DESC: '公司编号', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
          { F_ID: 'SEQ', F_DESC: '序号', F_TYPE: 'int', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
          { F_ID: 'MASTER_ID', F_DESC: '主表编号', F_TYPE: 'nvarchar', IS_VISIBLE: true, IS_VIRTUAL: false, IS_QUERY: true },
        ]
      }
      return { total: 3, modules: [moduleNode(11, '基本参数', null), moduleNode(1101, '系统参数', 11), multiDetail] }
    })
    apiClientMock.post.mockImplementation(async (path: string) => {
      if (path === '/chooser/query') {
        return fieldChooserData([
          { F_ID: 'COMPANY_ID', F_DESC: '公司编号', F_TYPE: 'nvarchar' },
          { F_ID: 'SEQ', F_DESC: '序号', F_TYPE: 'int' },
          { F_ID: 'MASTER_ID', F_DESC: '主表编号', F_TYPE: 'nvarchar' },
        ])
      }
      throw new Error(`unexpected POST ${path}`)
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))
    enterEdit()
    fireEvent.click(screen.getByRole('tab', { name: '公司明细' }))

    const fk = screen.getByLabelText('关联列（按主键顺序，; 分隔；留空取同名）')
    const noFields = screen.getByLabelText('新增明细时必需字段')
    const notBack = screen.getByLabelText('不可解批字段（副表）')
    expect(fk).toHaveValue('COMPANY_ID;SEQ')
    expect(noFields).toHaveValue('MASTER_ID;MASTER_NO')
    expect(notBack).toHaveValue('QTY;AMT')
    expect(screen.getByRole('button', { name: '选择关联列' })).toHaveClass('erp-chooser-btn')
    expect(screen.getByRole('button', { name: '选择新增明细必需字段' })).toHaveClass('erp-chooser-btn')
    expect(screen.getByRole('button', { name: '选择不可解批副表字段' })).toHaveClass('erp-chooser-btn')

    // 逐字段删除：每次退格/删除只移除末位一个字段
    fireEvent.keyDown(fk, { key: 'Backspace' })
    expect(fk).toHaveValue('COMPANY_ID')
    fireEvent.keyDown(noFields, { key: 'Delete' })
    expect(noFields).toHaveValue('MASTER_ID')
    fireEvent.keyDown(notBack, { key: 'Backspace' })
    expect(notBack).toHaveValue('QTY')

    // 关联列与不可解批字段选明细表列，新增明细必需字段选主表列
    fireEvent.click(screen.getByRole('button', { name: '选择关联列' }))
    await waitFor(() => expect(apiClientMock.post).toHaveBeenCalledWith('/chooser/query', expect.objectContaining({
      sourceKey: 'menu-admin.fields',
      args: { tableId: 'COMPANY_D' },
    })))
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    fireEvent.click(screen.getByRole('button', { name: '选择新增明细必需字段' }))
    await waitFor(() => expect(apiClientMock.post).toHaveBeenLastCalledWith('/chooser/query', expect.objectContaining({
      sourceKey: 'menu-admin.fields',
      args: { tableId: 'COMPANY' },
    })))
  })

  it('主表缺状态列且具备批核能力时提示发布将被拦截', async () => {
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/tables/') && path.endsWith('/columns')) return [{ name: 'ORDER_NO' }]
      return { total: 2, modules: [moduleNode(11, '基本参数', null), { ...withTables, M_IDX: 1405, M_DESC: '客户订单', M_P_IDX: null, AUTO_APPROVE: true }] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /客户订单/ }))
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByText(/缺少 APPROVED/)).toBeInTheDocument())
  })

  it('主表具备状态列时不提示', async () => {
    mockPageGet(async (path: string) => {
      if (path.includes('/admin/tables/') && path.endsWith('/columns')) return [{ name: 'ORDER_NO' }, { name: 'APPROVED' }]
      return { total: 2, modules: [moduleNode(11, '基本参数', null), { ...withTables, M_IDX: 1405, M_DESC: '客户订单', M_P_IDX: null, AUTO_APPROVE: true }] }
    })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /客户订单/ }))
    fireEvent.click(screen.getByRole('tab', { name: '主表' }))
    await waitFor(() => expect(screen.getByLabelText('操作主表名')).toHaveValue('COMPANY'))
    expect(screen.queryByText(/缺少 APPROVED/)).not.toBeInTheDocument()
  })

  it('230101 只定义模块本身：页签只剩基础 / 主表 / 子表，行为配置已全部迁出', async () => {
    mockPageWithBusinessConfig()
    renderPage()
    await waitForMenuTree()

    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    enterEdit()
    // ADR-033：自定义按钮迁 230103、行为动作迁 230104——本页不再有行为页签，
    // 也不再按形态/权限裁剪它们（那套裁剪逻辑随拆分一起消失）。
    expect(screen.getAllByRole('tab')).toHaveLength(3)
    for (const label of ['基础', '主表', '子表']) {
      expect(screen.getByRole('tab', { name: label })).toBeInTheDocument()
    }
    for (const label of ['行为动作', '校验规则', '自定义按钮', '分组', '统一表单']) {
      expect(screen.queryByRole('tab', { name: label })).toBeNull()
    }
  })

  it('切换模块前提示未保存改动：取消则留在原模块，确认后才切走', async () => {
    await openModuleTab()
    fireEvent.change(screen.getByLabelText('菜单名称'), { target: { value: '改过的名称' } })

    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    expect(confirm).toHaveBeenCalled()
    expect(screen.getByText('已选择：公司基本资料（ID：110101）')).toBeInTheDocument()

    confirm.mockReturnValue(true)
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    await waitFor(() => expect(screen.getByLabelText('菜单名称')).toHaveValue('系统参数'))
  })

  it('内置动作（受控注册码）在 230101 整页不存在，行为页签一个都不留', async () => {
    await openModuleTab()

    // 那一列已随迁移 320 退役；它当年的宿主页签（统一表单）也已删——整页不再有它的输入框
    expect(screen.queryByLabelText('内置动作（受控注册码）')).toBeNull()
    expect(screen.queryByRole('tab', { name: '统一表单' })).toBeNull()

    // ADR-033：三个行为页签全部迁出（自定义按钮 → 230103，行为动作 → 230104）。
    // 本页不留只读视图——留一份只读等于把"改完要回哪一面"再讲一遍。
    for (const label of ['行为动作', '校验规则', '自定义按钮']) {
      expect(screen.queryByRole('tab', { name: label })).toBeNull()
    }
  })

  it('无模块配置权的账号不渲染行为页签，预演与说明书入口随之不出现', async () => {
    mockPageWithBusinessConfig(undefined, { canBrowse: true, canSetup: true, canModuleConfig: false })
    renderPage()
    await waitForMenuTree()
    fireEvent.click(screen.getByRole('button', { name: /基本参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /系统参数/ }))
    fireEvent.click(screen.getByRole('button', { name: /公司基本资料/ }))

    expect(screen.queryByRole('tab', { name: '行为动作' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '行为说明书' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '预演（不改数据）' })).not.toBeInTheDocument()
  })

})

const rect = (height: number): DOMRect => ({
  top: 0,
  bottom: height,
  left: 0,
  right: 300,
  width: 300,
  height,
  x: 0,
  y: 0,
  toJSON: () => ({}),
})
