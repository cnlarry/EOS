import { useQuery } from '@tanstack/react-query'
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router-dom'
import {
  IconArrowLeft,
  IconFilter,
  IconPrinter,
  IconRotateClockwise,
  IconSearch,
  IconX,
} from '@tabler/icons-react'
import { EmptyState } from '../../components/common/AsyncState'
import { ErpColumnSelector, type ColumnSelectorGroup } from '../../components/common/ErpColumnSelector'
import { ErpCommandBar } from '../../components/common/ErpCommandBar'
import { ErpListCard } from '../../components/common/ErpListCard'
import { ErpPagination } from '../../components/common/ErpPagination'
import { ErrorState, LoadingState } from '../../components/common/AsyncState'
import { ErpListGrid } from '../../components/common/ErpListGrid'
import { usePageBreadcrumb } from '../../components/layout/PageBreadcrumbContext'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { apiClient } from '../../services/api'
import { alignClass, formatFieldValue } from '../document-workbench/fieldFormat'
import type { ColumnDef, VisibilityState } from '../../lib/tanstackTable'
import { describeApiError } from '../../lib/errors'

interface ReportOption { label: string; value: string }
interface ReportSelectSource { table: string; idColumn: string; valueColumn: string }
interface ReportCondition { serialNo: number; field: string | null; desc: string; type: number; expression: string | null; defaultValue: string | null; parameterName: string | null; options: ReportOption[]; selectSource: ReportSelectSource | null; defaultValueTo: string | null }
interface ReportColumn { key: string; label: string; dataType: string; physicalDataType?: string | null; displayFormat?: string | null; numericRole?: string | null }
interface ReportDefinition { moduleId: number; title: string; masterTable: string; conditions: ReportCondition[]; columns: ReportColumn[]; masterPkOrder: string[]; dataSource: 'table' | 'aggregate'; parameters: ReportParameter[] }
interface ReportParameter { name: string; dataType: string; maxLength: number; serialNo: number; isTo: boolean; constant: string | null }
interface ReportQueryResult { items: Record<string, unknown>[]; total: number; page: number; pageSize: number }
interface ReportPrintOption { reportId: string; reportName: string; headerId: string | null; tailId: string | null; footerText: string | null; isoNo: string | null; isDefault: boolean; companyId?: string | null; companyName?: string | null }
interface ReportHeaderOption { headerId: string; headerName: string; companyName: string; headerText: string | null; logoUrl: string | null }
interface ReportTailOption { tailId: string; tailName: string; tailText: string }
interface ReportSortScheme { serialNo: number; sortName: string; sortFields: string | null; groupName: string | null; groupFields: string | null }
interface ReportUserPrintSettings { reportId: string | null; headerId: string | null; tailId: string | null; sortSerialNo: number | null; sortAsc: boolean; showGroup: boolean; showDetail: boolean }
interface ReportPrintSettingsData {
  moduleId: number
  reports: ReportPrintOption[]
  headers: ReportHeaderOption[]
  tails: ReportTailOption[]
  sortSchemesByReport: Record<string, ReportSortScheme[]>
  userSettings: ReportUserPrintSettings | null
}

/** 结果列定义：既驱动表格列，也驱动「选择列」与本地列显隐。 */
interface ResultColumn {
  key: string
  label: string
  dataType: string
  displayFormat: string | null
  /** 数值语义族（FIELDS.NUMERIC_ROLE）：金额按两位小数显示；结果集动态列没有它。 */
  numericRole?: string | null
}

const DEFAULT_PAGE_SIZE = 50
const PAGE_SIZES = [50, 100, 200]

/**
 * 报表查看器。
 *
 * 两种打开方式共用这一个组件：
 *   · 老的模块地址 `/reports/:moduleId`——模块号来自路由，报表身份随后解析出来，
 *     解析完即把地址**换成报表身份地址**（`/report/:reportId`，见下方 effect）；
 *   · 报表身份地址 `/report/:reportId`——模块号与报表编号由外层解析后经 props 传入。
 * 这么分是因为两者拿参数的来源不同，但取数、条件、打印面板这些状态必须完全一致，
 * 拆成两个组件就会出现"一个改了一个没改"的漂移。
 */
export function ReportViewerPage({
  moduleIdOverride,
  reportIdOverride,
}: { moduleIdOverride?: string; reportIdOverride?: string } = {}) {
  const navigate = useNavigate()
  const routeParams = useParams()
  const moduleId = moduleIdOverride ?? routeParams.moduleId ?? ''
  const baseId = useId()
  const [searchParams, setSearchParams] = useSearchParams()
  /** 首次渲染时的 URL 参数：条件初值来源，只读一次（后续变化由页面回写 URL） */
  const initialParams = useRef(searchParams)
  const [values, setValues] = useState<Record<number, string>>({})
  const [valuesTo, setValuesTo] = useState<Record<number, string>>({})
  const [page, setPage] = useState(1)
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE)
  const [queryKey, setQueryKey] = useState(0)
  /** 已套用条件默认值、可以开始查询的报表定义身份（切换报表时先置空，避免拿旧条件先发一次请求） */
  const [definitionReportId, setDefinitionReportId] = useState('')
  const [reportId, setReportId] = useState('')
  const [headerId, setHeaderId] = useState('')
  const [tailId, setTailId] = useState('')
  const [sortSerialNo, setSortSerialNo] = useState<number | null>(null)
  const [sortDirect, setSortDirect] = useState<'asc' | 'desc'>('asc')
  const [showGroup, setShowGroup] = useState(true)
  const [showDetail, setShowDetail] = useState(true)
  const [printing, setPrinting] = useState(false)
  const [printOpen, setPrintOpen] = useState(false)
  /** 查询条件弹窗（与统一工作台高级查询同形态：工具栏入口 + 生效数角标 + 应用后查询） */
  const [conditionsOpen, setConditionsOpen] = useState(false)
  const [draftValues, setDraftValues] = useState<Record<number, string>>({})
  const [draftValuesTo, setDraftValuesTo] = useState<Record<number, string>>({})
  const [columnSelectorOpen, setColumnSelectorOpen] = useState(false)
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>({})
  const [actionError, setActionError] = useState<string | null>(null)
  /** 无列定义的报表（空主表聚合/过程报表）查询后的结果集动态列 */
  const [spResultColumns, setSpResultColumns] = useState<ResultColumn[] | null>(null)
  const settingsApplied = useRef(false)
  /** 已套用过条件默认值的报表：切报表时按新报表重套，首次加载才读 URL 深链参数 */
  const appliedReportRef = useRef<string | null>(null)
  /** 页内切换报表（非首次加载）：新定义到位后要按新报表默认值重查 */
  const pendingReportSwitchRef = useRef(false)
  const { setBreadcrumb } = usePageBreadcrumb()

  const printSettings = useQuery({
    queryKey: ['report', moduleId, 'print-settings'],
    queryFn: () => apiClient.get<ReportPrintSettingsData>(`/reports/${moduleId}/print-settings`),
  })
  const definition = useQuery({
    queryKey: ['report', moduleId, 'definition', reportId],
    queryFn: () => apiClient.get<ReportDefinition>(`/reports/${moduleId}/definition`, { query: { reportId: reportId || undefined } }),
    // 等待打印设置加载完成 reportId 初始化（一模块多报表按 REPORT_ID 解析 SP/列）
    enabled: printSettings.isSuccess && reportId !== '',
    // 页内切换报表：先保留上一张定义，避免整页退回 Loading 后再重挂（只让表格区刷新）
    placeholderData: (previous: ReportDefinition | undefined) => previous,
  })
  const result = useQuery({
    queryKey: ['report', moduleId, 'result', page, pageSize, queryKey, reportId],
    queryFn: () => apiClient.post<ReportQueryResult>(`/reports/${moduleId}/query?page=${page}&pageSize=${pageSize}${reportId ? `&reportId=${encodeURIComponent(reportId)}` : ''}`, { values, valuesTo }),
    // 新报表的定义还在路上时先不查：否则会先用上一张报表的条件值发一次请求
    enabled: definition.isSuccess && !definition.isPlaceholderData
      && definitionReportId === reportId && queryKey > 0,
    placeholderData: (previous: ReportQueryResult | undefined) => previous,
  })

  useEffect(() => {
    if (settingsApplied.current || !printSettings.data) return
    settingsApplied.current = true
    const user = printSettings.data.userSettings
    // 页内切换报表后 URL 会带 reportId；刷新/收藏要回到切换后的那张，而不是路径里的原始报表。
    const urlReportId = searchParams.get('reportId')?.trim()
    const fromUrl = urlReportId
      ? printSettings.data.reports.find((item) => item.reportId === urlReportId)
      : undefined
    // 地址里点名了报表就认地址（深链/分享/收藏必须打开同一张）；
    // 没点名才轮到"最近用过"与"默认报表"——这是页内切换与老地址的兜底。
    const pointed = fromUrl ?? (reportIdOverride
      ? printSettings.data.reports.find((item) => item.reportId === reportIdOverride)
      : undefined)
    const report = pointed
      ?? (user?.reportId
        ? printSettings.data.reports.find((item) => item.reportId === user.reportId)
        : printSettings.data.reports.find((item) => item.isDefault) ?? printSettings.data.reports[0])
    setReportId(report?.reportId ?? '')
    // 地址点名的那张若不在这张模块的可见清单里（改过归属、或被例外行隐藏），
    // 不要静默换成默认报表——那是"点了 A 看到 B"。交给外层报错，这里只标记。
    if (reportIdOverride && !pointed) setActionError(`报表 ${reportIdOverride} 在当前账号下不可见。`)
    setHeaderId(user?.headerId ?? report?.headerId ?? '')
    setTailId(user?.tailId ?? report?.tailId ?? '')
    setSortSerialNo(user?.sortSerialNo ?? null)
    setSortDirect(user ? (user.sortAsc ? 'asc' : 'desc') : 'asc')
    setShowGroup(user?.showGroup ?? true)
    setShowDetail(user?.showDetail ?? true)
  }, [printSettings.data, reportIdOverride])

  // 条件初值：首次加载用 URL 参数（支持深链）优先，缺失回落报表定义默认值；
  // 页内切换报表时只套新报表的默认值（URL 里的 f/t 参数属于打开标签时的那张报表，不能带过去）。
  useEffect(() => {
    if (!definition.data || definition.isPlaceholderData) return
    if (appliedReportRef.current === reportId) {
      pendingReportSwitchRef.current = false
      return
    }
    const first = appliedReportRef.current === null
    appliedReportRef.current = reportId
    const params = first ? initialParams.current : null
    const next: Record<number, string> = {}
    const nextTo: Record<number, string> = {}
    let fromUrl = false
    for (const condition of definition.data.conditions) {
      const urlValue = params?.get(`f${condition.serialNo}`)
      const urlValueTo = params?.get(`t${condition.serialNo}`)
      if (urlValue != null) {
        next[condition.serialNo] = urlValue
        fromUrl = true
      } else if (condition.defaultValue) {
        next[condition.serialNo] = condition.defaultValue
      }
      if (urlValueTo != null) {
        nextTo[condition.serialNo] = urlValueTo
        fromUrl = true
      } else if (condition.defaultValueTo) {
        nextTo[condition.serialNo] = condition.defaultValueTo
      }
    }
    setValues(next)
    setValuesTo(nextTo)
    setPage(1)
    setDefinitionReportId(reportId)
    if (first && params) {
      const urlPage = Number.parseInt(params.get('page') ?? '', 10)
      if (Number.isInteger(urlPage) && urlPage > 0) setPage(urlPage)
      const urlPageSize = Number.parseInt(params.get('pageSize') ?? '', 10)
      if (Number.isInteger(urlPageSize) && urlPageSize > 0) setPageSize(urlPageSize)
    }
    // 深链直接出结果；页内换了报表且之前查过，则按新报表默认值自动查一次
    if (fromUrl || (pendingReportSwitchRef.current && queryKey > 0)) {
      setQueryKey((current) => current + 1)
    }
    pendingReportSwitchRef.current = false
  }, [definition.data, definition.isPlaceholderData, reportId, queryKey])

  // 上抛页签标题：报表编号在路径里解析不出名字，外壳默认只能显示「报表」；
  // 这里按当前选中的报表名上抛，切换报表时页签即时跟着变（不用重开标签）。
  const tabReportName = printSettings.data?.reports.find((report) => report.reportId === reportId)?.reportName
    ?? definition.data?.title
    ?? ''
  // 引用必须稳定：patchCrumb 按对象引用判等，每次 effect 都造新对象会让 pageValue →
  // setBreadcrumb 身份变化 → effect 再跑，形成"上抛标题"自激循环，标签标题也会被外壳同步覆盖。
  const tabCrumb = useMemo(
    () => (tabReportName ? { leads: [], title: tabReportName } : null),
    [tabReportName],
  )
  useEffect(() => {
    setBreadcrumb(tabCrumb)
  }, [tabCrumb, setBreadcrumb])

  // 查询状态回写 URL：刷新/分享/浏览器后退都能回到同一张报表的同一条件。
  // 定义就绪前不回写——否则初始的空状态会把深链带来的条件参数先抹掉
  useEffect(() => {
    if (!definition.isSuccess) return
    const next = new URLSearchParams()
    if (reportId) next.set('reportId', reportId)
    for (const [serialNo, value] of Object.entries(values)) if (value) next.set(`f${serialNo}`, value)
    for (const [serialNo, value] of Object.entries(valuesTo)) if (value) next.set(`t${serialNo}`, value)
    if (page > 1) next.set('page', String(page))
    if (pageSize !== DEFAULT_PAGE_SIZE) next.set('pageSize', String(pageSize))
    setSearchParams(next, { replace: true })
  }, [definition.isSuccess, values, valuesTo, reportId, page, pageSize, setSearchParams])

  const resultColumns = useMemo<ResultColumn[]>(() => {
    if (spResultColumns) return spResultColumns
    return (definition.data?.columns ?? []).map((column) => ({
      key: column.key,
      label: column.label,
      dataType: column.dataType,
      physicalDataType: column.physicalDataType ?? null,
      displayFormat: column.displayFormat ?? null,
      numericRole: column.numericRole ?? null,
    }))
  }, [definition.data, spResultColumns])

  const columns = useMemo<ColumnDef<Record<string, unknown>, unknown>[]>(
    () => resultColumns.map((column) => ({
      accessorKey: column.key,
      header: column.label,
      cell: (info) => formatFieldValue(info.getValue(), column.dataType, column.displayFormat, { numericRole: column.numericRole }) || '—',
      meta: { cellClassName: alignClass(null, column.dataType) },
    })),
    [resultColumns],
  )

  // 无列定义的报表：结果集行键即权威列（definition.columns 为空的模块）
  useEffect(() => {
    if ((definition.data?.columns?.length ?? 0) > 0) {
      setSpResultColumns(null)
      return
    }
    const first = result.data?.items?.[0]
    if (!first) return
    const keys = Object.keys(first)
    if (keys.length === 0) return
    setSpResultColumns(keys.map((key) => ({ key, label: key, dataType: 'string', displayFormat: null })))
  }, [definition.data?.columns, result.data])

  // 列显隐本地持久化（按模块 + 报表）：不进服务端字段元数据
  const columnStorageKey = `eos.report.columns.${moduleId}.${reportId}`
  useEffect(() => {
    const stored = readStoredColumns(columnStorageKey)
    if (!stored) {
      setColumnVisibility({})
      return
    }
    const visible = new Set(stored)
    const next: VisibilityState = {}
    for (const column of resultColumns) next[column.key] = visible.has(column.key)
    setColumnVisibility(next)
  }, [columnStorageKey, resultColumns])

  const columnGroups = useMemo<ColumnSelectorGroup[]>(() => [{
    id: 'result',
    label: '报表列',
    fields: resultColumns.map((column) => ({ key: column.key, label: column.label })),
    visibleKeys: resultColumns.filter((column) => columnVisibility[column.key] !== false).map((column) => column.key),
    defaultKeys: resultColumns.map((column) => column.key),
  }], [resultColumns, columnVisibility])

  const runQuery = () => { setPage(1); setQueryKey((current) => current + 1); setActionError(null) }

  /** 报表参数的默认值（重置用）：只从定义里取，不猜。 */
  const defaultConditionValues = () => {
    const next: Record<number, string> = {}
    const nextTo: Record<number, string> = {}
    for (const condition of definition.data?.conditions ?? []) {
      if (condition.defaultValue) next[condition.serialNo] = condition.defaultValue
      if (condition.defaultValueTo) nextTo[condition.serialNo] = condition.defaultValueTo
    }
    return { next, nextTo }
  }

  const openConditions = () => {
    // 弹窗编辑的是草稿：取消不改变已生效条件
    setDraftValues(values)
    setDraftValuesTo(valuesTo)
    setConditionsOpen(true)
  }

  const resetDraftConditions = () => {
    const { next, nextTo } = defaultConditionValues()
    setDraftValues(next)
    setDraftValuesTo(nextTo)
  }

  const applyConditions = () => {
    setValues(draftValues)
    setValuesTo(draftValuesTo)
    setConditionsOpen(false)
    runQuery()
  }

  const saveVisibleColumns = (selection: Record<string, string[]>) => {
    const visibleKeys = selection.result ?? []
    const visible = new Set(visibleKeys)
    const next: VisibilityState = {}
    for (const column of resultColumns) next[column.key] = visible.has(column.key)
    setColumnVisibility(next)
    storeColumns(columnStorageKey, visibleKeys)
  }

  const handleExport = async () => {
    if (!definition.data) return
    setActionError(null)
    try {
      const blob = await apiClient.postFile(`/reports/${moduleId}/export${reportId ? `?reportId=${encodeURIComponent(reportId)}` : ''}`, { values, valuesTo })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = `${definition.data.title}.csv`
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
    } catch (error) {
      setActionError(describeApiError(error, '导出失败，请重试。'))
    }
  }

  const selectedHeader = printSettings.data?.headers.find((header) => header.headerId === headerId)
  const sortSchemes = printSettings.data?.sortSchemesByReport[reportId] ?? []
  const hasPrintPermission = (printSettings.data?.reports.length ?? 0) > 0

  const handlePrint = async () => {
    if (!definition.data || !printSettings.data) return
    setPrinting(true)
    setActionError(null)
    try {
      await apiClient.post(`/reports/${moduleId}/print-settings`, {
        reportId: reportId || null,
        headerId: headerId || null,
        tailId: tailId || null,
        sortSerialNo,
        sortAsc: sortDirect === 'asc',
        showGroup,
        showDetail,
        values,
        valuesTo,
      }).catch(() => {})
      const blob = await apiClient.postFile(`/reports/${moduleId}/pdf`, {
        reportId: reportId || null,
        headerId: headerId || null,
        tailId: tailId || null,
        values,
        valuesTo,
        sortSerialNo,
        sortDirect: sortDirect === 'desc',
        showGroup,
        showDetail,
      })
      const url = URL.createObjectURL(blob)
      window.open(url, '_blank')
    } catch (error) {
      setActionError(describeApiError(error, 'PDF 生成失败，请重试。'))
    } finally {
      setPrinting(false)
    }
  }

  if (!definition.data) {
    return definition.isError
      ? <ErrorState message={describeApiError(definition.error, '报表定义加载失败。')} onRetry={() => void definition.refetch()} />
      : <LoadingState label="正在加载报表定义…" />
  }
  const def = definition.data
  const errorMessage = describeApiError(result.error, '查询失败，请重试。')
  const selectedReport = printSettings.data?.reports.find((report) => report.reportId === reportId)
  const multipleReports = (printSettings.data?.reports.length ?? 0) > 1
  const rowCount = result.data?.items?.length ?? 0
  // 生效条件数（范围条件按一项计）：只统计当前已应用的值，与弹窗草稿无关
  const activeConditionCount = def.conditions.filter((condition) =>
    String(values[condition.serialNo] ?? '').trim() !== ''
    || String(valuesTo[condition.serialNo] ?? '').trim() !== '').length

  return (
    <div className="erp-base-page erp-page-fill erp-report-page">
      {actionError && (
        <div className="erp-report-alert" role="alert">
          <span>{actionError}</span>
          <button type="button" aria-label="关闭提示" title="关闭提示" onClick={() => setActionError(null)}>
            <IconX size={14} />
          </button>
        </div>
      )}

      {hasPrintPermission && printOpen && (
        <Modal
          title="打印设置"
          size="lg"
          scrollable
          onClose={() => setPrintOpen(false)}
          footer={<Button size="sm" variant="secondary" onClick={() => setPrintOpen(false)}>关闭</Button>}
        >
          <div className="text-secondary small mb-2">页头/表尾可随时更换；生成 PDF 使用当前查询条件。</div>
          <div className="erp-query-form">
            <div className="erp-query-field">
              <span className="erp-query-label" id={`${baseId}-print-header`}>页头</span>
              <div className="erp-query-control">
                <select
                  className="form-select form-select-sm"
                  aria-labelledby={`${baseId}-print-header`}
                  value={headerId}
                  onChange={(event) => setHeaderId(event.target.value)}
                >
                  <option value="">（报表默认）</option>
                  {(printSettings.data?.headers ?? []).map((header) => <option key={header.headerId} value={header.headerId}>{header.headerName}</option>)}
                </select>
              </div>
            </div>
            <div className="erp-query-field">
              <span className="erp-query-label" id={`${baseId}-print-tail`}>表尾</span>
              <div className="erp-query-control">
                <select
                  className="form-select form-select-sm"
                  aria-labelledby={`${baseId}-print-tail`}
                  value={tailId}
                  onChange={(event) => setTailId(event.target.value)}
                >
                  <option value="">（无）</option>
                  {(printSettings.data?.tails ?? []).map((tail) => <option key={tail.tailId} value={tail.tailId}>{tail.tailName}</option>)}
                </select>
              </div>
            </div>
            <div className="erp-query-field">
              <span className="erp-query-label" id={`${baseId}-print-sort`}>排序方案</span>
              <div className="erp-query-control">
                <select
                  className="form-select form-select-sm"
                  aria-labelledby={`${baseId}-print-sort`}
                  value={sortSerialNo ?? ''}
                  onChange={(event) => setSortSerialNo(event.target.value === '' ? null : Number(event.target.value))}
                >
                  <option value="">（默认）</option>
                  {sortSchemes.map((scheme) => <option key={scheme.serialNo} value={scheme.serialNo}>{scheme.sortName}</option>)}
                </select>
              </div>
            </div>
            <div className="erp-query-field">
              <span className="erp-query-label" id={`${baseId}-print-direct`}>顺序</span>
              <div className="erp-query-control" role="radiogroup" aria-labelledby={`${baseId}-print-direct`}>
                <label className="form-check small">
                  <input className="form-check-input" type="radio" name={`${baseId}-sort-direct`} checked={sortDirect === 'asc'} onChange={() => setSortDirect('asc')} />
                  <span className="form-check-label">升序</span>
                </label>
                <label className="form-check small">
                  <input className="form-check-input" type="radio" name={`${baseId}-sort-direct`} checked={sortDirect === 'desc'} onChange={() => setSortDirect('desc')} />
                  <span className="form-check-label">降序</span>
                </label>
              </div>
            </div>
            <div className="erp-query-field">
              <span className="erp-query-label" id={`${baseId}-print-scope`}>输出</span>
              <div className="erp-query-control" role="group" aria-labelledby={`${baseId}-print-scope`}>
                <label className="form-check small">
                  <input className="form-check-input" type="checkbox" checked={showGroup} onChange={(event) => setShowGroup(event.target.checked)} />
                  <span className="form-check-label">显示分组</span>
                </label>
                <label className="form-check small">
                  <input className="form-check-input" type="checkbox" checked={showDetail} onChange={(event) => setShowDetail(event.target.checked)} />
                  <span className="form-check-label">显示明细</span>
                </label>
              </div>
            </div>
          </div>
          <div className="d-flex align-items-center gap-2 mt-3">
            <Button size="sm" variant="primary" icon={<IconPrinter size={16} />} loading={printing} onClick={() => void handlePrint()}>
              生成 PDF
            </Button>
            <span className="text-secondary small">按当前查询条件输出整份报表</span>
          </div>
          {selectedHeader && (
            <div className="border rounded bg-light mt-2 px-3 py-2 d-flex align-items-center gap-3">
              {selectedHeader.logoUrl && <img src={selectedHeader.logoUrl} alt="页头 LOGO" style={{ maxHeight: 40 }} onError={(event) => { event.currentTarget.style.display = 'none' }} />}
              <div>
                {selectedReport?.companyName && <div className="fw-bold">{selectedReport.companyName}</div>}
                {selectedHeader.headerText && <div className="small text-secondary">{selectedHeader.headerText}</div>}
              </div>
            </div>
          )}
        </Modal>
      )}

      <ErpListCard
        ariaLabel={`${def.title}查询结果`}
        search={(
          <div className="d-flex align-items-center gap-2" style={{ minWidth: 0 }}>
            {/* 报表名已在右侧 select 与页签上；左上只保留模块名 + 模块号（单行、加粗） */}
            <strong className="text-nowrap">{def.title || '模块'} {moduleId}</strong>
            {multipleReports && (
              <select
                className="form-select form-select-sm"
                style={{ width: 'auto', maxWidth: 220 }}
                aria-label="报表"
                value={reportId}
                onChange={(event) => {
                  pendingReportSwitchRef.current = true
                  setReportId(event.target.value)
                  setSortSerialNo(null)
                }}
              >
                {(printSettings.data?.reports ?? []).map((report) => (
                  <option key={report.reportId} value={report.reportId}>{report.reportName}</option>
                ))}
              </select>
            )}
          </div>
        )}
        actions={(
          <ErpCommandBar
            iconOnly
            ariaLabel="报表工具栏"
            items={[
              { action: 'back', icon: <IconArrowLeft size={16} />, title: '返回报表中心', variant: 'ghost', onClick: () => navigate('/report-center') },
              { action: 'conditions', icon: <IconFilter size={16} />, title: '查询条件', badge: activeConditionCount, visible: def.conditions.length > 0, onClick: openConditions },
              { action: 'query', icon: <IconSearch size={16} />, title: '查询', variant: 'primary', onClick: runQuery },
              { action: 'print', icon: <IconPrinter size={16} />, title: '打印', variant: printOpen ? 'primary' : 'secondary', visible: hasPrintPermission, onClick: () => setPrintOpen((current) => !current) },
              { action: 'columns', title: '选择列', visible: resultColumns.length > 1, onClick: () => setColumnSelectorOpen(true) },
              { action: 'export', title: '导出 CSV', visible: queryKey > 0, onClick: () => void handleExport() },
              { action: 'refresh', title: '刷新', visible: queryKey > 0, loading: result.isFetching, onClick: () => void result.refetch() },
            ]}
          />
        )}
        footer={<ErpPagination total={result.data?.total ?? 0} page={page} pageSize={pageSize} onPageChange={setPage} pageSizes={PAGE_SIZES} onPageSizeChange={(size) => { setPageSize(size); setPage(1) }} />}
      >
        {queryKey === 0 ? (
          <EmptyState title="尚未查询" description="设置查询条件后点击「查询」，结果将显示在这里。" />
        ) : (
          <ErpListGrid
            plain
            listId={`report-viewer-${moduleId}`}
            columns={columns}
            rows={result.data?.items}
            // 报表可能按明细字段排序/分组（主表与明细 1:N 关联），同一条主表主键会重复出现，
            // 拿主键拼行键会撞键。结果是分页快照、本表无行选择语义，下标即唯一。
            rowKey={(_row, index) => String(index)}
            loading={result.isPending && !result.data}
            loadingLabel="正在查询…"
            fetching={result.isFetching || definition.isPlaceholderData}
            error={result.isError ? errorMessage : null}
            onRetry={() => void result.refetch()}
            empty={rowCount === 0 ? <EmptyState title="没有符合条件的数据" description="请放宽查询条件后重新查询。" /> : null}
            tableProps={{ columnVisibility }}
          />
        )}
      </ErpListCard>

      <ErpColumnSelector
        open={columnSelectorOpen}
        title="选择列"
        groups={columnGroups}
        onClose={() => setColumnSelectorOpen(false)}
        onSave={saveVisibleColumns}
      />

      {conditionsOpen && (
        <Modal
          title="查询条件"
          size="lg"
          scrollable
          onClose={() => setConditionsOpen(false)}
          footer={<>
            <Button size="sm" variant="secondary" icon={<IconRotateClockwise size={16} />} onClick={resetDraftConditions}>
              重置
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setConditionsOpen(false)}>取消</Button>
            <Button size="sm" variant="primary" icon={<IconSearch size={16} />} onClick={applyConditions}>
              查询
            </Button>
          </>}
        >
          <div className="erp-query-form">
            {def.conditions.map((condition) => {
              const labelId = `${baseId}-cond-${condition.serialNo}`
              return (
                <div className="erp-query-field" key={condition.serialNo}>
                  <span className="erp-query-label" id={labelId}>{condition.desc}</span>
                  <div className="erp-query-control">
                    {condition.type === 1 && (
                      <>
                        <input
                          className="form-control form-control-sm erp-query-range"
                          placeholder="从"
                          aria-label={`${condition.desc} 从`}
                          value={draftValues[condition.serialNo] ?? ''}
                          onChange={(event) => setDraftValues((current) => ({ ...current, [condition.serialNo]: event.target.value }))}
                        />
                        <input
                          className="form-control form-control-sm erp-query-range"
                          placeholder="到"
                          aria-label={`${condition.desc} 到`}
                          value={draftValuesTo[condition.serialNo] ?? ''}
                          onChange={(event) => setDraftValuesTo((current) => ({ ...current, [condition.serialNo]: event.target.value }))}
                        />
                      </>
                    )}
                    {condition.type === 2 && (
                      <select
                        className="form-select form-select-sm"
                        aria-labelledby={labelId}
                        value={draftValues[condition.serialNo] ?? ''}
                        onChange={(event) => setDraftValues((current) => ({ ...current, [condition.serialNo]: event.target.value }))}
                      >
                        <option value="">全部</option>
                        {condition.options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </select>
                    )}
                    {condition.type === 3 && (
                      <DataSelectCondition
                        moduleId={moduleId}
                        reportId={reportId}
                        condition={condition}
                        labelId={labelId}
                        value={draftValues[condition.serialNo] ?? ''}
                        onChange={(value) => setDraftValues((current) => ({ ...current, [condition.serialNo]: value }))}
                      />
                    )}
                    {condition.type === 5 && (
                      <DataMultiSelectCondition
                        moduleId={moduleId}
                        condition={condition}
                        labelId={labelId}
                        value={draftValues[condition.serialNo] ?? ''}
                        onChange={(value) => setDraftValues((current) => ({ ...current, [condition.serialNo]: value }))}
                      />
                    )}
                    {condition.type === 4 && (
                      <div className="d-flex flex-wrap gap-2 small" role="group" aria-labelledby={labelId}>
                        {condition.options.map((option) => (
                          <label className="form-check" key={option.value}>
                            <input
                              className="form-check-input"
                              type="checkbox"
                              checked={(draftValues[condition.serialNo] ?? '').split(',').includes(option.value)}
                              onChange={(event) => {
                                const current = (draftValues[condition.serialNo] ?? '').split(',').filter(Boolean)
                                const next = event.target.checked ? [...current, option.value] : current.filter((item) => item !== option.value)
                                setDraftValues((state) => ({ ...state, [condition.serialNo]: next.join(',') }))
                              }}
                            />
                            <span className="form-check-label">{option.label}</span>
                          </label>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </Modal>
      )}
    </div>
  )
}

function DataSelectCondition({ moduleId, reportId, condition, labelId, value, onChange }: { moduleId: string; reportId: string; condition: ReportCondition; labelId: string; value: string; onChange: (value: string) => void }) {
  const options = useQuery({
    queryKey: ['report', moduleId, 'condition-options', condition.serialNo, reportId],
    // 带上报表身份：一模块多报表时，选项可能随报表的数据源不同（丢掉它就等于按默认报表回答）
    queryFn: () => apiClient.get<ReportOption[]>(`/reports/${moduleId}/condition-options/${condition.serialNo}${reportId ? `?reportId=${encodeURIComponent(reportId)}` : ''}`),
    enabled: condition.selectSource != null,
  })
  return (
    <select className="form-select form-select-sm" aria-labelledby={labelId} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">全部</option>
      {(options.data ?? []).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  )
}

/**
 * F_TYPE 5 数据源多选：选项来自数据源（condition-options 接口，同 type 3），
 * 取值为逗号分隔的实际值（同 type 4 固定多选语义）。
 */
function DataMultiSelectCondition({ moduleId, condition, labelId, value, onChange }: { moduleId: string; condition: ReportCondition; labelId: string; value: string; onChange: (value: string) => void }) {
  const options = useQuery({
    queryKey: ['report', moduleId, 'condition-options', condition.serialNo],
    queryFn: () => apiClient.get<ReportOption[]>(`/reports/${moduleId}/condition-options/${condition.serialNo}`),
    enabled: condition.selectSource != null,
  })
  const selected = value.split(',').filter(Boolean)
  return (
    <div className="d-flex flex-wrap gap-2 small" role="group" aria-labelledby={labelId}>
      {(options.data ?? []).map((option) => (
        <label className="form-check" key={option.value}>
          <input
            className="form-check-input"
            type="checkbox"
            checked={selected.includes(option.value)}
            onChange={(event) => {
              const next = event.target.checked ? [...selected, option.value] : selected.filter((item) => item !== option.value)
              onChange(next.join(','))
            }}
          />
          <span className="form-check-label">{option.label}</span>
        </label>
      ))}
    </div>
  )
}

/** 读取本地列显隐（按模块 + 报表）。解析失败或未存过返回 null。 */
function readStoredColumns(key: string): string[] | null {
  try {
    const raw = window.localStorage.getItem(key)
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((item): item is string => typeof item === 'string')
  } catch {
    return null
  }
}

/** 写入本地列显隐；隐私模式/配额受限时静默降级（仅本次会话生效）。 */
function storeColumns(key: string, visibleKeys: string[]): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(visibleKeys))
  } catch {
    // 忽略：列显隐是本地偏好，写不进去不影响本次使用
  }
}
