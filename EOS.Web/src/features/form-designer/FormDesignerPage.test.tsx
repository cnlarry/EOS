import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConfirmProvider } from '../../components/ui/ConfirmDialog'
import { ToastProvider } from '../../components/ui/Toast'
import { apiClientMock } from '../../test/apiMock'
import FormDesignerPage from './FormDesignerPage'
import type { DesignRow, DesignState } from './types'

vi.mock('../../services/api', async () => ({
  apiClient: (await import('../../test/apiMock')).apiClientMock,
}))

function row(key: string, overrides: Partial<DesignRow> = {}): DesignRow {
  return {
    key,
    label: key,
    dataType: 'nvarchar',
    tabNo: 1,
    orderNo: 1,
    span: 1,
    rowSpan: 1,
    newLine: false,
    sectionId: null,
    cellGroup: null,
    cellRole: 0,
    hidden: false,
    locked: false,
    lockReason: null,
    userVisible: true,
    required: false,
    isPrimaryKey: false,
    hasChooser: false,
    isVirtual: false,
    ...overrides,
  }
}

const designState: DesignState = {
  moduleId: 1405,
  title: '客户订单',
  masterTable: 'COP_ORDER_M',
  detailTable: 'COP_ORDER_D',
  tabs: [
    { no: 1, title: '', columns: 2 },
    { no: 2, title: '明细信息', columns: 2 },
  ],
  master: {
    table: 'COP_ORDER_M',
    layout: [
      row('ORDER_NO', { label: '单号', orderNo: 1, isPrimaryKey: true, locked: true, lockReason: '主键列，始终显示', required: true }),
      row('CLIENT_ID', { label: '客户', orderNo: 2, hasChooser: true }),
      row('REMARK', { label: '备注', orderNo: 3 }),
      row('OLD_TAB_FIELD', { label: '旧页签字段', orderNo: 4, tabNo: 2 }),
    ],
    pool: [
      {
        key: 'CLIENT_NAME',
        label: '客户名称',
        dataType: 'nvarchar',
        userVisible: true,
        required: false,
        isPrimaryKey: false,
        hasChooser: false,
        isVirtual: false,
        locked: false,
        lockReason: null,
      },
    ],
  },
  detail: {
    table: 'COP_ORDER_D',
    layout: [
      row('PRO_NO', { label: '产品编号', orderNo: 1, isPrimaryKey: true, locked: true, required: true }),
      row('QTY', { label: '数量', orderNo: 2 }),
    ],
    pool: [],
  },
  baseUpdatedAt: '2026-09-25 05:00:00.000',
  openMode: 'TAB',
  dialogWidth: null,
  dialogHeight: null,
  systemFields: [
    { key: 'CREATED_BY', label: '建立人', dataType: 'nvarchar' },
    { key: 'CREATED_TIME', label: '建立日期', dataType: 'datetime' },
    { key: 'MODIFIED_BY', label: '修改人', dataType: 'nvarchar' },
    { key: 'MODIFIED_TIME', label: '修改日期', dataType: 'datetime' },
    { key: 'APPROVED_BY', label: '批核人', dataType: 'nvarchar' },
    { key: 'APPROVED_TIME', label: '批核日期', dataType: 'datetime' },
    { key: 'FINISHED_BY', label: '结案人', dataType: 'nvarchar' },
    { key: 'FINISHED_TIME', label: '结案日期', dataType: 'datetime' },
  ],
}

function renderPage() {
  // 保存/重置成功后会失效运行态缓存（['workbench', moduleId]），必须给一个真实 QueryClient
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <ConfirmProvider>
          <FormDesignerPage moduleId={1405} onExit={() => undefined} />
        </ConfirmProvider>
      </ToastProvider>
    </QueryClientProvider>,
  )
}

/** 右键某一格并点菜单项：格上不再挂动作按钮，全部版式动作走右键精修。 */
function rightClickCell(value: string) {
  const cell = screen.getByText(value).closest('.erp-designer-cell') as HTMLElement
  fireEvent.contextMenu(cell, { clientX: 10, clientY: 10 })
}

/** 明细表头的列名顺序（= 明细列的版式顺序）。 */
function detailHeadLabels(): (string | null)[] {
  return [...document.querySelectorAll('.erp-designer-detail-head .erp-designer-detail-label')]
    .map(node => node.textContent)
}

describe('FormDesignerPage', () => {
  beforeEach(() => {
    apiClientMock.get.mockResolvedValue(designState)
    apiClientMock.put.mockResolvedValue({
      status: 'saved',
      message: '已保存并生效（所有人可见）。',
      definitionVersion: 'module-1405-v9',
      state: designState,
    })
    apiClientMock.post.mockResolvedValue({
      status: 'saved',
      message: '已重置为默认版式并生效。',
      definitionVersion: 'module-1405-v10',
      state: designState,
    })
  })

  afterEach(() => {
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('加载后渲染画布与明细表头，并给出添加字段/字段管理入口', async () => {
    const { container } = renderPage()
    expect(await screen.findByText('ORDER_NO')).toBeInTheDocument()
    // 工具栏是设计器白卡的命令栏（与整页统一表单同一层次），画布在同一张卡里
    const shell = container.querySelector('.erp-designer-shell')
    expect(shell).not.toBeNull()
    expect(shell!.querySelector(':scope > .erp-designer-toolbar')).not.toBeNull()
    expect(shell!.querySelector('.erp-designer-body')).not.toBeNull()
    // 明细列以真实表头横铺（而不是竖排列表）
    expect(screen.getByText(/明细列（COP_ORDER_D）/)).toBeInTheDocument()
    // 表头显示字段名（与运行态明细网格一致），而不是字段代号
    expect(screen.getByText('产品编号')).toBeInTheDocument()
    // 主表加字段走画布末尾；明细的选列与排序走明细面板标题栏右上角的「字段管理」
    expect(screen.getByRole('button', { name: /添加字段/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /字段管理/ })).toBeInTheDocument()
  })

  it('画布下方固定预览生命周期字段，生命周期字段不进入版式格', async () => {
    const { container } = renderPage()
    await screen.findByText('ORDER_NO')
    const block = container.querySelector<HTMLElement>('.erp-designer-canvas > .erp-form-lifecycle')
    expect(block).not.toBeNull()
    expect(block!.style.getPropertyValue('--erp-lifecycle-groups')).toBe('4')
    const labels = [...block!.querySelectorAll('.erp-form-lifecycle-label')].map(node => node.textContent)
    expect(labels).toEqual(['建立', '修改', '批核', '结案'])
    expect(container.querySelector('[data-designer-field="CREATED_BY"]')).toBeNull()
  })

  it('呈现配置入口在顶部工具栏：弹窗里改打开方式与窗体尺寸，随版式同一笔提交', async () => {
    renderPage()
    await screen.findByText('ORDER_NO')
    fireEvent.click(screen.getByRole('button', { name: /表单呈现/ }))
    const dialog = await screen.findByRole('dialog', { name: '表单呈现' })
    fireEvent.change(within(dialog).getByLabelText('打开方式'), { target: { value: 'DIALOG' } })
    fireEvent.change(within(dialog).getByLabelText('弹窗宽度（px）'), { target: { value: '900' } })
    fireEvent.change(within(dialog).getByLabelText('弹窗高度（px）'), { target: { value: '600' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledTimes(1))
    const [, payload] = apiClientMock.put.mock.calls[0] as [string, {
      openMode: string
      dialogWidth: number | null
      dialogHeight: number | null
      tabs: { no: number; columns: number | null }[]
    }]
    expect(payload.openMode).toBe('DIALOG')
    expect(payload.dialogWidth).toBe(900)
    expect(payload.dialogHeight).toBe(600)
    // 列数不在呈现配置里：它随页签提交（夹具两个页签都声明两列 → 提交 2）
    expect(payload.tabs).toEqual([
      { no: 1, title: '', columns: 2 },
      { no: 2, title: '明细信息', columns: 2 },
    ])
  })

  it('弹窗方式：画板锁到模块声明的窗体宽高（所见即所得）', async () => {
    apiClientMock.get.mockResolvedValue({ ...designState, openMode: 'DIALOG', dialogWidth: 900, dialogHeight: 600 })
    const { container } = renderPage()
    await screen.findByText('ORDER_NO')
    const canvas = container.querySelector<HTMLElement>('.erp-designer-canvas')
    expect(canvas?.classList.contains('is-dialog')).toBe(true)
    expect(canvas?.style.width).toBe('900px')
    expect(canvas?.style.height).toBe('600px')
  })

  it('切回本页签：窗体宽高被清掉（那两种方式不消费尺寸）', async () => {
    apiClientMock.get.mockResolvedValue({ ...designState, openMode: 'DIALOG', dialogWidth: 900, dialogHeight: 600 })
    const { container } = renderPage()
    await screen.findByText('ORDER_NO')
    fireEvent.click(screen.getByRole('button', { name: /表单呈现/ }))
    const dialog = await screen.findByRole('dialog', { name: '表单呈现' })
    fireEvent.change(within(dialog).getByLabelText('打开方式'), { target: { value: 'TAB' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }))

    // 画板不再锁尺寸，宽高输入框禁用且值已清空
    expect(container.querySelector('.erp-designer-canvas')?.classList.contains('is-dialog')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: /表单呈现/ }))
    expect(await screen.findByLabelText('弹窗宽度（px）')).toBeDisabled()
    expect(screen.getByLabelText('弹窗宽度（px）')).toHaveValue(null)
  })

  it('弹窗方式：画板顶部模拟运行态工具条（含状态徽标），整页方式不模拟', async () => {
    apiClientMock.get.mockResolvedValue({ ...designState, openMode: 'DIALOG', dialogWidth: 900, dialogHeight: 600 })
    const dialogRender = renderPage()
    await screen.findByText('ORDER_NO')
    const canvas = dialogRender.container.querySelector<HTMLElement>('.erp-designer-canvas')
    const toolbar = canvas?.querySelector<HTMLElement>(':scope > .erp-designer-dialog-toolbar')
    expect(toolbar).not.toBeNull()
    // 工具条在页签之上、字段区之上：与运行态弹窗卡内的位置一致
    expect(canvas?.firstElementChild).toBe(toolbar)
    expect(canvas?.querySelector('.erp-designer-tabs')).not.toBeNull()
    // 动作名与状态徽标都按运行态写成文字（不是纯图标）
    expect(toolbar?.textContent).toContain('返回')
    expect(toolbar?.textContent).toContain('新增')
    expect(toolbar?.querySelector('.erp-doc-status-badge')?.textContent).toContain('未批核')
    // 工具条只是占位示意：按钮一律禁用灰态，且没有 primary/danger 这种"真动作"配色
    const buttons = [...(toolbar?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    expect(buttons.length).toBeGreaterThan(0)
    expect(buttons.every(button => button.disabled)).toBe(true)
    expect(toolbar?.querySelector('.erp-btn-primary, .erp-btn-danger')).toBeNull()
    dialogRender.unmount()

    apiClientMock.get.mockResolvedValue(designState)
    const tabRender = renderPage()
    await screen.findByText('ORDER_NO')
    expect(tabRender.container.querySelector('.erp-designer-dialog-toolbar')).toBeNull()
  })

  it('弹窗方式：拖右下角改窗体宽高，读数实时、松手落草稿', async () => {
    apiClientMock.get.mockResolvedValue({ ...designState, openMode: 'DIALOG', dialogWidth: 900, dialogHeight: 600 })
    const { container } = renderPage()
    await screen.findByText('ORDER_NO')
    const canvas = container.querySelector<HTMLElement>('.erp-designer-canvas')!
    const handle = canvas.querySelector<HTMLElement>('.erp-dialog-resize-handle')
    expect(handle).not.toBeNull()

    // jsdom 的 PointerEvent 不带 clientX；用同名的 MouseEvent 驱动 pointer 监听
    handle!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: 100 }))
    window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 160, clientY: 150 }))

    // 拖动过程中实时显示宽高
    await waitFor(() => expect(container.querySelector('.erp-designer-size-hint')?.textContent).toBe('960 × 650'))

    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 160, clientY: 150 }))

    await waitFor(() => expect(canvas.style.width).toBe('960px'))
    expect(canvas.style.height).toBe('650px')
    // 松手后读数消失（尺寸已落进草稿，「表单呈现」里能看到同一组值）
    expect(container.querySelector('.erp-designer-size-hint')).toBeNull()

    // 尺寸落在草稿里，保存时随版式一起提交
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledTimes(1))
    const payload = apiClientMock.put.mock.calls[0][1] as { dialogWidth: number | null; dialogHeight: number | null }
    expect(payload.dialogWidth).toBe(960)
    expect(payload.dialogHeight).toBe(650)
  })

  it('缩放上下限与运行态弹窗一致：最大视口减 32、最小 240×200', async () => {
    apiClientMock.get.mockResolvedValue({ ...designState, openMode: 'DIALOG', dialogWidth: 900, dialogHeight: 600 })
    const { container } = renderPage()
    await screen.findByText('ORDER_NO')
    const canvas = container.querySelector<HTMLElement>('.erp-designer-canvas')!
    const handle = canvas.querySelector<HTMLElement>('.erp-dialog-resize-handle')!
    const maxWidth = Math.max(240, window.innerWidth - 32)
    const maxHeight = Math.max(200, window.innerHeight - 32)

    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: 100 }))
    window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: 9999, clientY: 9999 }))
    await waitFor(() =>
      expect(container.querySelector('.erp-designer-size-hint')?.textContent).toBe(`${maxWidth} × ${maxHeight}`))
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 9999, clientY: 9999 }))

    handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 100, clientY: 100 }))
    window.dispatchEvent(new MouseEvent('pointermove', { bubbles: true, clientX: -9999, clientY: -9999 }))
    await waitFor(() => expect(container.querySelector('.erp-designer-size-hint')?.textContent).toBe('240 × 200'))
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: -9999, clientY: -9999 }))

    await waitFor(() => expect(canvas.style.width).toBe('240px'))
    expect(canvas.style.height).toBe('200px')
  })

  it('页签改名走统一输入弹窗：打开即聚焦、保存后页签头即时更新', async () => {
    renderPage()
    await screen.findByText('ORDER_NO')
    fireEvent.contextMenu(screen.getByRole('tab', { name: '默认' }), { clientX: 10, clientY: 10 })
    fireEvent.click(screen.getByRole('button', { name: '页签改名…' }))

    const dialog = await screen.findByRole('dialog', { name: '页签改名' })
    const input = within(dialog).getByLabelText('页签名称')
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: '采购信息' } })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: '页签改名' })).not.toBeInTheDocument())
    expect(screen.getByRole('tab', { name: '采购信息' })).toBeInTheDocument()
  })

  it('页签右键「布局列数」：改该页签的列数并把越界跨度夹回来', async () => {
    apiClientMock.get.mockResolvedValue({
      ...designState,
      columns: 4,
      tabs: [{ no: 1, title: '', columns: 4 }],
      master: {
        ...designState.master,
        layout: [row('PRO_NAME', { label: '产品名称', orderNo: 1, span: 4 })],
      },
    })
    const { container } = renderPage()
    await screen.findByText('产品名称')
    expect(container.querySelector<HTMLElement>('.erp-designer-sections')?.style.getPropertyValue('--erp-form-cols')).toBe('4')

    fireEvent.contextMenu(screen.getByRole('tab', { name: '默认' }), { clientX: 10, clientY: 10 })
    fireEvent.click(screen.getByLabelText('一行 2 列'))
    // 画板立刻按两列排，且该页签内 span=4 的行被夹到 2（调整即合规）
    await waitFor(() => expect(container.querySelector<HTMLElement>('.erp-designer-sections')?.style.getPropertyValue('--erp-form-cols')).toBe('2'))

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledTimes(1))
    const [, payload] = apiClientMock.put.mock.calls[0] as [string, {
      tabs: { no: number; columns: number | null }[]
      master: { key: string; span: number }[]
    }]
    expect(payload.tabs[0].columns).toBe(2)
    expect(payload.master.find(item => item.key === 'PRO_NAME')?.span).toBe(2)
  })

  it('明细「字段管理」：已选列可上下排序，确认后明细表头按新顺序重排', async () => {
    renderPage()
    await screen.findByText('ORDER_NO')
    expect(detailHeadLabels()).toEqual(['产品编号', '数量'])
    fireEvent.click(screen.getByRole('button', { name: /字段管理/ }))
    const dialog = await screen.findByRole('dialog', { name: '字段管理（COP_ORDER_D）' })
    // 在「已选字段」里选中「数量」并上移，再确认
    const selectedBox = within(dialog).getByRole('listbox', { name: '已选字段' })
    const qtyOption = Array.from(selectedBox.querySelectorAll<HTMLElement>('[role="option"]'))
      .find((option) => option.getAttribute('data-column-key') === 'QTY')!
    fireEvent.click(qtyOption)
    fireEvent.keyDown(qtyOption, { key: 'ArrowUp' })
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }))
    await waitFor(() => expect(detailHeadLabels()).toEqual(['数量', '产品编号']))
  })

  it('虚拟列不挂「虚」角标，改用 is-virtual 样式区分实体列', async () => {
    apiClientMock.get.mockResolvedValue({
      ...designState,
      master: {
        ...designState.master,
        layout: [
          row('PRO_NAME', { label: '产品名称', orderNo: 1, isVirtual: true }),
          row('UNIT', { label: '单位', orderNo: 2 }),
        ],
      },
    })
    renderPage()
    const virtual = await screen.findByText('PRO_NAME')
    expect(virtual.closest('.erp-designer-field')?.className).toContain('is-virtual')
    expect(screen.getByText('UNIT').closest('.erp-designer-field')?.className).not.toContain('is-virtual')
    expect(screen.queryByText('虚')).toBeNull()
  })

  it('明细在表头下渲染占位体：列名在表头、字段代号在格里', async () => {
    apiClientMock.get.mockResolvedValue({
      ...designState,
      detail: {
        ...designState.detail,
        layout: [
          row('PRO_NO', { label: '产品编号', orderNo: 1 }),
          row('PRO_NAME', { label: '产品名称', orderNo: 2, isVirtual: true }),
        ],
      },
    })
    renderPage()
    // 表头 = 列名（与运行态一致），占位体 = 字段代号
    expect((await screen.findByText('产品编号')).closest('th')).not.toBeNull()
    expect(screen.getByText('PRO_NO').closest('td.erp-designer-detail-cell')).not.toBeNull()
    // 虚拟列的样式落点在占位框上，表头不再需要角标
    expect(screen.getByText('PRO_NAME').closest('.erp-designer-field')?.className).toContain('is-virtual')
  })

  it('选中一列时表头与占位格一起高亮（点表头或点占位格都选中该列）', async () => {
    renderPage()
    fireEvent.click((await screen.findByText('产品编号')).closest('th') as HTMLElement)
    expect(document.querySelectorAll('.erp-designer-detail-head.is-selected').length).toBe(1)
    expect(document.querySelectorAll('.erp-designer-detail-cell.is-selected').length).toBe(1)

    // 点占位格同样选中该列，且只有这一列处于选中态
    fireEvent.click(screen.getByText('QTY').closest('td') as HTMLElement)
    expect(screen.getByText('产品编号').closest('th')?.className).not.toContain('is-selected')
    expect(screen.getByText('数量').closest('th')?.className).toContain('is-selected')
    expect(screen.getByText('QTY').closest('td')?.className).toContain('is-selected')
  })

  it('已移出表单的明细列不出现在表头上', async () => {
    apiClientMock.get.mockResolvedValue({
      ...designState,
      detail: {
        ...designState.detail,
        layout: [
          row('PRO_NO', { label: '产品编号', orderNo: 1 }),
          row('OLD_COL', { label: '旧列', orderNo: 2, hidden: true }),
        ],
      },
    })
    renderPage()
    expect(await screen.findByText('产品编号')).toBeInTheDocument()
    expect(screen.queryByText('旧列')).toBeNull()
  })

  it('点「添加字段」打开统一选择器（数据源为设计态字段池）', async () => {
    apiClientMock.post.mockResolvedValue({
      columns: [
        { key: 'F_ID', label: '字段名', dataType: 'nvarchar' },
        { key: 'F_DESC', label: '描述', dataType: 'nvarchar' },
      ],
      defaultKeys: ['F_ID', 'F_DESC'],
      rows: [{ F_ID: 'CLIENT_NAME', F_DESC: '客户名称' }],
      total: 1,
    })
    renderPage()
    await screen.findByText('ORDER_NO')
    fireEvent.click(screen.getByRole('button', { name: /添加字段/ }))
    expect(await screen.findByText(/添加字段（COP_ORDER_M）/)).toBeInTheDocument()
    await waitFor(() => expect(apiClientMock.post).toHaveBeenCalled())
    const [path, body] = apiClientMock.post.mock.calls.at(-1) as [string, { sourceKey?: string; args?: Record<string, string> }]
    expect(path).toBe('/chooser/query')
    expect(body.sourceKey).toBe('form-designer.fields')
    // 排除项来自当前草稿（显示中的行），而不是库里的版式行
    expect(body.args).toEqual({
      moduleId: '1405',
      table: 'master',
      exclude: 'ORDER_NO,CLIENT_ID,REMARK,OLD_TAB_FIELD',
    })
  })

  it('移出表单的字段不再进排除列表（否则选择器里选不回来）', async () => {
    apiClientMock.post.mockResolvedValue({
      columns: [
        { key: 'F_ID', label: '字段名', dataType: 'nvarchar' },
        { key: 'F_DESC', label: '描述', dataType: 'nvarchar' },
      ],
      defaultKeys: ['F_ID', 'F_DESC'],
      rows: [{ F_ID: 'REMARK', F_DESC: '备注' }],
      total: 1,
    })
    renderPage()
    await screen.findByText('ORDER_NO')
    rightClickCell('REMARK')
    fireEvent.click(screen.getByRole('button', { name: '移出表单' }))
    fireEvent.click(screen.getByRole('button', { name: /添加字段/ }))

    await waitFor(() => expect(apiClientMock.post).toHaveBeenCalled())
    const [, body] = apiClientMock.post.mock.calls.at(-1) as [string, { args?: Record<string, string> }]
    expect(body.args?.exclude?.split(',')).toEqual(['ORDER_NO', 'CLIENT_ID', 'OLD_TAB_FIELD'])
  })

  it('移出表单后保存，提交的是整份版式且带幂等键', async () => {
    renderPage()
    await screen.findByText('ORDER_NO')
    // REMARK 未锁定 → 允许移出表单
    rightClickCell('REMARK')
    fireEvent.click(screen.getByRole('button', { name: '移出表单' }))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))

    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledTimes(1))
    const [path, payload] = apiClientMock.put.mock.calls[0] as [string, {
      baseUpdatedAt: string | null
      idempotencyKey: string
      tabs: { no: number; title: string }[]
      master: { key: string; hidden: boolean }[]
      detailTables: { table: string; rows: { key: string; hidden: boolean }[] }[]
    }]
    expect(path).toBe('/admin/form-layout/1405')
    expect(payload.baseUpdatedAt).toBe('2026-09-25 05:00:00.000')
    expect(payload.idempotencyKey.length).toBeGreaterThan(0)
    expect(payload.tabs.map(tab => tab.no)).toEqual([1, 2])
    expect(payload.master.map(item => item.key)).toEqual(['ORDER_NO', 'CLIENT_ID', 'REMARK', 'OLD_TAB_FIELD'])
    expect(payload.master.find(item => item.key === 'REMARK')?.hidden).toBe(true)
    expect(payload.detailTables).toHaveLength(1)
    expect(payload.detailTables[0].table).toBe('COP_ORDER_D')
    expect(payload.detailTables[0].rows.map(item => item.key)).toEqual(['PRO_NO', 'QTY'])
  })

  it('锁定字段的移除动作禁用并说明原因', async () => {
    renderPage()
    await screen.findByText('ORDER_NO')
    rightClickCell('ORDER_NO')
    const removeButton = screen.getByRole('button', { name: '移出表单' }) as HTMLButtonElement
    expect(removeButton.disabled).toBe(true)
    expect(removeButton.title).toBe('主键列，始终显示')
  })

  it('新增页签后保存请求包含新页签', async () => {
    renderPage()
    await screen.findByText('ORDER_NO')
    fireEvent.click(screen.getByTitle('新增页签'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(apiClientMock.put).toHaveBeenCalledTimes(1))
    const payload = apiClientMock.put.mock.calls[0][1] as { tabs: { no: number; title: string }[] }
    expect(payload.tabs.map(tab => tab.no)).toEqual([1, 2, 3])
  })

  it('撤销回到改动前（Ctrl+Z）', async () => {
    renderPage()
    await screen.findByText('ORDER_NO')
    rightClickCell('REMARK')
    fireEvent.click(screen.getByRole('button', { name: '移出表单' }))
    expect(screen.getByText('已移出表单')).toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'z', ctrlKey: true })
    await waitFor(() => expect(screen.queryByText('已移出表单')).toBeNull())
  })
})
