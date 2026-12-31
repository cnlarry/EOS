import { useEffect, useRef, type RefObject } from 'react'

export interface ColumnResizeOptions {
  /**
   * 拖拽/双击自适应结束后是否持久化到 localStorage（storageKey 非空时默认 true）。
   * 工作台列宽写回服务端个人层（SYS_USER_COLUMN.F_WIDTH），应传 false，避免本地旧宽度覆盖服务端数值。
   */
  persist?: boolean
  /** 拖拽结束或双击自适应时回调（列键 + 新宽度），用于写回服务端字段 */
  onColumnResize?: (columnKey: string, width: number) => void
  /** 外部触发句柄：挂载后暴露“自适应全部列宽”函数（返回各列新宽度，不触发 onColumnResize） */
  fitRef?: { current: (() => Record<string, number>) | null }
}

// 按表格元素缓存“默认列宽”（来源：表头 data-col-min-width / DISPLAY_LENGTH 或首次实测）。
// 开发模式 React StrictMode 会双挂载；用 WeakMap 跨挂载保留。
// 以列键（data-col-key）为键，避免模块切换/选择列变化导致列索引错位。
const defaultsByTable = new WeakMap<HTMLTableElement, Map<string, number>>()

/** 自适应列宽的单元格测量上限：表行数远超视口时逐行测量会卡顿，采样前 N 行即可代表内容宽度 */
const MAX_MEASURE_ROWS = 300

/** 服务端列宽上限（与 WorkbenchFieldMetaMapper.FilterColumnWidths 同源），个人宽度写回后会被钳制到该值 */
const MAX_SERVER_WIDTH = 300

// 控件按自身盒子量一次（含内边距/边框），不再拆到内部文本，避免按钮组/徽标重复计算
const ATOMIC_CONTENT_SELECTOR = 'button, input, select, textarea, img, svg, canvas, .badge, .btn, .form-check-input, .form-select, .form-control'
// 表头里的拖拽手柄与弹出层不属于列内容
const MEASURE_EXCLUDE_SELECTOR = '.erp-col-resizer, .erp-header-menu, .erp-column-filter-popover, .erp-sort-priority'

/**
 * 量取元素内容在当前排版下的自然宽度（不含元素自身 padding/border）。
 *
 * 用 Range 读取已排版内容：嵌套结构（合并列上下两行取最宽、按钮组同行取并集、不同字号的子元素）
 * 都按真实字体与布局计算，且不会因单元格当前列宽裁剪（ellipsis）而变窄。
 */
function measureContentWidth(root: Element): number {
  if (typeof document.createRange !== 'function') return 0
  const range = document.createRange()
  if (typeof range.getBoundingClientRect !== 'function') return 0
  let left = Number.POSITIVE_INFINITY
  let right = Number.NEGATIVE_INFINITY
  const include = (rect: DOMRect) => {
    if (!rect || rect.width <= 0) return
    if (rect.left < left) left = rect.left
    if (rect.right > right) right = rect.right
  }
  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node.nodeValue ?? ''
      if (text.trim().length === 0) return
      range.selectNode(node)
      include(range.getBoundingClientRect())
      return
    }
    if (node.nodeType !== 1) return
    const element = node as Element
    if (element.matches(MEASURE_EXCLUDE_SELECTOR)) return
    if (element.matches(ATOMIC_CONTENT_SELECTOR)) {
      range.selectNode(element)
      include(range.getBoundingClientRect())
      return
    }
    for (const child of Array.from(element.childNodes)) visit(child)
  }
  for (const child of Array.from(root.childNodes)) visit(child)
  return right > left ? right - left : 0
}

/**
 * 表格列宽拖拽调整。
 *
 * - 向每个 `<th>` 注入拖拽手柄（`.erp-col-resizer`），表头需带 `data-col-key`；
 * - 通过 `<colgroup>` 控制列宽；列结构变化（选择列、模块切换、列顺序变化）自动重应用，
 *   宽度始终按列键对齐，不再依赖列索引；
 * - 默认宽度来源：`data-col-min-width`（DISPLAY_LENGTH）变化时自动跟随，否则取表头实测宽度；
 *   带 `data-col-autofit="true"` 的列（操作列）例外——初始宽度按实测内容自适应，
 *   与双击把手得到的宽度同一算法，只是不必等用户去双击；拖过的列仍以拖拽值为准；
 * - 宽度持久化到 `localStorage['erp-table-cols:<storageKey>']`（可选，按列键存储）；
 * - `onColumnResize` 可把拖拽结果写回服务端字段元数据。
 *
 * 注意：`tableRef` 需指向已挂载的 `<table>`；若表格是条件渲染，应使用
 * `ResizableTable` 组件（随表格一起挂载），而不是在此处持有 ref。
 */
export function useColumnResize(tableRef: RefObject<HTMLTableElement | null>, storageKey: string, options?: ColumnResizeOptions) {
  const persist = options?.persist ?? true
  // 回调经 ref 取用：页面普遍传内联箭头函数，若把它们放进 effect 依赖，父组件每渲染一次
  // 都会重跑整个 effect——重建 colgroup、重读 localStorage、重挂 MutationObserver。
  const callbacksRef = useRef(options?.onColumnResize)
  callbacksRef.current = options?.onColumnResize
  const fitRef = options?.fitRef

  useEffect(() => {
    const table = tableRef.current
    if (!table || !storageKey) return
    const storeKey = `erp-table-cols:${storageKey}`
    const MIN_WIDTH = 48

    let colgroup: HTMLTableColElement | null = null
    let active: { index: number; columnKey: string; th: HTMLTableCellElement; startX: number; startWidth: number; minWidth: number; maxWidth: number; dragged: boolean } | null = null
    // 双击自动适配列宽的判定：记录上一次“点击（无位移）松开”的时间与列
    let lastClick: { time: number; columnKey: string } | null = null
    const defaults = defaultsByTable.get(table) ?? (defaultsByTable.set(table, new Map<string, number>()), defaultsByTable.get(table)!)
    // 用户刚操作的列宽（拖拽/自适应）在服务端回写前先压住旧值，避免表头重渲染触发 apply 把宽度打回去。
    const optimistic = new Map<string, number>()
    // 记录每列最近一次看到的数据源宽度，用来识别"服务端值已变化/已回写"。
    const lastServerMin = new Map<string, number>()

    const maxWidthOf = (th: HTMLTableCellElement): number => {
      const metaMax = parseFloat(th.dataset.colMaxWidth ?? '') || 0
      // 写回服务端的列宽受服务端上限约束（其他列表本地持久化，不套这一上限）
      const serverMax = persist ? 0 : MAX_SERVER_WIDTH
      if (metaMax > 0 && serverMax > 0) return Math.min(metaMax, serverMax)
      return metaMax > 0 ? metaMax : serverMax
    }

    /** 列宽钳制：下限取 MIN_WIDTH / minWidthFloor / 表头内容宽，上限取列声明的 maxWidth 与服务端上限。上限优先于下限。 */
    const clampColumnWidth = (width: number, th: HTMLTableCellElement, extraMin = 0): number => {
      const floor = th.dataset.colMinFloor === 'true' ? (parseFloat(th.dataset.colMinWidth ?? '') || 0) : 0
      const min = Math.max(MIN_WIDTH, floor, extraMin)
      const max = maxWidthOf(th)
      const lower = max > 0 ? Math.min(min, max) : min
      const clamped = Math.max(lower, width)
      return max > 0 ? Math.min(clamped, max) : clamped
    }

    const thsOf = () => Array.from(table.tHead?.querySelectorAll('th') ?? [])
    const colKeys = () => thsOf().map((th, index) => th.dataset.colKey ?? String(index))
    const colCount = () => thsOf().length + 1 // +1 弹性末列

    const ensureCols = (): HTMLTableColElement[] => {
      if (!colgroup) {
        colgroup = table.querySelector('colgroup')
        if (!colgroup) {
          colgroup = document.createElement('colgroup')
          table.insertBefore(colgroup, table.tHead)
        }
      }
      const count = colCount()
      while (colgroup.children.length < count) colgroup.appendChild(document.createElement('col'))
      const cols = Array.from(colgroup.children) as HTMLTableColElement[]
      while (cols.length > count) {
        const col = cols.pop()
        if (col) colgroup.removeChild(col)
      }
      return cols
    }

    const loadWidths = (): Record<string, number> => {
      if (!persist) return {}
      try {
        const raw = localStorage.getItem(storeKey)
        if (!raw) return {}
        const parsed = JSON.parse(raw) as unknown
        if (Array.isArray(parsed)) {
          // 早期版本按列索引存储：迁移为按列键
          const result: Record<string, number> = {}
          colKeys().forEach((key, index) => {
            const width = parsed[index]
            if (typeof width === 'number' && width > 0) result[key] = width
          })
          return result
        }
        if (parsed && typeof parsed === 'object') {
          return Object.fromEntries(
            Object.entries(parsed as Record<string, unknown>).filter(([, value]) => typeof value === 'number' && (value as number) > 0),
          ) as Record<string, number>
        }
        return {}
      } catch {
        return {}
      }
    }

    /**
     * 把每列宽度落到 `<col>` 上，宽度按列键对齐。
     * - 有已保存宽度则用已保存值（persist=false 时跳过，服务端为唯一来源）；
     * - 否则用默认宽度：`data-col-min-width`（DISPLAY_LENGTH）优先，其次表头实测宽度。
     *
     * 统一启用 `table-layout: fixed` + 追加一个弹性末列：
     * - fixed 布局下列宽由 `<col>` 权威决定，拖拽稳定且可自由缩小；
     * - 弹性末列吸收「填满表格」的余量，调整某列时其它列宽度被锁定。
     */
    const apply = () => {
      const ths = thsOf()
      const keys = colKeys()
      if (ths.length === 0) return

      // 清除已不存在的列键缓存（模块切换/选择列变化时防止错位）
      for (const key of [...defaults.keys()]) {
        if (!keys.includes(key)) defaults.delete(key)
      }
      for (const key of [...optimistic.keys()]) {
        if (!keys.includes(key)) optimistic.delete(key)
      }
      for (const key of [...lastServerMin.keys()]) {
        if (!keys.includes(key)) lastServerMin.delete(key)
      }

      ths.forEach((th, index) => {
        const key = keys[index]
        const minWidth = parseFloat(th.dataset.colMinWidth ?? '') || 0
        // 数据源宽度变化（服务端回写/重置/字段默认宽度调整）：清掉本地乐观覆盖，以新值为准
        if (minWidth > 0) {
          const previous = lastServerMin.get(key)
          if (previous !== minWidth) {
            lastServerMin.set(key, minWidth)
            optimistic.delete(key)
            if (th.dataset.colAutofit !== 'true' && defaults.get(key) !== minWidth) defaults.set(key, minWidth)
          }
        }
        // 初始按内容自适应的列（操作列）：默认宽度取实测内容宽度，
        // 而不是写死的 data-col-min-width，也不是表头文字那点宽度。
        if (th.dataset.colAutofit === 'true') {
          if (!defaults.has(key)) {
            const { width, measuredRows } = measureFitWidth(index)
            // 一行数据都没量到（表先挂载、数据后到）时先不钉死，等行数据到达再补算
            if (measuredRows > 0) defaults.set(key, width)
          }
          return
        }
        if (minWidth === 0 && !defaults.has(key)) {
          defaults.set(key, Math.round(th.getBoundingClientRect().width) || MIN_WIDTH)
        }
      })

      if (table.style.tableLayout !== 'fixed') table.style.tableLayout = 'fixed'
      ths.forEach((th) => { th.style.minWidth = '' })

      const cols = ensureCols()
      const saved = loadWidths()
      ths.forEach((th, index) => {
        const key = keys[index]
        const minWidth = parseFloat(th.dataset.colMinWidth ?? '') || 0
        // 编辑态列（data-col-min-floor）：DISPLAY_LENGTH 同时作为硬下限，历史/拖拽宽度不得低于它
        const floor = th.dataset.colMinFloor === 'true' ? minWidth : 0
        const base = (typeof saved[key] === 'number' && saved[key] > 0)
          ? saved[key]
          : (optimistic.get(key) ?? defaults.get(key) ?? 0)
        // 有最大宽度上限（如选择器巨量内容防护、服务端列宽上限）时钳制列宽，历史/拖拽宽度同样受约束
        const maxWidth = maxWidthOf(th)
        const width = maxWidth > 0 ? Math.min(Math.max(floor, base), maxWidth) : Math.max(floor, base)
        if (cols[index]) cols[index].style.width = width > 0 ? `${width}px` : ''
      })
      // 弹性末列（最后一个 <col>）保持无宽度，吸收余量，锁定其它列
    }

    const attachHandles = () => {
      thsOf().forEach((th) => {
        if (th.dataset.colResizable === 'false') return
        if (th.querySelector('.erp-col-resizer')) return
        const handle = document.createElement('div')
        handle.className = 'erp-col-resizer'
        handle.title = '拖动调整列宽'
        th.appendChild(handle)
      })
    }

    const saveWidths = () => {
      if (!persist) return
      const ths = thsOf()
      const keys = colKeys()
      const widths: Record<string, number> = {}
      ensureCols().slice(0, ths.length).forEach((col, index) => {
        if (col.style.width) widths[keys[index]] = Number.parseInt(col.style.width, 10)
      })
      try { localStorage.setItem(storeKey, JSON.stringify(widths)) } catch { /* ignore */ }
    }

    const notify = (columnKey: string, width: number) => {
      callbacksRef.current?.(columnKey, Math.round(width))
    }

    /**
     * 单列的自适应宽度：取「表头内容宽度」与「当前数据里该列最宽单元格（内容 + 内边距 + 边框）」
     * 的较大值，使最宽内容不换行。同时报告实测到多少行——0 行说明数据还没渲染出来，
     * 这时量到的只有表头，拿去当初始宽度会把列钉死在"标题那么宽"上。
     */
    const measureFitWidth = (index: number): { width: number; measuredRows: number } => {
      const th = thsOf()[index]
      if (!th) return { width: 0, measuredRows: 0 }
      const thStyle = getComputedStyle(th)
      const thPadding = (parseFloat(thStyle.paddingLeft) || 0) + (parseFloat(thStyle.paddingRight) || 0)
      const thBorder = th.offsetWidth - th.clientWidth
      const headerWidth = Math.ceil(measureContentWidth(th) + thPadding + thBorder)
      let dataWidth = 0
      let measuredRows = 0
      const columnCount = thsOf().length
      rowLoop:
      for (const tbody of table.tBodies) {
        for (const row of Array.from(tbody.rows)) {
          // 虚拟化占位行 / 跨列占位行无真实单元格，跳过
          if (row.classList.contains('erp-virtual-spacer')) continue
          if (row.cells.length !== columnCount) continue
          // 大表逐行测量会卡顿（双击/批量自适应），采样前 N 行即可代表内容宽度
          if (measuredRows >= MAX_MEASURE_ROWS) break rowLoop
          measuredRows += 1
          const cell = row.cells[index]
          if (!cell) continue
          const cellStyle = getComputedStyle(cell)
          const cellPadding = (parseFloat(cellStyle.paddingLeft) || 0) + (parseFloat(cellStyle.paddingRight) || 0)
          const cellBorder = cell.offsetWidth - cell.clientWidth
          const contentWidth = measureContentWidth(cell)
          if (contentWidth > 0) dataWidth = Math.max(dataWidth, Math.ceil(contentWidth + cellPadding + cellBorder))
        }
      }
      const width = Math.ceil(clampColumnWidth(Math.max(MIN_WIDTH, headerWidth, dataWidth), th))
      return { width, measuredRows }
    }

    /** 立即落一列宽度并记为本地乐观值，避免服务端回写前被表头重渲染打回旧宽度 */
    const applyLocalWidth = (index: number, width: number) => {
      const cols = ensureCols()
      if (cols[index]) cols[index].style.width = `${width}px`
      const key = colKeys()[index]
      if (key) {
        optimistic.set(key, width)
        defaults.set(key, width)
      }
    }

    /**
     * 计算并应用单列自适应宽度：落 <col> 宽度并持久化 localStorage，
     * 但不触发 onColumnResize（由调用方决定写回服务端）。
     */
    const fitColumn = (index: number): number => {
      const { width } = measureFitWidth(index)
      if (width <= 0) return 0
      applyLocalWidth(index, width)
      saveWidths()
      return width
    }

    /**
     * 双击手柄时自动适配单列：应用宽度并通知调用方写回服务端字段。
     */
    const autoFitColumn = (index: number) => {
      const width = fitColumn(index)
      const key = colKeys()[index]
      if (key && width > 0) notify(key, width)
    }

    /**
     * 自适应全部列：跳过固定列（如选择列），先全部量完再统一落宽度并返回「列键 → 新宽度」，
     * 供调用方一次性批量写回服务端，避免逐列回调造成低效；统一落宽也避免中途重排影响后续测量。
     */
    const fitAllColumns = (): Record<string, number> => {
      const ths = thsOf()
      const keys = colKeys()
      const targets: { index: number; key: string; width: number }[] = []
      ths.forEach((th, index) => {
        // 固定列（如选择列/冻结操作列）没有对应 FIELDS 记录，跳过，避免写回 404
        if (th.dataset.colResizable === 'false') return
        const { width } = measureFitWidth(index)
        const key = keys[index]
        if (key && width > 0) targets.push({ index, key, width })
      })
      const fitted: Record<string, number> = {}
      for (const target of targets) {
        applyLocalWidth(target.index, target.width)
        fitted[target.key] = target.width
      }
      if (targets.length > 0) saveWidths()
      return fitted
    }
    if (fitRef) fitRef.current = fitAllColumns

    apply()
    attachHandles()

    const observer = new MutationObserver(() => {
      apply()
      attachHandles()
    })
    if (table.tHead) {
      observer.observe(table.tHead, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-col-key', 'data-col-min-width'],
      })
    }

    /**
     * 行数据到达 / 换页后补算"初始自适应"列的宽度。表头是不变的（`apply` 只在表头变化时重跑），
     * 而操作列这类列的宽度取决于内容，故要跟着 tbody 的行变化再量一次。
     * 只在用户还没拖过这一列（没有已保存宽度、也没量出过宽度）时生效——拖过就是用户定的宽度。
     */
    const reapplyAutoFit = () => {
      const keys = colKeys()
      // 已保存宽度只读一次：逐列各读一次 localStorage + JSON.parse 是滚动/翻页里的固定开销
      const saved = loadWidths()
      let changed = false
      thsOf().forEach((th, index) => {
        if (th.dataset.colAutofit !== 'true') return
        const key = keys[index]
        if (defaults.has(key)) return
        if (saved[key] !== undefined) return
        const { width, measuredRows } = measureFitWidth(index)
        if (measuredRows > 0 && width > 0) {
          defaults.set(key, width)
          changed = true
        }
      })
      if (changed) apply()
    }
    // 没有 autoWidth 列时根本不挂行观察器：行窗口化每次滚动都会改 tbody 子节点，
    // 挂上了就是每个滚动帧都跑一遍逐行测量（getComputedStyle + 造隐藏 span）。
    const hasAutoFitColumn = thsOf().some((th) => th.dataset.colAutofit === 'true')
    let bodyFrame = 0
    const bodyObserver = new MutationObserver(() => {
      if (bodyFrame !== 0) return
      bodyFrame = window.requestAnimationFrame(() => {
        bodyFrame = 0
        reapplyAutoFit()
      })
    })
    if (hasAutoFitColumn) {
      for (const tbody of Array.from(table.tBodies)) bodyObserver.observe(tbody, { childList: true })
    }

    const endDrag = (event: PointerEvent) => {
      const handle = event.currentTarget as HTMLElement
      if (active) {
        const { index, columnKey, th: activeTh, dragged } = active
        activeTh.classList.remove('erp-col-resizing-active')
        active = null
        if (dragged) {
          // 真实拖拽：持久化列宽、记住本地值并通知调用方
          saveWidths()
          const col = ensureCols()[index]
          const width = col && col.style.width ? Number.parseInt(col.style.width, 10) : NaN
          if (Number.isFinite(width) && width > 0) {
            optimistic.set(columnKey, width)
            defaults.set(columnKey, width)
            notify(columnKey, width)
          }
          lastClick = null
        } else if (lastClick && Date.now() - lastClick.time < 500 && lastClick.columnKey === columnKey) {
          // 无位移的第二次点击（双击）：自动适配列宽
          lastClick = null
          autoFitColumn(index)
        } else {
          lastClick = { time: Date.now(), columnKey }
        }
      }
      document.body.classList.remove('erp-col-resizing')
      handle.removeEventListener('pointermove', onPointerMove)
      handle.removeEventListener('pointerup', endDrag)
      handle.removeEventListener('pointercancel', endDrag)
      try { handle.releasePointerCapture?.(event.pointerId) } catch { /* ignore */ }
    }
    const onPointerMove = (event: PointerEvent) => {
      if (!active) return
      if (Math.abs(event.clientX - active.startX) > 4) active.dragged = true
      const width = Math.min(Math.max(active.minWidth, Math.round(active.startWidth + (event.clientX - active.startX))), active.maxWidth)
      ensureCols()[active.index].style.width = `${width}px`
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = (event.target as HTMLElement).closest('.erp-col-resizer') as HTMLElement | null
      if (!target) return
      const th = target.closest('th')
      if (!th) return
      if (th.dataset.colResizable === 'false') return
      const index = thsOf().indexOf(th)
      if (index < 0) return
      event.preventDefault()
      // 以 `<col>` 的权威宽度为拖拽起点：fixed 布局下列的渲染宽会叠加“填满表格”的余量
      const cols = ensureCols()
      const colWidth = cols[index] ? Number.parseFloat(cols[index].style.width) : NaN
      const style = getComputedStyle(th)
      const padding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0)
      const border = th.offsetWidth - th.clientWidth
      const minWidth = clampColumnWidth(measureContentWidth(th) + padding + border, th)
      const maxWidth = maxWidthOf(th) || Number.POSITIVE_INFINITY
      th.classList.add('erp-col-resizing-active')
      active = {
        index,
        columnKey: colKeys()[index],
        th,
        startX: event.clientX,
        startWidth: Number.isFinite(colWidth) && colWidth > 0 ? colWidth : th.getBoundingClientRect().width,
        minWidth,
        maxWidth,
        dragged: false,
      }
      document.body.classList.add('erp-col-resizing')
      try { target.setPointerCapture(event.pointerId) } catch { /* ignore */ }
      target.addEventListener('pointermove', onPointerMove)
      target.addEventListener('pointerup', endDrag)
      target.addEventListener('pointercancel', endDrag)
    }

    table.addEventListener('pointerdown', onPointerDown)
    return () => {
      if (fitRef) fitRef.current = null
      table.removeEventListener('pointerdown', onPointerDown)
      observer.disconnect()
      bodyObserver.disconnect()
      if (bodyFrame !== 0) window.cancelAnimationFrame(bodyFrame)
    }
  }, [tableRef, storageKey, persist, fitRef])
}
