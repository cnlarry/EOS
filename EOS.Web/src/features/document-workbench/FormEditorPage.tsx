import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { CellContext, ColumnDef, RowSelectionState, SortingState } from '../../lib/tanstackTable'
import { Component, createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useCloseTab, useOpenTab } from '../../components/layout/WorkspaceNavContext'
import { IconPlayerPlay, IconPlus, IconTableImport, IconTrash } from '@tabler/icons-react'
import { EmptyState, ErrorState, LoadingState } from '../../components/common/AsyncState'
import { Button } from '../../components/ui/Button'
import { Modal } from '../../components/ui/Modal'
import { useToast } from '../../components/ui/toastContext'
import { ErpCommandBar, type ErpCommandItem } from '../../components/common/ErpCommandBar'
import { ErpSplitHandle } from '../../components/common/ErpSplitHandle'
import { ErpBooleanSwitch } from '../../components/common/ErpBooleanSwitch'
import { useVerticalSplit } from '../../hooks/useVerticalSplit'
import { useAuth } from '../auth/authContext'
import { ResponsiveFormToolbar } from './ResponsiveFormToolbar'
import { ErpTable, type RangeActionInfo, type RangePasteInfo } from '../../components/common/ErpTable'
import { parseClipboardGrid } from '../../components/common/tableClipboard'
import { moveCursor, type GridMove } from './detailGridNav'
import { UnifiedChooser, type UnifiedChooserRow } from '../../components/common/UnifiedChooser'
import { useMenuPlacement } from '../../components/common/useMenuPlacement'
import { useFormBreadcrumb } from '../../components/layout/FormBreadcrumbContext'
import { useTabDirty, useTabKind } from '../../components/layout/workspaceDirty'
import {
  clearServerNotice,
  reportDirtyFields,
  reportServerNotice,
  type SituationDirtyField,
} from '../assistant/situationSource'
import { AttachmentDialog } from './AttachmentDialog'
import { DocumentWorkbenchPage } from './DocumentWorkbenchPage'
import { WorkflowTimeline, type WorkflowTimelineRow } from '../workflow/WorkflowTimeline'
import { parseWorkbenchKey, workbenchAction, workbenchCopy, workbenchEdit, workbenchList, workbenchNew, workbenchView } from './workbenchPath'
import { apiClient } from '../../services/api'
import { ApiError } from '../../types/api'
import { assistantPrefillKey, formDialogSizeKey, formSplitKey } from '../../lib/storageKeys'
import { FormFieldRenderer, type ChooserAnchor } from './FormFieldRenderer'
import { FieldHelp } from './FieldHelp'
import { pairDisplayLines, pairFields, pairHeaderLabel } from './listPairing'
import { ErpDetailTabsHeader } from '../../components/common/ErpDetailTabs'
import { DetailImportDialog } from './DetailImportDialog'
import { ChooserSourceMenu } from './ChooserSourceMenu'
import { LifecycleInfoBlock, LifecycleStatusBar, type LifecycleHistoryEntry } from './LifecycleInfo'
import { LIFECYCLE_KEYS } from './lifecycleKeys'
import type { FormChooserSource, FormDefinition, FormFieldDefinition } from './formDefinition'
import { alignClass, formatFieldValue } from './fieldFormat'
import { packFormSections, resolveTabColumns } from './formLayout'
import { clampDialogSize, clearStoredDialogSize, normalizeFormOpenMode, readDialogShellHint, readStoredDialogSize, resolveDialogSize, writeStoredDialogSize, type DialogSize } from './formOpenMode'
import { fieldVariant } from './formFieldKind'
import { validateDetailRows, validateField, validateMasterFields, type FieldErrors, type NumericContext } from './formValidation'
import { buildViewToolbarItems } from './formToolbar'
import { useDocumentActionRunner } from './documentActionRunner'
import { AMOUNT_COLUMN_KEYS, AMOUNT_TRIGGER_KEYS, previewDetailAmount, previewMasterAmounts } from './amountCalculator'
import { describeApiError } from '../../lib/errors'
import { isBooleanFieldType } from '../../lib/fieldTypes'
import {
  buildKey, canonicalizeDecimalValue, chooserTitle, describeError, detailControlMinWidth, detailTableRows, emptyValue, extractDocNo, isUserWritableField, newIdempotencyKey,
  parseReturnItems, readDetailChooserSources,
  summarizeFieldErrors, withDetailChooserSource, writableFields, type DetailGridRow, type DetailTableSaveRequest, type RecordBundle, type RecordSaveResponse, type SaveRecordRequest,
} from './formEditorUtils'

/** 明细视图排序（快照）：返回按字段排序的物理行序。仅在切换排序/增删行时重算，编辑中不随值漂移。 */
function sortDetailIndices(rows: Record<string, string>[], key: string, dir: 1 | -1): number[] {
  const indices = rows.map((_, index) => index)
  indices.sort((a, b) => {
    const va = rows[a][key] ?? ''
    const vb = rows[b][key] ?? ''
    const na = Number(va)
    const nb = Number(vb)
    const numeric = va !== '' && vb !== '' && !Number.isNaN(na) && !Number.isNaN(nb)
    const cmp = numeric ? na - nb : String(va).localeCompare(String(vb), 'zh-CN', { numeric: true })
    return cmp * dir
  })
  return indices
}

/**
 * 失焦校验结论：只对**带正则**的字段给结论（其余字段的即时校验在保存时统一做）。
 * 判定仍是服务端那一份（formValidation.evaluateField）：空值先按必填判，不需要填的空值直接放过，
 * 有值才比对正则——所以不会出现"前端放过、保存被服务端拒"的两套口径。
 */
function blurVerdict(field: FormFieldDefinition, value: string): string | null {
  return field.regex || field.minValue || field.maxValue ? validateField(field, value) : null
}

/** 错误表增删一条：没有错误就删键（错误表里不留空串，保存前的"有错即拦"据此判定） */
function withFieldError(errors: FieldErrors, key: string, message: string | null): FieldErrors {
  const next = { ...errors }
  if (message) next[key] = message
  else delete next[key]
  return next
}

/** 多来源选择器菜单：条目与高度的估算（每项约 28px + 上下内边距），据此决定从按钮下方还是上方弹出。 */
const SOURCE_MENU_MARGIN = 8
function estimateSourceMenuHeight(count: number): number {
  return 44 + count * 28
}

/**
 * 来源菜单的弹出方向：默认从按钮下方弹出；下方放不下（字段贴近屏幕下缘）且上方放得下时改从上方弹出。
 * 只在打开的那一刻判定——菜单高度与锚点位置此后不再变化。
 */
function sourceMenuDirection(anchor: ChooserAnchor, count: number): 'up' | 'down' {
  const height = estimateSourceMenuHeight(count)
  if (anchor.bottom + height <= window.innerHeight - SOURCE_MENU_MARGIN) return 'down'
  if (anchor.top - height >= SOURCE_MENU_MARGIN) return 'up'
  return 'down'
}

/** 按单审批历史时间线行（/workflow/{moduleId}/history 返回）：task=审批动作 / confirm=流程完成确认。 */
interface WorkflowHistoryRow {
  kind: 'task' | 'confirm'
  step: string
  stepDesc: string
  approver: string | null
  state: string
  message: string | null
  date: string | null
}

/**
 * 弹窗壳（打开方式=弹窗）：窗体尺寸与标题都由模块定义给出。
 * 定义重取期间沿用上一次已知的值，窗体不因加载态而收掉再弹出。
 */
interface FormDialogShell {
  title: string
  width: number
  height: number
}

/**
 * 模块 → 弹窗壳 的进程内记忆。
 * 「列表 → 新增/编辑」「浏览 → 编辑」都会重新挂载本页（路由不同、组件实例不同），
 * 没有这份记忆时每次挂载都要等定义到达才知道用哪个容器，中间会闪一下**整页**加载态
 * （弹窗一收一放，看着像在抖）。**写入权始终是服务端定义**：定义一到就用它覆盖本记忆，
 * 所以改完打开方式/尺寸并发布后，最迟一次定义返回就切到新容器。
 */
interface NumberReservationResponse {
  number: string | null
  billField: string | null
  billTypeField?: string | null
  billType?: string | null
  expiresAt?: string | null
}
interface ReservedNumber {
  number: string
  billField: string
}
/** 同一表单上下文的在途预占请求（StrictMode 双挂载 / 重复渲染复用同一次请求，不占两个号）。 */
const reservationRequests = new Map<string, Promise<NumberReservationResponse | null>>()
/** 离开新增/复制页时延迟释放预占号：StrictMode 假卸载后立刻重挂载可取消。 */
const scheduledNumberReleases = new Map<string, number>()

function requestNumberReservation(moduleId: string, contextKey: string): Promise<NumberReservationResponse | null> {
  const existing = reservationRequests.get(contextKey)
  if (existing) return existing
  const request = apiClient.post<NumberReservationResponse>(`/document-workbench/${moduleId}/reserve-number`, {})
    .catch(() => null)
    .then(result => {
      reservationRequests.delete(contextKey)
      return result
    })
  reservationRequests.set(contextKey, request)
  return request
}

function cancelScheduledNumberRelease(contextKey: string) {
  const timer = scheduledNumberReleases.get(contextKey)
  if (timer !== undefined) {
    window.clearTimeout(timer)
    scheduledNumberReleases.delete(contextKey)
  }
}

function scheduleNumberRelease(contextKey: string, moduleId: string, number: string) {
  cancelScheduledNumberRelease(contextKey)
  const timer = window.setTimeout(() => {
    scheduledNumberReleases.delete(contextKey)
    apiClient.post(`/document-workbench/${moduleId}/release-number`, { number }).catch(() => undefined)
  }, 800)
  scheduledNumberReleases.set(contextKey, timer)
}

const dialogShellMemory = new Map<string, FormDialogShell | null>()

/**
 * 浏览态工具条**优先常显**的动作键（`back` 单独优先级最高）。
 * 其余动作收进「更多」：把十来个按钮塞进一行既拥挤又难点，而它们要么低频
 * （打印/报表/结案），要么本来就开自己的窗体（附件/审批历史/复制）。
 */
const PRIMARY_ACTION_KEYS = new Set(['new', 'edit', 'delete', 'approve', 'deapprove'])

/**
 * 底图专用错误边界：底图只是"弹窗浮在工作台上"的观感层。它自身出问题（拿不到外壳上下文等）
 * 绝不能把表单一起带走——失败就退化成不渲染底图，表单照常可用。
 */
class FormDialogUnderlayBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? null : this.props.children
  }
}

/** 当前表单的一张明细表（渲染/校验/保存要用的最小元数据） */
interface DetailTableMeta {
  tableId: string
  displayTitle: string
  fields: FormFieldDefinition[]
  detailNoFields: string
  detailImportEnabled: boolean
}

/**
 * 明细表清单：唯一来源是 detailTables（多明细表模型，无明细为空数组）。
 * 单明细模块也由服务端按同一结构下发一张表，不再从首表投影合成。
 */
function resolveDetailTables(form: FormDefinition | undefined | null): DetailTableMeta[] {
  if (!form || !form.detailTables || form.detailTables.length === 0) return []
  return form.detailTables.map(table => ({
    tableId: table.tableId,
    displayTitle: table.displayTitle || table.title || table.tableId,
    fields: table.fields,
    detailNoFields: table.detailNoFields ?? '',
    detailImportEnabled: table.detailImportEnabled,
  }))
}

interface MasterFieldProps {
  field: FormFieldDefinition
  value: string
  error?: string
  bare: boolean
  viewing: boolean
  canSetup: boolean
  masterAmountLocked: boolean
  /** 本字段正展开来源菜单时为其字段键（按钮与菜单连成一体） */
  chooserMenuKey: string | null
  chooserMenuDirection: 'down' | 'up'
  onFieldChange: (key: string, value: string) => void
  onOpenChooser: (field: FormFieldDefinition, anchor: ChooserAnchor) => void
  onFieldSetup: (field: FormFieldDefinition, x: number, y: number) => void
  onFieldBlur: (field: FormFieldDefinition, value: string) => void
}

/** 主表单字段 memo 单元：仅字段值/错误/可见性等变化时才重渲染，阻断键入时无关字段的级联更新 */
const MasterField = memo(function MasterField({ field, value, error, bare, viewing, canSetup, masterAmountLocked, chooserMenuKey, chooserMenuDirection, onFieldChange, onOpenChooser, onFieldSetup, onFieldBlur }: MasterFieldProps) {
  const effective = masterAmountLocked && AMOUNT_COLUMN_KEYS.has(field.key.toUpperCase()) ? { ...field, isReadonly: true } : field
  return (
    <FormFieldRenderer
      field={effective}
      value={value}
      error={error}
      viewing={viewing}
      onChange={next => onFieldChange(field.key, next)}
      onChoose={onOpenChooser}
      onFieldSetup={canSetup ? onFieldSetup : undefined}
      bare={bare}
      chooserMenuKey={chooserMenuKey}
      chooserMenuDirection={chooserMenuDirection}
      onFieldBlur={onFieldBlur}
    />
  )
})

interface MasterFormGridProps {
  form: FormDefinition
  activeTabNo: number
  hasTabs: boolean
  masterValues: Record<string, string>
  fieldErrors: FieldErrors
  viewing: boolean
  canSetup: boolean
  masterAmountLocked: boolean
  /** 当前页签的栅格列数（页签级事实，由外层按 activeTabNo 解析好传进来，见 resolveTabColumns） */
  columns: number
  /** 正展开来源菜单的主表字段键 + 弹出方向（按钮与菜单连成一体） */
  chooserMenuKey: string | null
  chooserMenuDirection: 'down' | 'up'
  onFieldChange: (key: string, value: string) => void
  onOpenChooser: (field: FormFieldDefinition, anchor: ChooserAnchor) => void
  onFieldSetup: (field: FormFieldDefinition, x: number, y: number) => void
  onFieldBlur: (field: FormFieldDefinition, value: string) => void
}

/** 主表字段网格（memo）：细节随主表值/错误变化时才重渲染，与明细网格相互隔离 */
const MasterFormGrid = memo(function MasterFormGrid({ form, activeTabNo, hasTabs, columns, masterValues, fieldErrors, viewing, canSetup, masterAmountLocked, chooserMenuKey, chooserMenuDirection, onFieldChange, onOpenChooser, onFieldSetup, onFieldBlur }: MasterFormGridProps) {
  /** 主表 Enter 下一字段（textarea/select/checkbox/日期原生控件不拦截） */
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (viewing || event.key !== 'Enter') return
    const target = event.target as HTMLElement
    if (target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.tagName === 'BUTTON') return
    const inputType = (target as HTMLInputElement).type
    if (inputType === 'checkbox' || inputType === 'date' || inputType === 'datetime-local') return
    event.preventDefault()
    const focusables = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('input.form-control:not([disabled]), select.form-select:not([disabled])'),
    )
    const index = focusables.indexOf(target)
    ;(focusables[index + 1] ?? focusables[0])?.focus()
  }
  const visibleMaster = useMemo(() => form.masterFields.filter(field => field.isVisible), [form])
  // 有页签时只摆当前页签的字段；栅格列数取**该页签**的列数（外层已按 activeTabNo 解析好）
  const tabFields = useMemo(
    () => visibleMaster.filter(field => !hasTabs || field.tabNo === activeTabNo),
    [visibleMaster, hasTabs, activeTabNo],
  )
  // 整节单栅格 + 显式装箱：排布规则与设计态**共用同一份**（packFormSections），
  // 否则"设计态看着是一行、运行态变成两行"。生命周期字段已由服务端分流到固定区，
  // 不进入本段——这里只排业务字段，三种状态的字段位置才一致。
  // 装箱是 O(n²) 的排布计算，必须只在字段集/列数变化时重算，不能随每次键入重跑。
  const sections = useMemo(
    () => packFormSections(tabFields, columns, { fillHoles: true }),
    [tabFields, columns],
  )
  const renderCell = (cell: FormFieldDefinition[]) => {
    const [main, ...companions] = cell
    if (companions.length === 0) {
      return (
        <MasterField
          key={main.key}
          field={main}
          value={masterValues[main.key] ?? ''}
          error={fieldErrors[main.key]}
          bare={false}
          viewing={viewing}
          canSetup={canSetup}
          masterAmountLocked={masterAmountLocked}
          chooserMenuKey={chooserMenuKey}
          chooserMenuDirection={chooserMenuDirection}
          onFieldChange={onFieldChange}
          onOpenChooser={onOpenChooser}
          onFieldSetup={onFieldSetup}
          onFieldBlur={onFieldBlur}
        />
      )
    }
    const isBoolean = main.dataType.toLowerCase().includes('bit')
    const groupTitle = main.cellTitle?.trim() || main.label
    const allBoolean = [main, ...companions].every(field => (field.dataType ?? '').toLowerCase().includes('bit'))
    if (allBoolean) {
      const messages = [...new Set([main, ...companions].map(field => fieldErrors[field.key]).filter((message): message is string => Boolean(message)))]
      return (
        <div key={main.key} className="erp-form-cell">
          <div className="erp-form-label-row">
            <label
              className="erp-form-label"
              title={groupTitle}
              onContextMenu={canSetup ? event => { event.preventDefault(); onFieldSetup(main, event.clientX, event.clientY) } : undefined}
            >
              {groupTitle}
            </label>
            {main.help ? <FieldHelp help={main.help} label={groupTitle} /> : null}
          </div>
          <div className="erp-form-cell-controls erp-boolean-group" role="group" aria-label={groupTitle}>
            {[main, ...companions].map(field => {
              const value = masterValues[field.key] ?? ''
              const checked = value === '1' || value === 'true'
              const disabled = viewing || field.isReadonly || field.serverFilled || field.isVirtual
              return (
                <span
                  key={field.key}
                  className="erp-boolean-group-option"
                  data-field-key={field.key}
                  onContextMenu={canSetup ? event => { event.preventDefault(); onFieldSetup(field, event.clientX, event.clientY) } : undefined}
                >
                  <ErpBooleanSwitch
                    checked={checked}
                    disabled={disabled}
                    label={field.label}
                    invalid={Boolean(fieldErrors[field.key])}
                    showState={false}
                    showLabel
                    compact
                    onChange={next => {
                      if (!disabled) onFieldChange(field.key, next ? '1' : '0')
                    }}
                  />
                </span>
              )
            })}
          </div>
          {messages.length > 0 ? <div className="invalid-feedback d-block">{messages.join('；')}</div> : null}
        </div>
      )
    }
    return (
      <div key={main.key} className="erp-form-cell">
        <div className="erp-form-label-row">
          <label
            className="erp-form-label"
            title={groupTitle}
            onContextMenu={canSetup ? event => { event.preventDefault(); onFieldSetup(main, event.clientX, event.clientY) } : undefined}
          >
            {groupTitle}{!isBoolean && !main.isReadonly && !main.serverFilled && main.isRequired ? ' *' : ''}
          </label>
          {main.help ? <FieldHelp help={main.help} label={groupTitle} /> : null}
        </div>
        <div className={`erp-form-cell-controls${companions.length === 1 ? ' is-pair' : ''}`}>
          {[main, ...companions].map(field => (
            <MasterField
              key={field.key}
              field={field}
              value={masterValues[field.key] ?? ''}
              error={fieldErrors[field.key]}
              bare
              viewing={viewing}
              canSetup={canSetup}
              masterAmountLocked={masterAmountLocked}
              chooserMenuKey={chooserMenuKey}
              chooserMenuDirection={chooserMenuDirection}
              onFieldChange={onFieldChange}
              onOpenChooser={onOpenChooser}
              onFieldSetup={onFieldSetup}
              onFieldBlur={onFieldBlur}
            />
          ))}
        </div>
      </div>
    )
  }
  return (
    <div className={`erp-form-grid${viewing ? ' is-viewing' : ''}`} onKeyDown={handleKeyDown}>
      {sections.map((section, sectionIndex) => (
        <section className="erp-form-group" key={section.title ?? `default-${sectionIndex}`}>
          {section.title ? <div className="erp-form-group-title">{section.title}</div> : null}
          <div
            className="erp-form-row"
            style={{ '--erp-form-cols': columns, gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } as CSSProperties}
          >
            {section.cells.map(({ cell, placement }) => (
              <div
                key={cell[0].key}
                className="erp-form-slot"
                style={{ gridColumn: `${placement.col} / span ${placement.span}`, gridRow: `${placement.row} / span ${placement.rowSpan}` }}
              >
                {renderCell(cell)}
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  )
})

interface DetailFieldCellProps {
  field: FormFieldDefinition
  value: string
  error?: string
  index: number
  chooserMenuKey: string | null
  chooserMenuDirection: 'down' | 'up'
  onFieldChange: (index: number, key: string, value: string) => void
  onChoose: (index: number, field: FormFieldDefinition, anchor: ChooserAnchor) => void
  onFieldBlur: (index: number, field: FormFieldDefinition, value: string) => void
}

/** 明细格 memo 单元：输入一个格子时其余行/格不重渲染（仅编辑态使用） */
const DetailFieldCell = memo(function DetailFieldCell({ field, value, error, index, chooserMenuKey, chooserMenuDirection, onFieldChange, onChoose, onFieldBlur }: DetailFieldCellProps) {
  return (
    <FormFieldRenderer
      field={field}
      value={value}
      error={error}
      onChange={next => onFieldChange(index, field.key, next)}
      onChoose={(choosable, anchor) => onChoose(index, choosable, anchor)}
      bare
      chooserMenuKey={chooserMenuKey}
      chooserMenuDirection={chooserMenuDirection}
      onFieldBlur={(blurred, next) => onFieldBlur(index, blurred, next)}
    />
  )
})

/** 明细编辑格的运行期数据：按列键查字段，其余为网格级状态与回调。 */
interface DetailEditContextValue {
  fields: Map<string, FormFieldDefinition>
  companions: Map<string, FormFieldDefinition>
  errors: FieldErrors[]
  chooserMenuKey: string | null
  chooserMenuDirection: 'down' | 'up'
  onFieldChange: (index: number, key: string, value: string) => void
  onChoose: (index: number, field: FormFieldDefinition, anchor: ChooserAnchor) => void
  onFieldBlur: (index: number, field: FormFieldDefinition, value: string) => void
}

const DetailEditContext = createContext<DetailEditContextValue | null>(null)

/**
 * 明细编辑格：表格列的 `cell` 就是 React 的元素类型，写成行内箭头函数则每次渲染都是新身份，
 * React 据此把整格卸载重挂，正在输入的控件随之失焦（表现为每敲一个字符都要重新点一下）。
 * 故 cell 固定为模块级组件，运行期数据（错误、来源菜单、回调）经 context 下发。
 */
const DetailEditCell = ({ row, column }: CellContext<DetailGridRow, unknown>) => {
  const context = useContext(DetailEditContext)
  const field = context?.fields.get(column.id)
  if (!context || !field) return null
  const index = row.original.__index
  return (
    <DetailFieldCell
      field={field}
      value={String(row.original[field.key] ?? '')}
      error={context.errors[index]?.[field.key]}
      index={index}
      chooserMenuKey={context.chooserMenuKey}
      chooserMenuDirection={context.chooserMenuDirection}
      onFieldChange={context.onFieldChange}
      onChoose={context.onChoose}
      onFieldBlur={context.onFieldBlur}
    />
  )
}

/** 明细复合格：主字段控件 + 从字段静态展示（按合并后的列集合粘贴/换格） */
const DetailPairCell = ({ row, column }: CellContext<DetailGridRow, unknown>) => {
  const context = useContext(DetailEditContext)
  const main = context?.fields.get(column.id)
  if (!context || !main) return null
  const companion = context.companions.get(column.id)
  const index = row.original.__index
  const companionText = companion
    ? formatFieldValue(row.original[companion.key], companion.dataType, companion.displayFormat)
    : ''
  return (
    <div className="erp-detail-pair-cell">
      <DetailFieldCell
        field={main}
        value={String(row.original[main.key] ?? '')}
        error={context.errors[index]?.[main.key]}
        index={index}
        chooserMenuKey={context.chooserMenuKey}
        chooserMenuDirection={context.chooserMenuDirection}
        onFieldChange={context.onFieldChange}
        onChoose={context.onChoose}
        onFieldBlur={context.onFieldBlur}
      />
      {companion ? (
        <span className="erp-detail-pair-companion" title={companionText || undefined}>
          {companionText || '—'}
        </span>
      ) : null}
    </div>
  )
}

interface DetailFormGridProps {
  form: FormDefinition
  detailRows: Record<string, string>[]
  detailErrors: FieldErrors[]
  sortedIndices: number[] | null
  detailSort: { key: string; dir: 1 | -1 } | null
  selectedDetailRows: Set<number>
  viewing: boolean
  /** 子表标题栏右侧的扩展位：浏览态放明细级自定义按钮，编辑态该位置是「新增一行/删除所选」。 */
  actions?: ReactNode
  /** 主表单 / 明细之间的高度分配（`useVerticalSplit.bottomStyle`）：拖过才给，未拖过沿用样式默认。 */
  style?: CSSProperties
  storageKey: string
  detailTabs?: { table: string; title: string }[]
  activeDetailTable?: string | null
  onSelectDetailTable?: (table: string) => void
  onAddRow: () => void
  onImportDetail?: () => void
  onRemoveSelected: () => void
  /** 正展开来源菜单的明细字段键 + 弹出方向（按钮与菜单连成一体） */
  chooserMenuKey: string | null
  chooserMenuDirection: 'down' | 'up'
  onFieldChange: (index: number, key: string, value: string) => void
  onChoose: (index: number, field: FormFieldDefinition, anchor: ChooserAnchor) => void
  onFieldBlur: (index: number, field: FormFieldDefinition, value: string) => void
  onSortChange: (next: SortingState) => void
  onSelectionChange: (next: RowSelectionState) => void
  onResize: (fieldKey: string, width: number) => void
  /** 区域粘贴：行号/列键都是"当前视图顺序"，由外层换算成物理行 */
  onPasteRange?: (info: RangePasteInfo) => void
  onClearRange?: (info: RangeActionInfo) => void
  onFillDown?: (info: RangeActionInfo) => void
}

/**
 * 明细行的可录入控件（文本/数值、下拉、复选，以及字段自带的选择器按钮）。
 *
 * 选择器按钮算同一格的一部分：键盘用户必须还能用 Tab 走到它（否则带选择器的字段
 * 只剩下鼠标一条路）。它排在字段输入框之后，顺序与 DOM 一致。
 */
const DETAIL_CONTROL_SELECTOR = [
  'input.form-control:not([disabled])',
  'select.form-select:not([disabled])',
  'input.form-check-input:not([disabled])',
  'button.erp-chooser-btn:not([disabled])',
].join(', ')

function detailRowControls(row: HTMLTableRowElement): HTMLElement[] {
  return Array.from(row.querySelectorAll<HTMLElement>(DETAIL_CONTROL_SELECTOR))
}

function detailBodyRows(tbody: HTMLTableSectionElement): HTMLTableRowElement[] {
  return Array.from(tbody.querySelectorAll<HTMLTableRowElement>('tr[data-order-id]'))
}

/** 聚焦某行某列的可录入控件；行尚未渲染（刚新增，状态还没来得及画出来）时等下一帧重试 */
function focusDetailCell(tbody: HTMLTableSectionElement, rowIndex: number, colIndex: number, attempt = 0) {
  const row = detailBodyRows(tbody)[rowIndex]
  const control = row ? detailRowControls(row)[colIndex] : undefined
  if (control) {
    control.focus()
    return
  }
  if (attempt >= 5) return
  window.setTimeout(() => focusDetailCell(tbody, rowIndex, colIndex, attempt + 1), 16)
}

/** 明细网格里把按键翻译成一次格子移动；返回 null 表示这个键归控件自己（输入、下拉、日期选择） */
function gridMoveOf(event: ReactKeyboardEvent, target: HTMLElement): GridMove | null {
  const inputType = target instanceof HTMLInputElement ? target.type : ''
  const textLike = target instanceof HTMLInputElement && (inputType === 'text' || inputType === '')
  switch (event.key) {
    case 'Tab':
      return event.shiftKey ? 'prev' : 'next'
    case 'Enter':
    case ' ':
      // 选择器按钮上的 Enter/空格是"打开选择器"，不能被当成换格
      if (target instanceof HTMLButtonElement) return null
      if (event.key === ' ') return null
      if (target.tagName === 'TEXTAREA') return null
      if (inputType === 'checkbox' || inputType === 'date' || inputType === 'datetime-local') return null
      return event.shiftKey ? 'up' : 'down'
    // 单行文本框里的上下键本来什么也不做；接管成"上一格/下一格"才是 Excel 的手感。
    // 下拉与多行文本必须保留原生行为（前者选值、后者移光标）。
    case 'ArrowDown':
      return textLike ? 'down' : null
    case 'ArrowUp':
      return textLike ? 'up' : null
    default:
      return null
  }
}

/** 明细卡（memo）：主表字段输入等不涉及明细行的状态变化时不重渲染；浏览态只读展示，不提供增删入口 */
const DetailFormGrid = memo(function DetailFormGrid({ form, detailRows, detailErrors, sortedIndices, detailSort, selectedDetailRows, viewing, actions, style, storageKey, detailTabs, activeDetailTable, onSelectDetailTable, onAddRow, onImportDetail, onRemoveSelected, chooserMenuKey, chooserMenuDirection, onFieldChange, onChoose, onFieldBlur, onSortChange, onSelectionChange, onResize, onPasteRange, onClearRange, onFillDown }: DetailFormGridProps) {
  /**
   * 明细网格键盘：Enter/Shift+Enter 上下格、Tab/Shift+Tab 左右格（行尾折行）、
   * 上下方向键在单行文本框里也走格子；Enter 越过末行时新增一行并落光标。
   *
   * 两处刻意保留原生行为：
   * - **Tab 走到末格就交还浏览器**：拦住它会让键盘用户在明细里出不来（键盘陷阱）；
   * - 方向键到边界就停，不新增行（Excel 也是到底为止）。
   *
   * 这里的按键必须 `stopPropagation`：外壳 `ErpTable` 也有方向键/Enter 的行导航，
   * 不拦住的话移动格子的同时还会把"活动行"挪走并滚动视图。
   */
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (viewing) return
    const target = event.target as HTMLElement
    const isControl = target instanceof HTMLInputElement || target instanceof HTMLSelectElement
      || (target instanceof HTMLButtonElement && target.classList.contains('erp-chooser-btn'))
    if (!isControl) return
    const row = target.closest('tr')
    const tbody = target.closest('tbody')
    if (!row || !tbody) return
    const rows = detailBodyRows(tbody as HTMLTableSectionElement)
    const rowIndex = rows.indexOf(row as HTMLTableRowElement)
    const controls = detailRowControls(row as HTMLTableRowElement)
    const colIndex = controls.indexOf(target)
    if (rowIndex < 0 || colIndex < 0) return
    const move = gridMoveOf(event, target)
    if (!move) return
    const result = moveCursor(
      { row: rowIndex, col: colIndex },
      move,
      rows.length,
      (index) => {
        const candidate = rows[index]
        return candidate ? detailRowControls(candidate).length : 0
      },
      move === 'down',
    )
    // 无处可去：不 preventDefault，把 Tab 还给浏览器（焦点继续往后走，不制造键盘陷阱）
    if (!result.appendRow && !result.cursor) return
    event.preventDefault()
    event.stopPropagation()
    if (result.appendRow) onAddRow()
    if (result.cursor) focusDetailCell(tbody as HTMLTableSectionElement, result.cursor.row, result.cursor.col)
  }

  const visibleDetail = useMemo(() => form.detailFields.filter(field => field.isVisible), [form])
  // 明细复合格只在浏览态成对展示（名称在上、编号在下）；表内编辑不合并列：
  // 每列各自是独立可编辑的字段（含各自的选择器按钮），不被合并列挤成"主字段控件 + 从字段只读文本"。
  // 复合格定义（CELL_GROUP/CELL_ROLE/CELL_TITLE）与浏览态成对展示保留，供后续明细场景使用。
  const pairedDetail = useMemo(
    () => (viewing ? pairFields(visibleDetail) : visibleDetail.map(main => ({ main, companion: null }))),
    [visibleDetail, viewing],
  )
  const editContext: DetailEditContextValue = useMemo(() => ({
    fields: new Map(visibleDetail.map(field => [field.key, field])),
    companions: new Map(pairedDetail.filter(pair => pair.companion != null).map(pair => [pair.main.key, pair.companion!])),
    errors: detailErrors,
    chooserMenuKey,
    chooserMenuDirection,
    onFieldChange,
    onChoose,
    onFieldBlur,
  }), [visibleDetail, pairedDetail, detailErrors, chooserMenuKey, chooserMenuDirection, onFieldChange, onChoose, onFieldBlur])
  const viewIndices = useMemo(
    () => (sortedIndices && sortedIndices.length === detailRows.length
      ? sortedIndices
      : detailRows.map((_, index) => index)),
    [sortedIndices, detailRows],
  )
  const rowSelection = useMemo(
    () => Object.fromEntries([...selectedDetailRows].map(index => [`r${index}`, true])) as RowSelectionState,
    [selectedDetailRows],
  )
  const gridRows: DetailGridRow[] = useMemo(
    () => viewIndices.map(index => ({ __id: `r${index}`, __index: index, ...detailRows[index] })),
    [viewIndices, detailRows],
  )
  // 行键取函数必须是稳定身份：表格按它算行键去重，内联箭头函数会让这份映射每次渲染都作废
  const detailRowId = useCallback((row: DetailGridRow) => row.__id, [])
  /**
   * 区域粘贴：从当前格起按列落位，只写可录入的列（只读列原样跳过，不挤占后面的位置）。
   * 粘贴块超出末行时按需追加明细行——这正是 Excel 里"表格自动向下扩展"的手感。
   */
  const handlePaste = (event: ReactClipboardEvent<HTMLDivElement>) => {
    if (viewing || !onPasteRange) return
    const text = event.clipboardData?.getData('text/plain') ?? ''
    // 单值粘贴交给输入框自己（保留原生插入/替换行为）；带制表或换行的才当成一块数据
    if (!text.includes('\t') && !text.includes('\n')) return
    const target = event.target as HTMLElement
    const cell = target.closest('td')
    const row = target.closest('tr')
    const tbody = target.closest('tbody')
    const columnId = cell?.dataset.colId
    if (!cell || !row || !tbody || !columnId) return
    // 序号/勾选/操作列不是数据列：从这里起粘会让整块数据错位，直接不收
    if (columnId.startsWith('__') || columnId === 'select') return
    const startCol = columns.findIndex(column => column.id === columnId)
    const startRow = detailBodyRows(tbody as HTMLTableSectionElement).indexOf(row as HTMLTableRowElement)
    if (startCol < 0 || startRow < 0) return
    const grid = parseClipboardGrid(text)
    if (grid.length === 0) return
    event.preventDefault()
    onPasteRange({
      startRowIndex: startRow,
      columns: columns.slice(startCol).map(column => column.id).filter((id): id is string => Boolean(id)),
      rows: grid,
    })
  }
  // 列定义 memo：TanStack 以 columns/data 的身份判断要不要重建行模型。每次输入都新建一份
  // 列定义时，敲一个字符等于让整张明细表所有行重新实例化一遍。
  const columns = useMemo<ColumnDef<DetailGridRow, unknown>[]>(() => [
    // 浏览态不允许改明细：隐藏选择列与行操作列，只展示内容
    ...(!viewing ? [{
      id: '__check',
      enableSorting: false,
      enableHiding: false,
      meta: { className: 'erp-detail-check text-center', resizable: false, truncate: false, cellSelectable: false, minWidth: 36, frozenLeft: true, selectCell: true },
      header: ({ table }: { table: { getIsAllPageRowsSelected: () => boolean; getIsSomePageRowsSelected: () => boolean; getToggleAllPageRowsSelectedHandler: () => (event: unknown) => void } }) => (
        <input
          className="form-check-input"
          type="checkbox"
          aria-label="全选"
          checked={table.getIsAllPageRowsSelected()}
          ref={input => { if (input) input.indeterminate = table.getIsSomePageRowsSelected() }}
          onChange={table.getToggleAllPageRowsSelectedHandler()}
        />
      ),
      cell: ({ row }: { row: { getIsSelected: () => boolean; getToggleSelectedHandler: () => (event: unknown) => void; index: number } }) => (
        <input
          className="form-check-input"
          type="checkbox"
          aria-label={`选择第${row.index + 1}行`}
          checked={row.getIsSelected()}
          onChange={row.getToggleSelectedHandler()}
          onClick={event => event.stopPropagation()}
        />
      ),
    } as ColumnDef<DetailGridRow, unknown>] : []),
    {
      id: '__rowNo',
      header: '序号',
      enableSorting: false,
      enableHiding: false,
      // 与勾选列一起冻结在左侧：横向滚动看后面的列时，行号始终在，跟 Excel 的行号栏同用
      meta: { className: 'erp-detail-row-no text-center', resizable: false, truncate: false, cellSelectable: false, minWidth: 52, frozenLeft: true },
      cell: ({ row }) => <span className="text-secondary">{row.index + 1}</span>,
    },
    ...pairedDetail.map(({ main: field, companion }): ColumnDef<DetailGridRow, unknown> => {
      const isBit = isBooleanFieldType(field.dataType)
      const hasChooser = field.choosers.some(source => source.active && source.table)
      // 浏览态、虚拟列、只读/服务端填充/displayOnly 且无可用选择器的格：静态展示（不进键盘/粘贴/清空/填充）
      const staticCell = viewing || field.isVirtual || field.displayOnly || field.serverFilled
        || (field.isReadonly && !hasChooser)
      if (staticCell) {
        const formatted = (value: unknown) => formatFieldValue(value, field.dataType, field.displayFormat)
        return {
          id: field.key,
          accessorKey: field.key,
          header: pairHeaderLabel(field.label, companion, field.cellTitle ?? null),
          enableSorting: true,
          meta: {
            minWidth: field.displayLength + (companion ? companion.displayLength : 0),
            dataType: field.dataType,
            cellClassName: [
              viewing ? '' : 'erp-detail-edit-cell',
              isBit ? 'text-center' : alignClass(undefined, field.dataType),
              viewing ? '' : 'erp-detail-readonly-cell',
            ].filter(Boolean).join(' '),
            truncate: isBit ? false : undefined,
            cellSelectable: false,
            title: ({ value }) => formatted(value) || undefined,
            copyText: ({ value }) => formatted(value) || '—',
          },
          cell: ({ row }) => {
            const raw = row.original[field.key]
            if (isBit) {
              const checked = raw === true || raw === '1' || String(raw ?? '').toLowerCase() === 'true'
              return (
                <div className="d-flex justify-content-center">
                  <ErpBooleanSwitch checked={checked} disabled label={field.label} showState={false} compact />
                </div>
              )
            }
            const text = formatted(raw)
            if (companion) {
              const companionText = formatted(row.original[companion.key])
              const lines = pairDisplayLines(companionText, text)
              if (!lines.primary) return viewing ? '—' : <span className="erp-detail-readonly-cell-content erp-form-static">{'—'}</span>
              return (
                <span className="erp-detail-pair-static">
                  <span className="erp-pair-cell-main">{lines.primary}</span>
                  {lines.secondary ? <span className="erp-pair-cell-sub">{lines.secondary}</span> : null}
                </span>
              )
            }
            if (!text) return viewing ? '—' : <span className="erp-detail-readonly-cell-content erp-form-static">{'—'}</span>
            return viewing ? text : <span className="erp-detail-readonly-cell-content erp-form-static">{text}</span>
          },
        }
      }
      return {
        id: field.key,
        accessorKey: field.key,
        header: field.label,
        enableSorting: true,
        meta: { minWidth: Math.max(field.displayLength, detailControlMinWidth(field)) + (companion ? Math.min(companion.displayLength, 140) : 0), dataType: field.dataType, minWidthFloor: true, truncate: false, cellClassName: `erp-detail-edit-cell ${alignClass(undefined, field.dataType)}`.trim() },
        cell: companion ? DetailPairCell : DetailEditCell,
      }
    }),
  ], [pairedDetail, viewing])
  // 浏览态默认不显示这一排；有明细级自定义按钮（或视图排序提示）时它才是自定义按钮的落点。
  const showToolbar = !viewing || Boolean(detailSort) || Boolean(actions) || Boolean(detailTabs && detailTabs.length > 1)
  return (
    <section className="card erp-detail-card" style={style}>
      {showToolbar ? (
        <ErpDetailTabsHeader
          tabs={(detailTabs ?? []).map(tab => ({ key: tab.table, label: tab.title || tab.table }))}
          activeKey={activeDetailTable ?? null}
          onChange={key => onSelectDetailTable?.(key)}
          leading={<span className="erp-detail-tabs-single">{detailTabs?.[0]?.title || '明细'}</span>}
        >
          <div className="d-flex gap-2 flex-grow-1 align-items-center justify-content-end">
            {detailSort && <span className="small text-secondary align-self-center">视图排序（保存顺序以序号 SERIAL_NO 为准）</span>}
            {!viewing ? (
              <>
                <Button size="xs" icon={<IconPlus size={16} />} onClick={onAddRow}>新增一行</Button>
                {onImportDetail ? (
                  <Button size="xs" icon={<IconTableImport size={16} />} onClick={onImportDetail}>导入</Button>
                ) : null}
                <Button size="xs" variant="danger" icon={<IconTrash size={16} />} disabled={selectedDetailRows.size === 0} onClick={onRemoveSelected}>删除所选{selectedDetailRows.size > 0 ? ` (${selectedDetailRows.size})` : ''}</Button>
              </>
            ) : null}
            {/* 子表标题栏右侧：编辑态是「新增一行/删除所选」，浏览态改为明细级自定义按钮 */}
            {actions ? <div className="d-flex gap-2">{actions}</div> : null}
          </div>
        </ErpDetailTabsHeader>
      ) : null}
      <div className={`table-responsive${detailRows.length === 0 ? ' is-empty' : ''}`} onKeyDown={handleKeyDown} onPaste={handlePaste}>
        <DetailEditContext.Provider value={editContext}>
          <ErpTable
            columns={columns}
            data={gridRows}
            getRowId={detailRowId}
            sorting={detailSort ? [{ id: detailSort.key, desc: detailSort.dir === -1 }] : []}
            onSortingChange={onSortChange}
            rowSelection={rowSelection}
            onRowSelectionChange={onSelectionChange}
            // 浏览态只读明细可窗口化（行数多时只渲染可视区）；编辑态保留全量 DOM 供 Enter/新增行交互
            virtualize={viewing}
            resizable
            storageKey={storageKey}
            persistResize={false}
            onColumnResize={onResize}
            // 电子表格手感：拖选成块 → Ctrl+C 复制纯块 / Ctrl+V 按块粘入 / Delete 清空 / Ctrl+D 向下填充。
            // 浏览态只保留复制：写入口径一律不给（只读单据不该被粘贴/清空改动）。
            cellSelection
            onPasteRange={viewing ? undefined : onPasteRange}
            onClearRange={viewing ? undefined : onClearRange}
            onFillDown={viewing ? undefined : onFillDown}
            className={`erp-detail-grid${viewing ? '' : ' is-editing'}`}
            responsive={false}
          />
        </DetailEditContext.Provider>
        {detailRows.length === 0 && (
          <div className="erp-detail-empty-hint">
            <EmptyState
              size="compact"
              title="暂无明细数据"
              description={viewing ? '当前单据没有明细。' : '点击上方「新增一行」添加明细。'}
            />
          </div>
        )}
      </div>
    </section>
  )
})

export function FormEditorPage() {
  const params = useParams()
  const { moduleId = '' } = params
  const splat = params['*'] ?? ''
  const location = useLocation()
  const [searchParams] = useSearchParams()
  const navigate = useNavigate()
  const openTab = useOpenTab()
  const closeTab = useCloseTab()
  // 对照窗口（ADR-040 §2.6）：只承载这一张单，不提供沿列表翻动与新增/复制，返回=关闭自己
  const inRecordTab = useTabKind() === 'record'
  const queryClient = useQueryClient()
  const toast = useToast()
  const { bootstrap } = useAuth()
  /** 主表单 / 明细的高度分配：与工作台同一口径——按租户 + 用户 + 模块存本机，互不覆盖 */
  const split = useVerticalSplit(formSplitKey(
    bootstrap?.user.organization.id ?? '0',
    bootstrap?.user.id ?? 'anonymous',
    moduleId || 'unknown',
  ))
  const { setBreadcrumb } = useFormBreadcrumb()
  const wbAction = workbenchAction(location.pathname)
  const isEdit = wbAction === 'edit'
  const isView = wbAction === 'view'
  const isCopy = wbAction === 'copy'
  // 记录主键以路径段表达（主键序）：/workbench/{moduleId}/view/{k1}/{k2}；
  // API 调用仍以 ?key=[...] 传给后端（API 契约不变）。
  const keyParam = (() => {
    const pathKey = parseWorkbenchKey(splat)
    return pathKey ? JSON.stringify(pathKey) : null
  })()
  // 本模块的报表清单：浏览态工具条「报表」动作的数据源（模块级语义）。
  // 只在浏览态取，且结果当"有没有可见报表"的判据——没有就不渲染这个按钮（不是渲染后点了没反应）。
  const moduleReports = useQuery({
    queryKey: ['report', 'module-list', moduleId],
    queryFn: () => apiClient.get<{ reports: { reportId: string; reportName: string; isDefault: boolean }[] }>(
      `/report?moduleId=${moduleId}`,
    ),
    enabled: isView && moduleId !== '',
    staleTime: 60_000,
  })
  const [reportListOpen, setReportListOpen] = useState(false)
  const copyFrom = searchParams.get('copyFrom')
  // 无主键段的 view/edit 直达（如 /workbench/1405/view）重定向到列表，避免空白表单
  useEffect(() => {
    if ((isEdit || isView) && !keyParam) navigate(workbenchList(moduleId), { replace: true })
  }, [isEdit, isView, keyParam, moduleId, navigate])
  // Route state carries cross-page context: save warnings and list navigation (previous/next)
  interface ViewNavState { navKeys?: string[][]; navIndex?: number; warnings?: { code: string; message: string }[] | null }
  const locationState = (location.state ?? null) as ViewNavState | null
  const navKeys = locationState?.navKeys
  const navIndex = locationState?.navIndex
  const [warningsDismissed, setWarningsDismissed] = useState(false)
  useEffect(() => { setWarningsDismissed(false) }, [location.key])
  const warnings = isView && !warningsDismissed ? locationState?.warnings ?? null : null
  const goNeighbor = (delta: number) => {
    if (!navKeys || navIndex == null) return
    const next = navIndex + delta
    if (next < 0 || next >= navKeys.length) return
    // 相邻记录按进入浏览态时的列表当前顺序，不回退到物理顺序
    navigate(workbenchView(moduleId, navKeys[next]),
      { state: { navKeys, navIndex: next } satisfies ViewNavState })
  }
  const originalRef = useRef<Record<string, string>>({})
  // 本会话在界面上选过的来源（字段键 → 来源序号）：随保存下发，服务端据此记住
  // 「这张单的这个字段当初从哪个来源选入」；记录切换时清空，避免串到另一张单。
  const masterChooserSourcesRef = useRef<Record<string, number>>({})
  // Idempotency key = one user save intent; rotate on success/cancel, reuse on validation failure
  const idempotencyRef = useRef(newIdempotencyKey())
  const lastDetailIndexMapRef = useRef<number[]>([])
  const [reservedNumber, setReservedNumber] = useState<ReservedNumber | null>(null)
  const reservedNumberRef = useRef<ReservedNumber | null>(null)
  const numberConsumedRef = useRef(false)
  const [masterValues, setMasterValues] = useState<Record<string, string>>({})
  const [detailRows, setDetailRows] = useState<Record<string, string>[]>([])
  /** 多明细页签：当前激活的明细表下标（单明细恒为 0） */
  const [activeDetailIndex, setActiveDetailIndex] = useState(0)
  /** 非激活明细表的行与错误缓存（切页签时与当前 detailRows/detailErrors 互换） */
  const detailRowsByTableRef = useRef<Record<string, Record<string, string>[]>>({})
  const detailErrorsByTableRef = useRef<Record<string, FieldErrors[]>>({})
  const lastDetailIndexMapByTableRef = useRef<Record<string, number[]>>({})
  const [chooserField, setChooserField] = useState<FormFieldDefinition | null>(null)
  const [chooserSerial, setChooserSerial] = useState<number | null>(null)
  // 本次打开的是哪一个来源：`sourceKey` 非空即走服务端注册数据源（列与排序由服务端给）。
  const [chooserSource, setChooserSource] = useState<FormChooserSource | null>(null)
  const [dirty, setDirty] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [detailErrors, setDetailErrors] = useState<FieldErrors[]>([])
  const [detailChooser, setDetailChooser] = useState<{ index: number; field: FormFieldDefinition } | null>(null)
  const [detailChooserSerial, setDetailChooserSerial] = useState<number | null>(null)
  const [detailChooserSource, setDetailChooserSource] = useState<FormChooserSource | null>(null)
  /** 多来源「各是各的入口」：在选择器按钮下方（或上方）弹来源菜单，锚点取按钮的视口矩形。 */
  const [sourceMenu, setSourceMenu] = useState<
    | { kind: 'master'; field: FormFieldDefinition; anchor: ChooserAnchor; direction: 'up' | 'down' }
    | { kind: 'detail'; index: number; field: FormFieldDefinition; anchor: ChooserAnchor; direction: 'up' | 'down' }
    | null
  >(null)
  /** 标签右键「字段设置」菜单（仅 canSetup 时触发） */
  const [fieldSetupMenu, setFieldSetupMenu] = useState<{ field: FormFieldDefinition; x: number; y: number } | null>(null)
  const [selectedDetailRows, setSelectedDetailRows] = useState<Set<number>>(new Set())
  const [detailImportOpen, setDetailImportOpen] = useState(false)
  const [detailSort, setDetailSort] = useState<{ key: string; dir: 1 | -1 } | null>(null)
  /** 明细视图排序快照（物理行序）。null=未排序（视图顺序=物理顺序）。 */
  const [sortedIndices, setSortedIndices] = useState<number[] | null>(null)
  const [activeTab, setActiveTab] = useState(1)
  const [attachOpen, setAttachOpen] = useState(false)
  // 明细列宽统一走服务端个人层（SYS_USER_COLUMN.F_WIDTH，与工作台一致），拖拽后批量保存
  const widthBatch = useRef<Record<string, number>>({})
  const widthTimer = useRef<number | null>(null)
  // 稳定回调所需的最新值快照（渲染期同步，仅用于读）
  const detailRowsRef = useRef<Record<string, string>[]>([])
  detailRowsRef.current = detailRows
  const masterValuesRef = useRef<Record<string, string>>({})
  masterValuesRef.current = masterValues

  const formQuery = useQuery({
    queryKey: ['workbench', moduleId, 'form-definition', isEdit ? 'edit' : isView ? 'view' : 'new'],
    queryFn: () => apiClient.get<FormDefinition>(`/document-workbench/${moduleId}/form-definition?mode=${isEdit ? 'edit' : isView ? 'view' : 'new'}`),
  })
  // 数值精度上下文（ADR-037）：金额精度跟单据币别、数量精度跟行单位。单独端点下发而不进
  // form-definition，避免惊动定义快照；5 分钟内复用，避免每次校验都请求。
  const numericContextQuery = useQuery({
    queryKey: ['workbench', moduleId, 'numeric-context'],
    queryFn: () => apiClient.get<NumericContext>(`/document-workbench/${moduleId}/numeric-context`),
    enabled: Boolean(moduleId),
    staleTime: 5 * 60 * 1000,
  })
  const detailTables = useMemo(() => resolveDetailTables(formQuery.data), [formQuery.data])
  const detailTablesRef = useRef<DetailTableMeta[]>(detailTables)
  detailTablesRef.current = detailTables
  const effectiveDetailIndex = detailTables.length === 0 ? 0 : Math.min(activeDetailIndex, detailTables.length - 1)
  const activeDetail = detailTables[effectiveDetailIndex] ?? null
  const activeDetailId = activeDetail?.tableId ?? null
  const activeDetailFields = activeDetail?.fields ?? []
  const activeDetailIndexRef = useRef(effectiveDetailIndex)
  activeDetailIndexRef.current = effectiveDetailIndex
  /** 当前激活明细表的表单视图：明细相关回调统一经 formDefRef 读取，切页签即换字段集 */
  const activeForm = useMemo<FormDefinition | null>(() => {
    const base = formQuery.data ?? null
    if (!base) return null
    if (!activeDetail) return detailTables.length === 0 ? base : { ...base, detailFields: [], detailNoFields: '' }
    return {
      ...base,
      detailFields: activeDetail.fields,
      detailNoFields: activeDetail.detailNoFields,
      detailImportEnabled: activeDetail.detailImportEnabled,
    }
  }, [formQuery.data, activeDetail, detailTables.length])
  const [lifecycleHistoryOpen, setLifecycleHistoryOpen] = useState(false)
  useEffect(() => { setLifecycleHistoryOpen(false) }, [keyParam, moduleId])
  const lifecycleHistoryQuery = useQuery({
    queryKey: ['workbench', moduleId, 'lifecycle-history', keyParam ?? ''],
    queryFn: () => apiClient.get<{ entries: LifecycleHistoryEntry[] }>(
      `/document-workbench/${moduleId}/history`, { query: { key: keyParam ?? '' } }),
    enabled: isView && Boolean(keyParam) && lifecycleHistoryOpen,
    staleTime: 60_000,
  })
  const recordQuery = useQuery({
    queryKey: ['workbench', moduleId, 'record', keyParam ?? copyFrom],
    queryFn: () => apiClient.get<RecordBundle>(`/document-workbench/${moduleId}/record`, { query: { key: keyParam ?? copyFrom ?? '' } }),
    enabled: (isEdit || isView || isCopy) && Boolean(keyParam ?? copyFrom) && formQuery.isSuccess,
  })
  // 单据操作执行器（必须在任何 early return 之前调用）：只在浏览态可用，键取 URL 路径主键（同步权威）。
  const documentAction = useDocumentActionRunner({
    moduleId,
    keyValues: isView ? parseWorkbenchKey(splat) : null,
    dirty,
    onRefreshed: async () => { await recordQuery.refetch() },
    // 单据行为效果里的"跳到另一张单"：跨模块 ⇒ 定位到目标模块标签，来源标签原地保留
    onNavigate: (targetModuleId, targetKey) => openTab(workbenchView(String(targetModuleId), targetKey), { locate: true }),
  })

  // 上抛单据面包屑给 AppShell：编辑/查看带单号，新增/复制不显示单号
  useEffect(() => {
    if (!formQuery.data) return
    const master = recordQuery.data?.master
    const values: Record<string, string> = {}
    for (const field of formQuery.data.masterFields) {
      if (field.isVisible && master && master[field.key] != null) values[field.key] = String(master[field.key])
    }
    const docNo = isEdit || isView ? extractDocNo(formQuery.data, values) : null
    setBreadcrumb({ moduleTitle: formQuery.data.title, docNo })
    return () => setBreadcrumb(null)
  }, [formQuery.data, recordQuery.data, isEdit, isView, isCopy, setBreadcrumb])

  // 记录上下文（模块 / 动作 / 主键）变化时清空上一张单据的界面状态：工作台标签在同一组件实例内
  // 原地导航（浏览→新增、复制→新增），组件不重挂载，不显式清理就会把上一张单据的明细行、校验
  // 错误与选入来源留在新单上。依赖只取上下文的原始值（不取表单定义对象），避免定义后台重取时
  // 清掉用户正在填的内容。
  useEffect(() => {
    setDetailRows([])
    setDetailErrors([])
    detailRowsByTableRef.current = {}
    detailErrorsByTableRef.current = {}
    lastDetailIndexMapByTableRef.current = {}
    lastDetailIndexMapRef.current = []
    setActiveDetailIndex(0)
    setSelectedDetailRows(new Set())
    setSortedIndices(null)
    setDetailSort(null)
    setFieldErrors({})
    setSaveError(null)
    masterChooserSourcesRef.current = {}
    reservedNumberRef.current = null
    numberConsumedRef.current = false
    setReservedNumber(null)
  }, [moduleId, wbAction, keyParam, copyFrom])

  const reservationContextKey = `${moduleId}:${wbAction}:${keyParam ?? ''}:${copyFrom ?? ''}`
  const formReady = Boolean(formQuery.data)
  useEffect(() => {
    if (isEdit || isView || !formReady) return
    cancelScheduledNumberRelease(reservationContextKey)
    let cancelled = false
    void requestNumberReservation(moduleId, reservationContextKey).then(result => {
      if (cancelled || !result?.number || !result.billField) return
      const info: ReservedNumber = { number: result.number, billField: result.billField }
      reservedNumberRef.current = info
      setReservedNumber(info)
    })
    return () => {
      cancelled = true
      const info = reservedNumberRef.current
      if (info && !numberConsumedRef.current) {
        scheduleNumberRelease(reservationContextKey, moduleId, info.number)
      }
    }
  }, [reservationContextKey, isEdit, isView, formReady, moduleId])

  // 预占号回填到单号字段：只在字段为空或仍是 preview 默认值时覆盖，不抢用户已输入的编号
  useEffect(() => {
    if (!reservedNumber || !formQuery.data) return
    const { billField, number } = reservedNumber
    const preview = formQuery.data.defaultValues?.[billField] ?? ''
    setMasterValues(previous => {
      const current = previous[billField] ?? ''
      if (current === number) return previous
      if (current !== '' && current !== preview) return previous
      return { ...previous, [billField]: number }
    })
  }, [reservedNumber, formQuery.data])

  useEffect(() => {
    if (!formQuery.data || isEdit || isView || isCopy) return
    const initial: Record<string, string> = {}
    const defaults = formQuery.data.defaultValues ?? {}
    for (const field of formQuery.data.masterFields) {
      if (field.isVisible) initial[field.key] = defaults[field.key] ?? emptyValue(field)
    }
    // Assistant pre-fill: one-shot sessionStorage channel; assistant values override defaults
    // (server-filled fields are already excluded by draft generation), final validation by the save pipeline.
    // 兼容两种载荷：旧版直接存主表 values；新版存 { values, details }（明细随草稿一起带入）。
    const prefillRaw = sessionStorage.getItem(assistantPrefillKey(moduleId))
    if (prefillRaw) {
      sessionStorage.removeItem(assistantPrefillKey(moduleId))
      try {
        const parsed = JSON.parse(prefillRaw) as unknown
        const isEnvelope = parsed !== null && typeof parsed === 'object'
          && ('values' in (parsed as Record<string, unknown>) || 'details' in (parsed as Record<string, unknown>))
        const envelope = isEnvelope
          ? parsed as { values?: unknown; details?: unknown }
          : { values: parsed, details: undefined }
        const values = envelope.values !== null && typeof envelope.values === 'object'
          ? envelope.values as Record<string, unknown>
          : {}
        for (const [key, value] of Object.entries(values)) {
          if (key in initial && value != null) initial[key] = String(value)
        }

        const detailPrefill = Array.isArray(envelope.details) ? envelope.details : []
        const firstTableFields = detailTablesRef.current[0]?.fields ?? []
        if (detailPrefill.length > 0 && firstTableFields.length > 0) {
          const detailDefaults = formQuery.data.defaultValues ?? {}
          setDetailRows(detailPrefill.slice(0, 50).map(item => {
            const source = item !== null && typeof item === 'object' ? item as Record<string, unknown> : {}
            const row: Record<string, string> = {}
            for (const field of firstTableFields) {
              if (!field.isVisible) continue
              const value = source[field.key]
              row[field.key] = value == null
                ? detailDefaults[field.key] ?? emptyValue(field)
                : String(value)
            }
            return row
          }))
        }
      } catch {
        // 非法草稿直接忽略，不影响正常新增
      }
    }
    setMasterValues(initial)
  }, [formQuery.data, isEdit, isView, isCopy, moduleId])

  useEffect(() => {
    if (formQuery.data) setActiveTab(formQuery.data.tabs[0]?.no ?? 1)
  }, [formQuery.data])

  useEffect(() => {
    if (!formQuery.data || !recordQuery.data) return
    const master: Record<string, string> = {}
    for (const field of formQuery.data.masterFields) {
      if (field.isVisible) master[field.key] = recordQuery.data.master[field.key] == null ? '' : String(recordQuery.data.master[field.key])
    }
    if (isCopy) {
      // 复制（IF_COPY）：主键/自动单号由服务端重新生成，CAN_COPY=0 字段不带出；
      // 应用新增默认值（单别/单号/日期），保存走新增管线
      for (const field of formQuery.data.masterFields) {
        if (!field.isVisible) continue
        if (formQuery.data.masterPkOrder.some(pk => pk.toLowerCase() === field.key.toLowerCase()) || !field.canCopy) master[field.key] = ''
      }
      const defaults = formQuery.data.defaultValues ?? {}
      for (const field of formQuery.data.masterFields) {
        if (field.isVisible && defaults[field.key] != null) master[field.key] = defaults[field.key]
      }
      const reserved = reservedNumberRef.current
      if (reserved && reserved.billField in master) master[reserved.billField] = reserved.number
    }
    originalRef.current = {}
    masterChooserSourcesRef.current = {}
    for (const field of writableFields(formQuery.data.masterFields)) originalRef.current[field.key] = master[field.key] ?? ''
    setMasterValues(master)
    setSortedIndices(null)
    // 明细按表从读取结果分区灌入缓存，首表进入当前网格（多明细页签切换时再互换）
    const tables = detailTablesRef.current
    const cache: Record<string, Record<string, string>[]> = {}
    for (const table of tables) {
      cache[table.tableId] = detailTableRows(recordQuery.data, table.tableId).map(detail => {
        const row: Record<string, string> = {}
        for (const field of table.fields) {
          if (!field.isVisible) continue
          // 复制时：主表主键关联列（服务端从主表带入）与 CAN_COPY=0 字段不带出
          if (isCopy && (formQuery.data.masterPkOrder.some(pk => pk.toLowerCase() === field.key.toLowerCase()) || !field.canCopy)) {
            row[field.key] = ''
            continue
          }
          row[field.key] = detail[field.key] == null ? '' : String(detail[field.key])
        }
        return row
      })
    }
    detailRowsByTableRef.current = cache
    detailErrorsByTableRef.current = {}
    lastDetailIndexMapByTableRef.current = {}
    setActiveDetailIndex(0)
    const firstRows = tables[0] ? cache[tables[0].tableId] ?? [] : []
    detailRowsRef.current = firstRows
    setDetailRows(firstRows)
    setDetailErrors([])
  }, [formQuery.data, recordQuery.data, isCopy])

  // 未保存改动登记给外壳：关闭标签、离开当前标签时的确认与保存由外壳统一处理
  useTabDirty(dirty, {
    save: async () => {
      if (!validateClient()) throw new Error('表单校验未通过。')
      await save.mutateAsync()
    },
    discard: () => setDirty(false),
  })

  // 助手处境上报：已改未保存的字段（字段名 + 旧值 + 新值）。
  // 只报可写字段；成本位/保密位/禁止字段的剔除由服务端按模块权限二次执行。
  const writableMasterFields = useMemo(
    () => (formQuery.data ? writableFields(formQuery.data.masterFields) : []),
    [formQuery.data],
  )
  useEffect(() => {
    const definition = formQuery.data
    if (!definition) {
      reportDirtyFields([])
      return
    }
    const changed: SituationDirtyField[] = []
    for (const field of writableMasterFields) {
      const current = masterValues[field.key] ?? ''
      const original = originalRef.current[field.key] ?? ''
      if (current !== original) changed.push({ field: field.key, old: original, new: current })
    }
    reportDirtyFields(changed)
  }, [masterValues, formQuery.data, recordQuery.data, writableMasterFields])

  // 离开表单即撤回上报，避免把上一张单的脏值/拒绝带到别的页面
  useEffect(() => () => {
    reportDirtyFields([])
    clearServerNotice()
  }, [])

  /**
   * 定位当前记录的键：编辑/浏览态一律取 URL 路径主键（`keyParam`，权威且同步），不用界面值拼。
   * 界面值在记录尚未回填时是空的，而主档编号在编辑态又已是只读字段——用界面值拼键会把请求打到
   * 不存在的记录上（表现是"记录不存在"，且服务端只按 Information 记，报障编号在日志里搜不到）。
   */
  const recordKey = (): string =>
    keyParam ?? JSON.stringify(buildKey(formQuery.data!, masterValues))

  const save = useMutation({
    mutationFn: async () => {
      if (!formQuery.data) throw new Error('表单定义未加载。')
      // Normalize decimal values before submit: strip thousands separators and full-width digits
      const toSubmit = (field: FormFieldDefinition): string => {
        const raw = masterValues[field.key] ?? ''
        return fieldVariant(field) === 'decimal' ? canonicalizeDecimalValue(raw) : raw.trim()
      }
      const values: Record<string, string> = {}
      for (const field of writableFields(formQuery.data.masterFields)) values[field.key] = toSubmit(field)
      // 完全空白的**新行**不进提交体：新建时表单常带出一个空行，用户只填主表就保存——
      // 那个空行会被服务端逐行必填校验拒掉（"该字段必填"），可用户其实什么都没录错。
      // 只滤"无项次 + 可写字段全空"的行：既有行（带项次）一律保留、交回项次机制处理，
      // 免得把"清空既有行"误当成"删行"。
      const submitDetailValue = (field: FormFieldDefinition, raw: string | undefined): string =>
        fieldVariant(field) === 'decimal' ? canonicalizeDecimalValue(raw ?? '') : (raw ?? '').trim()
      const body: SaveRecordRequest = { values, idempotencyKey: idempotencyRef.current }
      const sections: DetailTableSaveRequest[] = []
      const activeId = activeDetailId
      const activeTableRows = detailRowsRef.current
      for (const table of detailTablesRef.current) {
        const tableRows = table.tableId === activeId ? activeTableRows : (detailRowsByTableRef.current[table.tableId] ?? [])
        if (table.tableId === activeId) detailRowsByTableRef.current[table.tableId] = tableRows
        const writableDetailFields = writableFields(table.fields)
        const isBlankNewRow = (row: Record<string, string>): boolean =>
          !(row.SERIAL_NO && String(row.SERIAL_NO).trim()) &&
          !writableDetailFields.some(field => submitDetailValue(field, row[field.key]) !== '')
        const keptRows = tableRows.filter(row => !isBlankNewRow(row))
        lastDetailIndexMapByTableRef.current[table.tableId] = tableRows
          .map((row, index) => (isBlankNewRow(row) ? -1 : index))
          .filter(index => index >= 0)
        if (table.tableId === activeId) lastDetailIndexMapRef.current = lastDetailIndexMapByTableRef.current[table.tableId]
        const details = keptRows.map(row => {
          const detail: Record<string, string> = {}
          for (const field of writableDetailFields) detail[field.key] = submitDetailValue(field, row[field.key])
          return detail
        })
        // 新增模式下某表明细为空就**不带该表分区**：服务端把"提交了空明细"与"没提交明细"当两条路走——
        // 要求明细的明细表（MODULE_DETAIL_TABLES.DETAIL_NO_SAVE=1）只拒绝前者（"该模块无明细资料不可保存"），
        // 而这类模块的明细往往由动作生成（月结单的「生成快照」就是），新增时本就该是空的。
        // 编辑模式保留 rows:[] 的"清空该表明细"语义，不动。
        if (details.length > 0 || isEdit) {
          // 项次/来源与 rows 必须**按同一批行**下发：被滤掉的行若留下占位，
          // 服务端就会拿到错位的项次/来源，把值写到别的行上。
          const section: DetailTableSaveRequest = { tableId: table.tableId, rows: details }
          const detailChooserSources = keptRows.map(row => readDetailChooserSources(row))
          // 明细项次是行身份：把各行**原有的**项次回传（新行没有则给 null），
          // 服务端据此保留既有号、只给新行分配未占用的号——删行不再让其余行静默改号。
          const detailSerials = keptRows.map(row => (row.SERIAL_NO && String(row.SERIAL_NO).trim()) || null)
          // 只在本会话确实选过来源时才下发，未重选的字段保持服务端既有记忆
          if (detailChooserSources.some(item => item !== null)) section.chooserSources = detailChooserSources
          if (detailSerials.some(item => item !== null)) section.serials = detailSerials
          sections.push(section)
        }
      }
      if (sections.length > 0) body.detailTables = sections
      const chooserSources = Object.keys(masterChooserSourcesRef.current).length > 0
        ? { ...masterChooserSourcesRef.current }
        : null
      if (chooserSources) body.chooserSources = chooserSources
      if (isEdit) {
        body.original = originalRef.current
        return apiClient.put<RecordSaveResponse>(`/document-workbench/${moduleId}/record?key=${encodeURIComponent(recordKey())}`, body)
      }
      return apiClient.post<RecordSaveResponse>(`/document-workbench/${moduleId}/record`, body)
    },
    onSuccess: async response => {
      numberConsumedRef.current = true
      reservedNumberRef.current = null
      setDirty(false)
      clearServerNotice()
      idempotencyRef.current = newIdempotencyKey()
      await queryClient.invalidateQueries({ queryKey: ['workbench', moduleId] })
      // After save, enter browse mode. Key comes from the server (authoritative); the preview bill
      // number from auto-numbering may differ from the final number.
      const key = response?.key?.length ? response.key : buildKey(formQuery.data!, masterValues)
      navigate(workbenchView(moduleId, key),
        { state: { warnings: response?.warnings ?? null } satisfies ViewNavState })
    },
    onError: cause => {
      if (cause instanceof ApiError && cause.status === 400 && Array.isArray(cause.body.fieldErrors) && cause.body.fieldErrors.length > 0) {
        const tables = detailTablesRef.current
        const activeId = tables[activeDetailIndexRef.current]?.tableId ?? null
        const tableIndex = new Map(tables.map((table, index) => [table.tableId.toLowerCase(), index]))
        const masterKeys = new Set((formQuery.data?.masterFields ?? []).map(field => field.key))
        const detailKeys = new Set((tables[activeDetailIndexRef.current]?.fields ?? []).map(field => field.key))
        const master: FieldErrors = {}
        const bucketsByTable: Record<string, FieldErrors[]> = {}
        const rowsForTable = (tableId: string | null): Record<string, string>[] => {
          if (!tableId) return []
          return tableId === activeId ? detailRowsRef.current : (detailRowsByTableRef.current[tableId] ?? [])
        }
        const bucketsFor = (tableId: string): FieldErrors[] => {
          if (!bucketsByTable[tableId]) bucketsByTable[tableId] = rowsForTable(tableId).map(() => ({}))
          return bucketsByTable[tableId]
        }
        for (const rawError of cause.body.fieldErrors as ({ field?: string; message?: string; rowIndex?: number | null; table?: string | null }[]) ) {
          if (!rawError.field) continue
          const message = rawError.message ?? '校验失败。'
          // 按服务端带出的明细表定位：不属于本模块任何明细表的错误落到整单提示里
          const requestedTable = rawError.table ? tables[tableIndex.get(rawError.table.toLowerCase()) ?? -1]?.tableId ?? null : null
          const errorTableId = requestedTable ?? (rawError.table ? null : activeId)
          if (rawError.table && errorTableId === null) {
            master[rawError.field] = message
            continue
          }
          if (rawError.rowIndex != null && errorTableId) {
            const map = lastDetailIndexMapByTableRef.current[errorTableId]
            const physical = map ? (map[rawError.rowIndex] ?? rawError.rowIndex) : rawError.rowIndex
            const buckets = bucketsFor(errorTableId)
            if (buckets[physical]) buckets[physical][rawError.field] = message
            else master[rawError.field] = message
            continue
          }
          if (masterKeys.has(rawError.field)) {
            master[rawError.field] = message
          } else if (detailKeys.has(rawError.field) && activeId) {
            const physical = lastDetailIndexMapByTableRef.current[activeId]?.[0] ?? 0
            const buckets = bucketsFor(activeId)
            if (buckets[physical]) buckets[physical][rawError.field] = message
            else master[rawError.field] = message
          } else {
            master[rawError.field] = message
          }
        }
        const erroredTable = tables.find(table => (bucketsByTable[table.tableId] ?? []).some(row => Object.keys(row).length > 0)) ?? null
        const errorRows = erroredTable ? bucketsByTable[erroredTable.tableId] : []
        setFieldErrors(master)
        if (erroredTable && erroredTable.tableId !== activeId) {
          // 错误落在非当前页签：切到该表展示行错误，当前表缓存保留原处
          if (activeId) {
            detailRowsByTableRef.current[activeId] = detailRowsRef.current
            detailErrorsByTableRef.current[activeId] = []
          }
          const targetRows = rowsForTable(erroredTable.tableId)
          const targetIndex = tableIndex.get(erroredTable.tableId.toLowerCase()) ?? 0
          detailRowsRef.current = targetRows
          setDetailRows(targetRows)
          setDetailErrors(errorRows)
          setActiveDetailIndex(targetIndex)
        } else {
          setDetailErrors(errorRows)
          if (activeId) detailErrorsByTableRef.current[activeId] = errorRows
        }
        const summary = `数据校验未通过：${summarizeFieldErrors(master, errorRows.filter(row => Object.keys(row).length > 0))}`
        setSaveError(summary)
        reportSaveRejection(cause, summary)
        return
      }
      const message = cause instanceof Error ? cause.message : '保存失败。'
      setSaveError(message)
      reportSaveRejection(cause, message)
    },
  })

  const workflow = useMutation({
    mutationFn: async ({ action, message }: { action: 'approve' | 'deapprove'; message?: string }) => {
      if (!formQuery.data) throw new Error('表单定义未加载。')
      return apiClient.post<RecordSaveResponse>(`/document-workbench/${moduleId}/${action}`, {
        key: recordKey(),
        idempotencyKey: newIdempotencyKey(),
        message: message?.trim() || undefined,
      })
    },
    onSuccess: async (_, { action }) => {
      toast.notify({
        variant: 'success',
        message: action === 'approve' ? (form.hasWorkflow ? '已送审，单据进入审批链。' : '批核成功。') : '解批成功。',
      })
      setApproveOpen(false)
      setSubmitMessage('')
      await recordQuery.refetch()
    },
    onError: cause => {
      const message = describeApiError(cause, '操作失败，请稍后重试。')
      reportSaveRejection(cause, message)
      toast.notify({ variant: 'danger', message })
    },
  })

  // 送审意见弹窗 + 审批历史（流程信息）。审批历史沿用 /workflow/{moduleId}/history 时间线端点。
  const [approveOpen, setApproveOpen] = useState(false)
  const [submitMessage, setSubmitMessage] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const historyQuery = useQuery({
    queryKey: ['workflow-history', moduleId, keyParam],
    queryFn: () => apiClient.get<{ rows: WorkflowHistoryRow[] }>(`/workflow/${moduleId}/history?key=${encodeURIComponent(keyParam ?? '')}`),
    enabled: historyOpen && Boolean(keyParam),
  })
  const openApprove = () => { setSubmitMessage(''); setApproveOpen(true) }

  const finish = useMutation({
    mutationFn: async (action: 'endcase' | 'unendcase') => {
      if (!formQuery.data) throw new Error('表单定义未加载。')
      return apiClient.post<RecordSaveResponse>(`/document-workbench/${moduleId}/${action}`, { key: recordKey(), idempotencyKey: newIdempotencyKey() })
    },
    onSuccess: async (_, action) => {
      toast.notify({ variant: 'success', message: action === 'endcase' ? '结案成功。' : '取消结案成功。' })
      await recordQuery.refetch()
    },
    onError: cause => {
      const message = describeApiError(cause, '操作失败，请稍后重试。')
      reportSaveRejection(cause, message)
      toast.notify({ variant: 'danger', message })
    },
  })

  const deleteRecord = async () => {
    // 键取 URL 路径主键（keyParam，同步权威）：masterValues 为异步回填，record 未返回时点击会得到空键
    if (!keyParam) return
    if (!window.confirm('确定删除该单据吗？删除后不可恢复。')) return
    try {
      await apiClient.delete(`/document-workbench/${moduleId}/record?key=${encodeURIComponent(keyParam)}`, { headers: { 'X-Idempotency-Key': newIdempotencyKey() } })
      toast.notify({ variant: 'success', message: '删除成功。' })
      // 删除后沿进入浏览态时的列表顺序定向：下一条；被删的是最后一条则回到第一条；
      // 无剩余记录或顺序不可用则返回工作台列表。按当前主键值定位，不轻信传入的 navIndex
      //（顺序可能过期；定错会导航回被删记录自身、同 URL 跳转即页面纹丝不动）。
      // 定长字符主键（nchar）尾空格在拼 URL 时已修剪，比较时同样忽略尾空格。
      let remaining: string[][] | null = null
      let targetIndex = 0
      if (navKeys && navKeys.length > 0) {
        let currentKey: string[] | null = null
        try { currentKey = JSON.parse(keyParam) as string[] } catch { currentKey = null }
        const sameKey = (a: string[], b: string[]) =>
          a.length === b.length && a.every((value, i) => value.trimEnd() === b[i].trimEnd())
        const found = currentKey ? navKeys.findIndex(candidate => sameKey(candidate, currentKey!)) : -1
        if (found >= 0) {
          remaining = navKeys.filter(candidate => !sameKey(candidate, currentKey!))
          targetIndex = found < remaining.length ? found : 0
        }
      }
      // 先跳转，再做缓存清理：被删记录若参与整体失效，其重取 404 会走默认 3 次重试退避，
      // 等它完成会把导航拖住数秒（看起来像“删完没跳转”），故导航不同步等待后台刷新。
      if (remaining && remaining.length > 0) {
        navigate(workbenchView(moduleId, remaining[targetIndex]),
          { state: { navKeys: remaining, navIndex: targetIndex } })
      } else {
        // 无列表顺序上下文（如直接地址进入）或顺序已对不上：回到列表，避免停留在已删除记录的空白浏览态
        navigate(workbenchList(moduleId))
      }
      // 被删记录的缓存查询直接移除（不再重取）；列表/定义后台失效刷新，不阻塞导航
      queryClient.removeQueries({ queryKey: ['workbench', moduleId, 'record', keyParam] })
      void queryClient.invalidateQueries({ queryKey: ['workbench', moduleId] })
    } catch (cause) {
      toast.notify({ variant: 'danger', message: describeApiError(cause, '删除失败，请稍后重试。') })
    }
  }

  // 发起人撤回在途流程（v2.1）：表单浏览态在途时显示「撤回」，撤回后单据可编辑并重新送审
  const withdraw = useMutation({
    mutationFn: async () => {
      if (!formQuery.data) throw new Error('表单定义未加载。')
      return apiClient.post<{ message?: string }>('/workflow/withdraw', { moduleId, key: recordKey() })
    },
    onSuccess: async (response) => {
      toast.notify({ variant: 'success', message: response.message ?? '流程已撤回，单据可修改后重新提交。' })
      await recordQuery.refetch()
    },
    onError: cause => {
      const message = describeApiError(cause, '撤回失败，请稍后重试。')
      toast.notify({ variant: 'danger', message })
    },
  })

  /** 多明细页签切换：当前表行/错误存入缓存，目标表行/错误取出（单明细恒为 0，不触发）。 */
  const switchDetailTable = useCallback((index: number) => {
    const tables = detailTablesRef.current
    const target = tables[index]
    if (!target || index === activeDetailIndexRef.current) return
    const currentId = tables[activeDetailIndexRef.current]?.tableId ?? null
    if (currentId) {
      detailRowsByTableRef.current[currentId] = detailRowsRef.current
      detailErrorsByTableRef.current[currentId] = detailErrors
    }
    const nextRows = detailRowsByTableRef.current[target.tableId] ?? []
    detailRowsRef.current = nextRows
    setDetailRows(nextRows)
    setDetailErrors(detailErrorsByTableRef.current[target.tableId] ?? [])
    setSelectedDetailRows(new Set())
    setSortedIndices(null)
    setDetailSort(null)
    setActiveDetailIndex(index)
  }, [detailErrors])

  const validateClient = (): boolean => {
    if (!formQuery.data) return false
    const context = numericContextQuery.data
    const currId = (masterValues.CURR_ID ?? '').trim().toUpperCase()
    const amountDecimals = context && currId ? context.currencyDecimals[currId] : undefined
    const scope = context ? { context, amountDecimals } : undefined
    const master = validateMasterFields(formQuery.data.masterFields, masterValues, scope)
    const tables = detailTablesRef.current
    let hasDetailErrors = false
    let firstInvalid: { index: number; rows: Record<string, string>[]; errors: FieldErrors[] } | null = null
    const activeErrors = validateDetailRows(tables[activeDetailIndexRef.current]?.fields ?? [], detailRows, formQuery.data.detailDfVerify, scope)
    const allErrorRows: FieldErrors[] = []
    for (let index = 0; index < tables.length; index++) {
      const table = tables[index]
      const rows = index === activeDetailIndexRef.current ? detailRows : (detailRowsByTableRef.current[table.tableId] ?? [])
      const errors = index === activeDetailIndexRef.current
        ? activeErrors
        : validateDetailRows(table.fields, rows, formQuery.data.detailDfVerify, scope)
      if (errors.some(row => Object.keys(row).length > 0)) {
        hasDetailErrors = true
        allErrorRows.push(...errors)
        if (!firstInvalid) firstInvalid = { index, rows, errors }
      }
    }
    setFieldErrors(master)
    const hasErrors = Object.keys(master).length > 0 || hasDetailErrors
    if (firstInvalid && firstInvalid.index !== activeDetailIndexRef.current) {
      const currentId = tables[activeDetailIndexRef.current]?.tableId ?? null
      if (currentId) {
        detailRowsByTableRef.current[currentId] = detailRowsRef.current
        detailErrorsByTableRef.current[currentId] = activeErrors
      }
      const target = tables[firstInvalid.index]
      detailRowsByTableRef.current[target.tableId] = firstInvalid.rows
      detailRowsRef.current = firstInvalid.rows
      setDetailRows(firstInvalid.rows)
      setDetailErrors(firstInvalid.errors)
      detailErrorsByTableRef.current[target.tableId] = firstInvalid.errors
      setActiveDetailIndex(firstInvalid.index)
    } else {
      setDetailErrors(activeErrors)
      const activeId = tables[activeDetailIndexRef.current]?.tableId ?? null
      if (activeId) detailErrorsByTableRef.current[activeId] = activeErrors
    }
    if (hasErrors) {
      setSaveError(`数据校验未通过：${summarizeFieldErrors(master, allErrorRows)}`)
      focusFirstError(formQuery.data.masterFields, master, firstInvalid?.errors ?? activeErrors)
    } else setSaveError(null)
    return !hasErrors
  }

  /**
   * 错误 UX：提交校验失败时自动切换到首个错误所在页签，
   * 滚动并聚焦首个错误控件；明细错误滚动到明细网格首错单元格。
   */
  const focusFirstError = (fields: FormFieldDefinition[], master: FieldErrors, details: FieldErrors[]) => {
    const firstMaster = fields.find(field => field.isVisible && master[field.key])
    const firstDetailRow = details.find(row => Object.keys(row).length > 0)
    const detailKey = Object.keys(firstDetailRow ?? {})[0]
    if (firstMaster && form.tabs.length > 0 && firstMaster.tabNo !== activeTab) setActiveTab(firstMaster.tabNo)
    const targetKey = firstMaster?.key ?? detailKey
    if (!targetKey) return
    const scope = firstMaster ? '.erp-form-card' : '.erp-detail-card'
    window.setTimeout(() => {
      const selector = ['input', 'select', 'textarea']
        .map(tag => `${scope} [data-field-key="${CSS.escape(targetKey)}"] ${tag}`)
        .join(',')
      const element = document.querySelector(selector) as HTMLElement | null
      // jsdom 无 scrollIntoView 实现：可选调用，真实浏览器中滚动并聚焦
      element?.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
      element?.focus({ preventScroll: true })
    }, 60)
  }

  const back = () => {
    // 对照窗口的"返回"是关掉这个窗口本身（回到开它的标签）；普通表单标签回本模块列表。
    // 两者都只有一种含义，不读 `back`/`from` 参数——跨模块的"来源"由标签栏承载（ADR-040 §2.2 规则 3）。
    if (inRecordTab) {
      closeTab()
      return
    }
    navigate(workbenchList(moduleId))
  }

  // Ctrl+S to save (edit/new mode): listener attached once; latest closure kept via ref
  const saveHotkeyRef = useRef<() => void>(() => undefined)
  saveHotkeyRef.current = () => {
    if (save.isPending) return
    if (validateClient()) save.mutate()
  }
  useEffect(() => {
    if (isView) return
    const handler = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return
      event.preventDefault()
      saveHotkeyRef.current()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [isView])

  const openPrint = () => {
    if (!formQuery.data) return
    const key = buildKey(formQuery.data, masterValues)
    window.open(`/print/${moduleId}?key=${encodeURIComponent(JSON.stringify(key))}`, '_blank')
  }

  const applyChooser = (field: FormFieldDefinition, row: UnifiedChooserRow) => {
    const source = field.choosers.find(item => item.active && item.table && item.serialNo === chooserSerial)
      ?? field.choosers.find(item => item.active && item.table)
    // 记住这次选的来源（多来源字段回显时按它解析同组伴生字段）
    if (source?.serialNo != null) masterChooserSourcesRef.current[field.key] = source.serialNo
    const mapping = parseReturnItems(source?.returnMapping)
    if (mapping.length > 0) {
      setMasterValues(current => {
        const next = { ...current }
        for (const item of mapping) {
          if (row[item.column] === undefined) continue
          next[item.target] = String(row[item.column] ?? '')
        }
        return next
      })
      setDirty(true)
    }
    setChooserField(null)
  }

  /** 主表字段值更新（稳定回调，供 memo 化主表网格使用） */
  const changeMasterValue = useCallback((key: string, value: string) => {
    setMasterValues(current => ({ ...current, [key]: value }))
    setFieldErrors(current => {
      const next = { ...current }
      delete next[key]
      return next
    })
    setDirty(true)
  }, [])

  /** 主表字段失焦校验（稳定回调，供 memo 化主表网格使用） */
  const blurMasterField = useCallback((field: FormFieldDefinition, value: string) => {
    const message = blurVerdict(field, value)
    setFieldErrors(current => withFieldError(current, field.key, message))
  }, [])

  /** 主表是否含金额汇总列：无则明细编辑无需同步预览（避免无意义的状态更新拖累整页渲染） */
  const hasMasterAmountColumns = useMemo(
    () => (formQuery.data?.masterFields ?? []).some(field => AMOUNT_COLUMN_KEYS.has(field.key.toUpperCase())),
    [formQuery.data],
  )
  const formDefRef = useRef<FormDefinition | null>(null)
  formDefRef.current = activeForm ?? formQuery.data ?? null
  const hasMasterAmountColumnsRef = useRef(false)
  hasMasterAmountColumnsRef.current = hasMasterAmountColumns
  const selectedDetailRowsRef = useRef<Set<number>>(new Set())
  selectedDetailRowsRef.current = selectedDetailRows
  /** 视图排序快照（视图行号 → 物理行号），区域粘贴/清空/填充要按它换算 */
  const sortedIndicesRef = useRef<number[] | null>(null)
  sortedIndicesRef.current = sortedIndices

  /** 主表金额汇总预览（明细 SUM，保存后服务端权威聚合覆盖；结果不变时跳过 setState 避免无意义渲染） */
  const syncMasterPreviewRows = useCallback((rows: Record<string, string>[]) => {
    const def = formDefRef.current
    if (!def || !hasMasterAmountColumnsRef.current) return
    const patch = previewMasterAmounts(def.masterFields, rows)
    const current = masterValuesRef.current
    let changed = false
    for (const key of Object.keys(patch)) {
      if (current[key] !== patch[key]) {
        changed = true
        break
      }
    }
    if (!changed) return
    setMasterValues(currentState => ({ ...currentState, ...patch }))
  }, [])

  /** 明细行值更新（稳定回调）：合并变更、金额联动预览、清除行内错误，其余行对象保持不变 */
  const updateDetailRowValues = useCallback((index: number, patch: Record<string, string>) => {
    const rows = detailRowsRef.current
    const row = rows[index]
    if (!row) return
    const updated = { ...row, ...patch }
    const nextRows = rows.slice()
    const def = formDefRef.current
    // 金额联动：QTY/PRICE/税率/税型/折扣变更时重算该行金额（服务端保存时权威复算）
    const amountPatch: Partial<Record<string, string>> | null = def && Object.keys(patch).some(key => AMOUNT_TRIGGER_KEYS.has(key.toUpperCase()))
      ? previewDetailAmount(def.detailFields, updated, masterValuesRef.current)
      : null
    nextRows[index] = amountPatch ? { ...updated, ...amountPatch } as Record<string, string> : updated
    detailRowsRef.current = nextRows
    setDetailRows(nextRows)
    syncMasterPreviewRows(nextRows)
    const touched = Object.keys(patch)
    setDetailErrors(current => {
      const rowErrors = current[index]
      if (!rowErrors || !touched.some(key => key in rowErrors)) return current
      const nextRow = { ...rowErrors }
      for (const key of touched) delete nextRow[key]
      const copy = current.slice()
      copy[index] = nextRow
      return copy
    })
    setDirty(true)
  }, [syncMasterPreviewRows])

  const updateDetailField = useCallback((index: number, key: string, value: string) => {
    updateDetailRowValues(index, { [key]: value })
  }, [updateDetailRowValues])

  /**
   * 批量改多行（区域粘贴 / 清空 / 向下填充）：与单行写入同一套口径——金额联动预览、
   * 清掉被改字段的行内错误、一次 setState。逐行调用单行版本会在一次粘贴里触发几十次渲染。
   */
  const applyDetailPatches = useCallback((patches: Map<number, Record<string, string>>) => {
    if (patches.size === 0) return
    const def = formDefRef.current
    const rows = detailRowsRef.current
    if (!def) return
    const nextRows = rows.slice()
    let changed = false
    for (const [index, patch] of patches) {
      const row = nextRows[index]
      if (!row) continue
      const updated = { ...row, ...patch }
      const amountPatch = Object.keys(patch).some(key => AMOUNT_TRIGGER_KEYS.has(key.toUpperCase()))
        ? previewDetailAmount(def.detailFields, updated, masterValuesRef.current)
        : null
      nextRows[index] = amountPatch ? { ...updated, ...amountPatch } as Record<string, string> : updated
      changed = true
    }
    if (!changed) return
    detailRowsRef.current = nextRows
    setDetailRows(nextRows)
    syncMasterPreviewRows(nextRows)
    setDetailErrors(current => {
      let touched = false
      const next = current.slice()
      for (const [index, patch] of patches) {
        const rowErrors = next[index]
        if (!rowErrors) continue
        let rowTouched = false
        const nextRow = { ...rowErrors }
        for (const key of Object.keys(patch)) {
          if (key in nextRow) {
            delete nextRow[key]
            rowTouched = true
          }
        }
        if (rowTouched) {
          next[index] = nextRow
          touched = true
        }
      }
      return touched ? next : current
    })
    setDirty(true)
  }, [syncMasterPreviewRows])

  /** 视图行号 → 物理行号（无视图排序时两者相同；排序快照与行数不一致时按恒等处理） */
  const viewRowToDataIndex = useCallback((viewIndex: number) => {
    const view = sortedIndicesRef.current
    const total = detailRowsRef.current.length
    return view && view.length === total ? (view[viewIndex] ?? viewIndex) : viewIndex
  }, [])

  /**
   * 当前**真正由用户键入**的明细字段键：粘贴/清空/填充只落这些列。
   *
   * 不能用 `writableFields`——它是"随保存提交"的口径，含只读但必填的联动列（如由币别带出的汇率）
   * 与 ONLY_CHOOSE 的选入列；那些列一旦被粘贴写值，就绕过了"只能选入"的约束。
   */
  const writableDetailKeyCache = useRef<{ def: FormFieldDefinition[]; keys: Set<string> } | null>(null)
  const writableDetailKeys = useCallback(() => {
    const def = formDefRef.current
    if (!def) return new Set<string>()
    if (writableDetailKeyCache.current?.def === def.detailFields) return writableDetailKeyCache.current.keys
    const keys = new Set(def.detailFields
      .filter(field => isUserWritableField(field)
        && !(field.onlyChoose && field.choosers.some(source => source.active && source.table)))
      .map(field => field.key))
    writableDetailKeyCache.current = { def: def.detailFields, keys }
    return keys
  }, [])

  /** 明细字段失焦校验（稳定回调，供 memo 化明细网格使用） */
  const blurDetailField = useCallback((index: number, field: FormFieldDefinition, value: string) => {
    const message = blurVerdict(field, value)
    setDetailErrors(current => {
      const next = current.slice()
      next[index] = withFieldError(next[index] ?? {}, field.key, message)
      return next
    })
  }, [])

  /** 明细列宽拖拽：防抖批量保存到服务端个人层（SYS_USER_COLUMN.F_WIDTH，与工作台 column-widths 同一份）。 */
  const saveDetailWidth = useCallback((fieldKey: string, width: number) => {
    if (!formDefRef.current) return
    widthBatch.current[fieldKey] = width
    if (widthTimer.current != null) window.clearTimeout(widthTimer.current)
    widthTimer.current = window.setTimeout(() => {
      const detail = widthBatch.current
      widthBatch.current = {}
      void apiClient.put<void>(`/document-workbench/${moduleId}/column-widths`, { master: {}, detail }).catch(() => {})
    }, 300)
  }, [moduleId])

  /** 新明细行的初值：主表同名值自动带入，其余按字段空值口径 */
  const buildEmptyDetailRow = useCallback((def: FormDefinition): Record<string, string> => {
    const row: Record<string, string> = {}
    for (const field of def.detailFields) {
      if (field.isVisible) row[field.key] = masterValuesRef.current[field.key] ?? emptyValue(field)
    }
    return row
  }, [])

  /**
   * 追加 count 个空明细行，返回实际追加数（主表必填未填时为 0）。
   *
   * 准入检查只认「主表录入面上真实存在的字段」：DETAIL_NO_FIELDS 是随模块一起维护的历史元数据，
   * 里面可能留着本模块录入面根本没有的键（字段被标为不显示、或本就不属于这张表）——
   * 那些键在界面上永远给不出值，逐键检查会让门禁成为死结：用户无论怎么填都加不出明细行。
   * 取不到录入项的键直接跳过，检查落在真正需要用户先填的那些字段上。
   */
  const appendDetailRows = useCallback((count: number): number => {
    const def = formDefRef.current
    if (!def || count <= 0) return 0
    const entryKeys = new Map(def.masterFields.filter(field => field.isVisible).map(field => [field.key.toUpperCase(), field.key]))
    const missing = def.detailNoFields
      .split(';')
      .map(field => field.trim())
      .filter(field => {
        const key = entryKeys.get(field.toUpperCase())
        return key !== undefined && !(masterValuesRef.current[key] ?? '').trim()
      })
    if (missing.length > 0) {
      setSaveError(`请先填写主表字段：${missing.join('、')}，再新增明细。`)
      return 0
    }
    const currentRows = detailRowsRef.current
    const added = Array.from({ length: count }, () => buildEmptyDetailRow(def))
    const nextRows = [...currentRows, ...added]
    detailRowsRef.current = nextRows
    setDetailRows(nextRows)
    // 快照视图：新行追加到视图末尾
    setSortedIndices(current => current ? [...current, ...added.map((_, offset) => currentRows.length + offset)] : current)
    syncMasterPreviewRows(nextRows)
    setDetailErrors(current => [...current, ...added.map(() => ({}))])
    setDirty(true)
    return added.length
  }, [buildEmptyDetailRow, syncMasterPreviewRows])

  /** 明细导入打开前：先校验主表必填与 DETAIL_NO_FIELDS，不通过在表单内提示并聚焦首个错误。 */
  const openDetailImport = useCallback(() => {
    const def = formDefRef.current
    if (!def) return
    const missingRequired = def.masterFields.filter(field => field.isVisible && field.isRequired
      && !field.isReadonly && !field.serverFilled
      && !(masterValuesRef.current[field.key] ?? '').trim())
    if (missingRequired.length > 0) {
      const errors: FieldErrors = {}
      for (const field of missingRequired) errors[field.key] = '该字段不能为空。'
      setFieldErrors(errors)
      setSaveError(`数据校验未通过：${summarizeFieldErrors(errors, [])}`)
      focusFirstError(def.masterFields, errors, [])
      return
    }
    const entryKeys = new Map(def.masterFields.filter(field => field.isVisible).map(field => [field.key.toUpperCase(), field.key]))
    const missingNoFields = def.detailNoFields
      .split(';')
      .map(field => field.trim())
      .filter(field => {
        const key = entryKeys.get(field.toUpperCase())
        return key !== undefined && !(masterValuesRef.current[key] ?? '').trim()
      })
    if (missingNoFields.length > 0) {
      setSaveError(`请先填写主表字段：${missingNoFields.join('、')}，再导入明细。`)
      return
    }
    setDetailImportOpen(true)
  }, [focusFirstError])

  const importDetailRows = useCallback((imported: Record<string, string>[]) => {
    const def = formDefRef.current
    if (!def || imported.length === 0) return
    const currentRows = detailRowsRef.current
    const added = imported.map(values => ({ ...buildEmptyDetailRow(def), ...values }))
    const nextRows = [...currentRows, ...added]
    detailRowsRef.current = nextRows
    setDetailRows(nextRows)
    setSortedIndices(current => current ? [...current, ...added.map((_, offset) => currentRows.length + offset)] : current)
    syncMasterPreviewRows(nextRows)
    setDetailErrors(current => [...current, ...added.map(() => ({}))])
    setDirty(true)
    setDetailImportOpen(false)
  }, [buildEmptyDetailRow, syncMasterPreviewRows])

  const addDetailRow = useCallback(() => {
    appendDetailRows(1)
  }, [appendDetailRows])

  /** 区域粘贴：按列落位，只写可写列；超出末行按需补行 */
  const pasteDetailRange = useCallback((info: RangePasteInfo) => {
    const def = formDefRef.current
    if (!def) return
    const writable = writableDetailKeys()
    const fieldByKey = new Map(def.detailFields.map(field => [field.key, field]))
    const missingRows = info.startRowIndex + info.rows.length - detailRowsRef.current.length
    if (missingRows > 0) appendDetailRows(missingRows)
    const patches = new Map<number, Record<string, string>>()
    info.rows.forEach((line, rowOffset) => {
      const index = viewRowToDataIndex(info.startRowIndex + rowOffset)
      const patch: Record<string, string> = {}
      line.forEach((cellText, colOffset) => {
        const key = info.columns[colOffset]
        if (!key || !writable.has(key)) return
        const field = fieldByKey.get(key)
        if (!field) return
        patch[key] = (field.dataType ?? '').toLowerCase() === 'bit'
          ? (/^(1|true|是|y|yes)$/i.test(cellText.trim()) ? '1' : '0')
          : cellText
      })
      if (Object.keys(patch).length > 0) patches.set(index, { ...patches.get(index), ...patch })
    })
    applyDetailPatches(patches)
  }, [appendDetailRows, applyDetailPatches, viewRowToDataIndex, writableDetailKeys])

  /** 区域清空（Delete）：只清可写列，只读列保持原值 */
  const clearDetailRange = useCallback((info: RangeActionInfo) => {
    const writable = writableDetailKeys()
    const keys = info.columns.filter(key => writable.has(key))
    if (keys.length === 0) return
    const patches = new Map<number, Record<string, string>>()
    for (const viewIndex of info.rowIndices) {
      const patch: Record<string, string> = {}
      for (const key of keys) patch[key] = ''
      patches.set(viewRowToDataIndex(viewIndex), patch)
    }
    applyDetailPatches(patches)
  }, [applyDetailPatches, viewRowToDataIndex, writableDetailKeys])

  /** 向下填充（Ctrl+D）：以区域首行为来源，复制到其余行（纯值复制，与 Excel 一致） */
  const fillDetailRangeDown = useCallback((info: RangeActionInfo) => {
    if (info.rowIndices.length < 2) return
    const writable = writableDetailKeys()
    const keys = info.columns.filter(key => writable.has(key))
    if (keys.length === 0) return
    const source = detailRowsRef.current[viewRowToDataIndex(info.rowIndices[0])]
    if (!source) return
    const patches = new Map<number, Record<string, string>>()
    for (const viewIndex of info.rowIndices.slice(1)) {
      const patch: Record<string, string> = {}
      for (const key of keys) patch[key] = String(source[key] ?? '')
      patches.set(viewRowToDataIndex(viewIndex), patch)
    }
    applyDetailPatches(patches)
  }, [applyDetailPatches, viewRowToDataIndex, writableDetailKeys])

  const applyDetailChooser = (index: number, field: FormFieldDefinition, rows: UnifiedChooserRow[]) => {
    const source = field.choosers.find(item => item.active && item.table && item.serialNo === detailChooserSerial)
      ?? field.choosers.find(item => item.active && item.table)
    const mapping = parseReturnItems(source?.returnMapping)
    const mappedOf = (target: Record<string, string>, row: UnifiedChooserRow) => {
      for (const item of mapping) {
        if (row[item.column] === undefined) continue
        target[item.target] = String(row[item.column] ?? '')
      }
      return target
    }
    // 明细多选：首条回填当前行，其余按「新增一行」初始化规则追加新行（不残留空行）
    const first = rows[0]
    if (first && mapping.length > 0) {
      updateDetailRowValues(index, withDetailChooserSource(mappedOf({}, first), field.key, source?.serialNo))
    }
    if (field.chooseMultiple && rows.length > 1) {
      const currentRows = detailRowsRef.current
      const def = formDefRef.current
      const newRows = rows.slice(1).map(row => {
        const empty = def ? buildEmptyDetailRow(def) : {}
        return mappedOf(empty, row)
      })
      const mergedRows = [...currentRows, ...newRows.map(row => withDetailChooserSource(row, field.key, source?.serialNo))]
      detailRowsRef.current = mergedRows
      setDetailRows(mergedRows)
      // 快照视图：批量追加的行按序追加到视图末尾
      setSortedIndices(current => current ? [...current, ...newRows.map((_, offset) => currentRows.length + offset)] : current)
      syncMasterPreviewRows(mergedRows)
      setDetailErrors(current => [...current, ...newRows.map(() => ({}))])
      setDirty(true)
    }
    setDetailChooser(null)
  }

  const removeSelectedDetailRows = useCallback(() => {
    const removed = selectedDetailRowsRef.current
    const rows = detailRowsRef.current
    const nextRows = rows.filter((_, index) => !removed.has(index))
    detailRowsRef.current = nextRows
    setDetailRows(nextRows)
    // 快照视图：移除所选行，剩余行按「被删行数」前移
    setSortedIndices(current => current
      ? current.filter(i => !removed.has(i)).map(i => i - [...removed].filter(r => r < i).length)
      : current)
    syncMasterPreviewRows(nextRows)
    setDetailErrors(current => current.filter((_, index) => !removed.has(index)))
    setSelectedDetailRows(new Set())
    setDirty(true)
  }, [syncMasterPreviewRows])

  /** 多来源「各是各的入口」：1 个直接打开，多个在按钮下方（贴近屏幕下缘时改为上方）弹来源菜单。 */
  const openChooser = useCallback((field: FormFieldDefinition, kind: 'master' | 'detail', detailIndex: number | undefined, anchor: ChooserAnchor) => {
    const sources = field.choosers.filter(item => item.active && item.table)
    if (sources.length === 0) return
    if (sources.length === 1) {
      if (kind === 'master') {
        setChooserField(field)
        setChooserSerial(sources[0].serialNo)
        setChooserSource(sources[0])
      } else {
        setDetailChooser({ index: detailIndex!, field })
        setDetailChooserSerial(sources[0].serialNo)
        setDetailChooserSource(sources[0])
      }
      return
    }
    const direction = sourceMenuDirection(anchor, sources.length)
    setSourceMenu(kind === 'master'
      ? { kind, field, anchor, direction }
      : { kind, index: detailIndex!, field, anchor, direction })
  }, [])
  const openMasterChooser = useCallback((field: FormFieldDefinition, anchor: ChooserAnchor) => openChooser(field, 'master', undefined, anchor), [openChooser])
  const openDetailChooser = useCallback((index: number, field: FormFieldDefinition, anchor: ChooserAnchor) => openChooser(field, 'detail', index, anchor), [openChooser])
  const openFieldSetup = useCallback((field: FormFieldDefinition, x: number, y: number) => setFieldSetupMenu({ field, x, y }), [])
  /** 字段设置菜单定位：贴近屏幕下缘时翻到落点上方，不被窗口裁掉。 */
  const fieldSetupPlacement = useMenuPlacement(fieldSetupMenu?.x ?? 0, fieldSetupMenu?.y ?? 0, fieldSetupMenu !== null)

  /**
   * 选择器取数来源：服务端下发 `sourceKey` 时走**注册数据源**（列、排序与默认次序都由服务端白名单给出
   * ——例如批次按"最早到期在前、空效期最后"排），否则沿用 formField 元数据通道。
   * 传进去的行值只作**过滤值**（如料号），不参与表名/列名——那些一律来自服务端。
   */
  const chooserSourceOf = useCallback(
    (field: FormFieldDefinition, source: FormChooserSource | null, serial: number | null, row?: Record<string, string>) => {
      if (source?.sourceKey) {
        const productNo = (row?.PRO_NO ?? '').trim()
        const args: Record<string, string> = {}
        if (productNo) args.proNo = productNo
        return { kind: 'sourceKey' as const, key: source.sourceKey, args }
      }
      return { kind: 'formField' as const, moduleId, fieldKey: field.key, serialNo: serial }
    },
    [moduleId],
  )

  /** 明细视图排序：切换排序/清空时重算一次快照，编辑中保持行位置稳定（避免打字跳行）。 */
  const handleDetailSortingChange = useCallback((next: SortingState) => {
    const sort = next[0]
    if (!sort) {
      setDetailSort(null)
      setSortedIndices(null)
      return
    }
    const key = sort.id
    const dir = sort.desc ? -1 : 1
    setDetailSort({ key, dir })
    setSortedIndices(sortDetailIndices(detailRowsRef.current, key, dir))
  }, [])

  const handleDetailRowSelectionChange = useCallback((next: RowSelectionState) => {
    setSelectedDetailRows(new Set(
      Object.keys(next)
        .filter(id => next[id] && id.startsWith('r'))
        .map(id => Number(id.slice(1))),
    ))
  }, [])

  // 弹窗壳：打开方式=弹窗时才有值，窗体尺寸取模块配置。
  // 首帧优先用导航带来的窗体提示（列表定义里已有这些值），其次用本模块的记忆——
  // 两者都让首帧就把加载态放进窗体里，定义到达后再以定义为准覆盖。
  // 用户手动拖过的尺寸按「租户 + 用户 + 模块」覆盖设计器尺寸；双击标题栏时删除这条偏好。
  const dialogScope = `${bootstrap?.user.organization.id ?? '0'}:${bootstrap?.user.id ?? 'anonymous'}:${moduleId || 'unknown'}`
  const dialogSizeStorageKey = formDialogSizeKey(
    bootstrap?.user.organization.id ?? '0',
    bootstrap?.user.id ?? 'anonymous',
    moduleId || 'unknown',
  )
  const withStoredDialogSize = useCallback((base: FormDialogShell | null): FormDialogShell | null => {
    if (!base) return null
    const stored = readStoredDialogSize(dialogSizeStorageKey)
    return {
      ...base,
      ...clampDialogSize(stored?.width ?? base.width, stored?.height ?? base.height),
    }
  }, [dialogSizeStorageKey])
  const [dialogShell, setDialogShell] = useState<FormDialogShell | null>(() =>
    withStoredDialogSize(readDialogShellHint(location.state) ?? dialogShellMemory.get(dialogScope) ?? null))
  const dialogShellRef = useRef(dialogShell)
  dialogShellRef.current = dialogShell
  useEffect(() => {
    setDialogShell(withStoredDialogSize(readDialogShellHint(location.state) ?? dialogShellMemory.get(dialogScope) ?? null))
  }, [dialogScope, location.state, withStoredDialogSize])
  useEffect(() => {
    const definition = formQuery.data
    if (!definition) return
    const base = normalizeFormOpenMode(definition.openMode) === 'DIALOG'
      ? { title: definition.title, ...resolveDialogSize(definition.dialogWidth, definition.dialogHeight) }
      : null
    dialogShellMemory.set(dialogScope, base)
    setDialogShell(withStoredDialogSize(base))
  }, [dialogScope, formQuery.data, withStoredDialogSize])
  // 浏览器窗口变小时把窗体夹回视口；只影响当前会话，不改用户保存的偏好
  useEffect(() => {
    const onWindowResize = () => {
      setDialogShell(previous => {
        if (!previous) return previous
        const size = clampDialogSize(previous.width, previous.height)
        return size.width === previous.width && size.height === previous.height
          ? previous
          : { ...previous, ...size }
      })
    }
    window.addEventListener('resize', onWindowResize)
    return () => window.removeEventListener('resize', onWindowResize)
  }, [])
  /** 拖拽结束：落库（本机）并同步进程内首帧记忆。 */
  const handleDialogResizeEnd = useCallback((size: DialogSize) => {
    setDialogShell(previous => (previous ? { ...previous, ...size } : previous))
    const current = dialogShellRef.current
    if (current) dialogShellMemory.set(dialogScope, { ...current, ...size })
    writeStoredDialogSize(dialogSizeStorageKey, size)
  }, [dialogScope, dialogSizeStorageKey])
  /** 双击标题栏：回到平台管理员在表单设计器里配置的初始尺寸，并删除用户尺寸偏好。 */
  const resetDialogSize = useCallback(() => {
    const definition = formQuery.data
    if (!definition) return
    const configured = resolveDialogSize(definition.dialogWidth, definition.dialogHeight)
    const initial = clampDialogSize(configured.width, configured.height)
    setDialogShell(previous => (previous ? { ...previous, ...initial } : previous))
    const current = dialogShellRef.current
    if (current) dialogShellMemory.set(dialogScope, { ...current, ...initial })
    clearStoredDialogSize(dialogSizeStorageKey)
  }, [dialogScope, dialogSizeStorageKey, formQuery.data])
  // 对照窗口自己就是容器：即便模块配的是弹窗方式，也不在标签里再套一层窗体
  //（那会变成"标签里弹窗、弹窗后面还有一张列表底图"，既多余又点不动）
  const shell = inRecordTab ? null : dialogShell
  const inDialog = shell !== null
  /**
   * 装进统一弹窗壳（非弹窗方式原样渲染）。两件事一起做，才像"在工作台上弹出窗口"：
   * - 背后渲染该模块的工作台列表当底图：弹窗是浮在工作台上的，不是"先开个空白页再弹窗"
   *   （底图 `inert` 冻结交互、不写地址、不上报助手处境，见 DocumentWorkbenchPage 的 underlay）；
   * - 工具栏随表单卡走（在页签行上方），与整页统一表单同一位置；弹窗工具条按实际宽度动态折叠。
   * 加载态与错误态也走这里，容器只随模块定义变。
   */
  const inFormShell = (content: ReactNode) => shell === null
    ? content
    : (
      <>
        <div className="erp-form-dialog-underlay" aria-hidden inert>
          <FormDialogUnderlayBoundary>
            <DocumentWorkbenchPage underlay />
          </FormDialogUnderlayBoundary>
        </div>
        <Modal
          title={shell.title}
          onClose={back}
          dialogClassName="erp-form-dialog"
          dialogStyle={{ width: shell.width, height: shell.height }}
          resizable
          onResizeEnd={handleDialogResizeEnd}
          onResetSize={resetDialogSize}
        >
          {content}
        </Modal>
      </>
    )

  // 所有 hook 必须在任何提前返回之前：表单未加载完时也要按同一顺序调用
  const formData = formQuery.data
  const detailGridTabs = useMemo(
    () => detailTables.map(table => ({ table: table.tableId, title: table.displayTitle })),
    [detailTables],
  )
  const handleSelectDetailTable = useCallback((tableId: string) => {
    const index = detailTables.findIndex(table => table.tableId === tableId)
    if (index >= 0) switchDetailTable(index)
  }, [detailTables, switchDetailTable])
  const detailActionItems = useMemo(
    () => (formData?.userActions ?? []).filter(action => action.placement === 'detail'),
    [formData],
  )
  const detailActionButtons = useMemo(
    () => (isView && detailActionItems.length > 0 ? (
      <div className="d-flex gap-1">
        {detailActionItems.map(action => (
          <Button
            key={action.key}
            size="sm"
            icon={<IconPlayerPlay size={14} />}
            disabled={!documentAction.canRun}
            title={documentAction.canRun ? action.label : '界面有未保存改动，请先保存'}
            onClick={() => void documentAction.run(action)}
          >
            {action.label}
          </Button>
        ))}
      </div>
    ) : null),
    [isView, detailActionItems, documentAction],
  )
  const visibleTabs = useMemo(
    () => (formData
      ? formData.tabs.filter(tab => formData.masterFields.some(field => field.isVisible && field.tabNo === tab.no))
      : []),
    [formData],
  )
  const tabErrorCounts = useMemo(() => {
    const counts = new Map<number, number>()
    if (!formData) return counts
    for (const field of formData.masterFields) {
      if (field.isVisible && fieldErrors[field.key]) counts.set(field.tabNo, (counts.get(field.tabNo) ?? 0) + 1)
    }
    return counts
  }, [formData, fieldErrors])

  if (formQuery.isPending || (isEdit && recordQuery.isPending)) return inFormShell(<LoadingState label="正在加载表单…" />)
  if (formQuery.isError) return inFormShell(<section className="card"><div className="card-body"><ErrorState message={describeError(formQuery.error)} onRetry={() => void formQuery.refetch()} /></div></section>)
  if (isEdit && recordQuery.isError) return inFormShell(<section className="card"><div className="card-body"><ErrorState message={describeError(recordQuery.error)} onRetry={() => void recordQuery.refetch()} /></div></section>)
  // 浏览态记录加载失败（如记录已被删除）：不渲染陈旧空白表单，给出明确错误与返回入口
  if (isView && recordQuery.isError) {
    return inFormShell(
      <section className="card">
        <div className="card-body text-center py-5 d-flex flex-column gap-3 align-items-center">
          <span>{describeError(recordQuery.error)}</span>
          <span>
            <Button variant="secondary" className="me-2" onClick={() => void recordQuery.refetch()}>重新加载</Button>
            <Button variant="primary" onClick={back}>返回列表</Button>
          </span>
        </div>
      </section>,
    )
  }

  const form = formQuery.data!
  if (!form) return inFormShell(null)
  // 明细走金额汇总（明细表有 AMOUNT 列）时，主表金额列强制只读展示（保存后服务端权威聚合）
  const masterAmountLocked = (activeForm ?? form).detailFields.some(field => field.key.toUpperCase() === 'AMOUNT')
  // 空页签不渲染：某个页签在当前用户的可见业务字段里一个都没有（例如原来只放生命周期字段，
  // 或字段全被字段级权限挡掉），运行态就不该留一个点进去什么都没的标签。
  const hasTabs = visibleTabs.length > 0
  const activeTabNo = hasTabs && visibleTabs.some(tab => tab.no === activeTab)
    ? activeTab
    : (visibleTabs[0]?.no ?? 1)
  // 栅格列数是**页签级事实**：取当前页签自己的列数（库内 NOT NULL DEFAULT 4）。
  // 运行态、设计器画板与保存期夹取三处同取这一处解析（resolveTabColumns），
  // 于是"页签 1 一行两列、页签 2 一行一列"在两端都成立。
  const activeTabColumns = resolveTabColumns(form.tabs, activeTabNo)

  // 自定义按钮（单据操作）：只在浏览态出现，界面有未保存改动时禁用（操作作用于已落库的单据状态）。
  const masterActionItems = (form.userActions ?? []).filter(action => action.placement !== 'detail')
  /** 本模块的可见报表（服务端已按模块 REPORT_TAG + 例外行收紧过滤，前端不再自己判权限）。 */
  const reportOptions = moduleReports.data?.reports ?? []

  // 浏览态动作（固定顺序，只由能力与权限决定；曾经的白名单配置列已随迁移 320 退役）：
  // back/prev/next/new(primary)/copy/edit/delete/approve|deapprove/history/close|unclose/attach/print/report/help
  // + 自定义按钮（单据级，排在标准动作之后）。
  const viewItems: ErpCommandItem[] = isView ? (() => {
                const currentKey = buildKey(form, masterValues)
                const master = recordQuery.data?.master
                // Document status (server-returned): APPROVED / FINISHED
                const isConfirmed = master?.[LIFECYCLE_KEYS.approved] === true
                const isFinished = master?.[LIFECYCLE_KEYS.finished] === true
                // A3：在途流程状态（WF_MONITOR.WF_STATE='0'）——流程审批中的单据禁止编辑/删除，批核改显示撤回
                const flowInProgress = recordQuery.data?.flowState === 'InProgress'
                // 单据状态只有记录返回后才知道：记录未就绪时不做"可编辑/可删除"假设，先禁用，
                // 否则这两个按钮会先以可用态渲染一帧、记录到达后再变灰（批核/结案类按钮自带 master 判空，
                // 未就绪时本就不渲染，不受此影响）。
                const statusUnknown = Boolean(keyParam) && !recordQuery.isSuccess
                // 已结案：解批/编辑/删除禁用；已审批：批核/编辑/删除禁用；在途流程：编辑/删除禁用（按钮禁用而非隐藏，  语义）
                const editDisabled = statusUnknown || isFinished || isConfirmed || flowInProgress
                const deleteDisabled = statusUnknown || isFinished || isConfirmed || flowInProgress
                const capabilityItems = buildViewToolbarItems(form, { master, isFinished, flowInProgress, keyParam }, {
                  openApprove: () => openApprove(),
                  deapprove: () => workflow.mutate({ action: 'deapprove' }),
                  endcase: () => finish.mutate('endcase'),
                  unendcase: () => finish.mutate('unendcase'),
                  openPrint,
                  workflowPending: workflow.isPending,
                  finishPending: finish.isPending,
                })
                return [
                  { action: 'back', onClick: back },
                  ...(navKeys && navIndex != null && !inRecordTab ? [
                    { action: 'prior', disabled: navIndex <= 0, onClick: () => goNeighbor(-1) },
                    { action: 'next', disabled: navIndex >= navKeys.length - 1, onClick: () => goNeighbor(1) },
                  ] satisfies ErpCommandItem[] : []),
                  ...(form.canAddNew && form.hasAdd && !inRecordTab
                    ? [{ action: 'new', variant: 'primary', onClick: () => navigate(workbenchNew(moduleId)) } satisfies ErpCommandItem]
                    : []),
                  ...(form.ifCopy && form.canAddNew && keyParam && !inRecordTab
                    ? [{ action: 'copy', onClick: () => navigate(workbenchCopy(moduleId, currentKey)) } satisfies ErpCommandItem]
                    : []),
                  ...(form.canEdit && form.hasEdit && keyParam
                    ? [{ action: 'edit', disabled: editDisabled, onClick: () => navigate(workbenchEdit(moduleId, currentKey)) } satisfies ErpCommandItem]
                    : []),
                  // 删除为浏览态标准动作：权限 canDelete ∧ 单据状态，不依赖任何白名单配置
                  ...(form.canDelete && keyParam
                    ? [{ action: 'delete', variant: 'danger', disabled: deleteDisabled, onClick: () => void deleteRecord() } satisfies ErpCommandItem]
                    : []),
                  ...capabilityItems.filter(item => item.action === 'approve' || item.action === 'deapprove'),
                  // A3：在途流程时显示「撤回」（发起人），撤回后可编辑并重新送审——与批核同位互斥
                  ...(flowInProgress && keyParam
                    ? [{ action: 'withdraw', loading: withdraw.isPending, onClick: () => withdraw.mutate() } satisfies ErpCommandItem]
                    : []),
                  // 审批历史（流程信息）——流程模块浏览态显示
                  ...(form.hasWorkflow && keyParam
                    ? [{ action: 'history', onClick: () => setHistoryOpen(true) } satisfies ErpCommandItem]
                    : []),
                  ...capabilityItems.filter(item => item.action === 'endcase' || item.action === 'unendcase'),
                  ...(form.canFileView && keyParam ? [{ action: 'attach', onClick: () => setAttachOpen(true) } satisfies ErpCommandItem] : []),
                  ...capabilityItems.filter(item => item.action === 'print'),
                  // 报表：模块级动作，定序在**打印之后**（与 ADR-018 的按钮定序一致）。
                  // 它是"看这个模块的报表"，不作用于当前这张单据，因此不受单据级动作集控制；
                  // 模块下没有可见报表时整项不渲染。
                  // 「帮助」按钮已随迁移 321 退场（HELP_URL 物理删除，旧值本就不可达）。
                  ...(reportOptions.length > 0
                    ? [{ action: 'report', onClick: () => setReportListOpen(true) } satisfies ErpCommandItem]
                    : []),
                  // 自定义按钮（单据级）固定排在标准动作之后，顺序由配置的 SEQ 决定
                  //（配置只决定动作有无与相对顺序，不改变标准动作的固定位置）。
                  ...masterActionItems.map(action => ({
                    action: `doc-action:${action.key}`,
                    icon: <IconPlayerPlay size={16} />,
                    title: documentAction.canRun ? action.label : '界面有未保存改动，请先保存',
                    label: action.label,
                    disabled: !documentAction.canRun,
                    loading: documentAction.busyKey === action.key,
                    onClick: () => void documentAction.run(action),
                  } satisfies ErpCommandItem)),
                ]
  })() : []
  /** 浏览态右侧状态区：批核/结案徽标；无结案能力的模块只显示批核。 */
  const statusBar = isView ? (
    <LifecycleStatusBar
      form={form}
      master={recordQuery.data?.master}
      flowInProgress={recordQuery.data?.flowState === 'InProgress'}
      history={lifecycleHistoryQuery.data?.entries ?? null}
      historyLoading={lifecycleHistoryQuery.isFetching}
      onHistoryOpen={() => setLifecycleHistoryOpen(true)}
    />
  ) : null

  // 工具栏：整页与弹窗方式都渲染在表单卡顶部、页签行上方——两态位置一致。
  // 动作一律「图标 + 文字」，两种方式都按实际宽度动态折叠：能放几个放几个，其余进「更多」，
  // 窄窗体下按钮不再被挤压换行。
  const formToolbar = isView ? (
    <ResponsiveFormToolbar
      items={viewItems}
      status={statusBar}
      fallbackVisibleActions={PRIMARY_ACTION_KEYS}
      dialog={inDialog}
    />
  ) : (
    <div className="erp-form-toolbar">
      {isCopy && <span className="small text-secondary align-self-center">复制模式：以选中记录为模板，保存后生成新单据</span>}
      <ErpCommandBar items={[
        { action: 'save', label: '保存', variant: 'primary', loading: save.isPending, onClick: () => { if (validateClient()) save.mutate() } },
        { action: 'cancel', label: '取消', onClick: back },
      ]} />
      {form.canFileView && keyParam && (
        <ErpCommandBar items={[{ action: 'attach', visible: true, onClick: () => setAttachOpen(true) }]} />
      )}
      <div className="erp-form-status-stack">{statusBar}</div>
    </div>
  )
  // 弹窗打开方式：同一份表单内容换个容器（统一弹窗组件）——地址与路由不变，
  // 这样"弹窗"不引入第二套渲染路径：保存、校验、脏位登记、权限判定全走同一条。
  const formPage = (
    // 整页方式与弹窗方式共用这份内容；只有整页要把"工具栏 + 页签 + 字段区"收进同一张白卡
    // （弹窗的工具栏已经由窗体第一行承担，再套一层卡会变成两层框）。
    <div className={`erp-base-page erp-form-page${inDialog ? '' : ' erp-base-page erp-form-page-full'}`}>
      {saveError ? <div className="alert alert-danger mb-0">{saveError}</div> : null}
      {warnings && warnings.length > 0 ? (
        <div className="alert alert-warning mb-0 d-flex justify-content-between align-items-center" role="alert">
          <span>{warnings.map(warning => warning.message).join('；')}</span>
          <button type="button" className="btn-close" aria-label="关闭" onClick={() => setWarningsDismissed(true)} />
        </div>
      ) : null}
      <section className="card erp-form-card">
        <div className="card-body">
          {formToolbar}
          {hasTabs ? (
            <ul className="nav nav-tabs erp-form-tabs">
              {visibleTabs.map(tab => {
                const errorCount = tabErrorCounts.get(tab.no) ?? 0
                const tabColumns = resolveTabColumns(form.tabs, tab.no)
                return (
                  <li className="nav-item" key={tab.no}>
                    <button
                      type="button"
                      className={`nav-link${activeTabNo === tab.no ? ' active' : ''}`}
                      title={`${tab.title}：一行 ${tabColumns} 列`}
                      onClick={() => setActiveTab(tab.no)}
                    >
                      {tab.title}
                      {errorCount > 0 ? <span className="erp-tab-error-badge">{errorCount}</span> : null}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}
          <MasterFormGrid
            form={form}
            activeTabNo={activeTabNo}
            // 弹窗与整页同一套：都摆页签、都只看当前页签的字段（列数按页签取，见 activeTabColumns）
            hasTabs={hasTabs}
            columns={activeTabColumns}
            masterValues={masterValues}
            fieldErrors={fieldErrors}
            viewing={isView}
            canSetup={form.canSetup}
            masterAmountLocked={masterAmountLocked}
            chooserMenuKey={sourceMenu?.kind === 'master' ? sourceMenu.field.key : null}
            chooserMenuDirection={sourceMenu?.direction ?? 'down'}
            onFieldChange={changeMasterValue}
            onOpenChooser={openMasterChooser}
            onFieldSetup={openFieldSetup}
            onFieldBlur={blurMasterField}
          />
          {/* 浏览态固定区：建立/修改/批核/结案经办信息；不参与版式、不占页签，
              无结案能力的模块只有三组，组宽等分。新增/编辑态不渲染。 */}
          {isView ? (
            <LifecycleInfoBlock form={form} master={recordQuery.data?.master} />
          ) : null}
        </div>
      </section>
      {detailTables.length > 0 && activeDetailFields.length > 0 ? (
        <>
          <ErpSplitHandle split={split} />
          <DetailFormGrid
          style={split.bottomStyle}
          form={activeForm ?? form}
          detailTabs={detailGridTabs}
          activeDetailTable={activeDetailId}
          onSelectDetailTable={handleSelectDetailTable}
          detailRows={detailRows}
          detailErrors={detailErrors}
          sortedIndices={sortedIndices}
          detailSort={detailSort}
          selectedDetailRows={selectedDetailRows}
          viewing={isView}
          actions={detailActionButtons}
          storageKey={detailTables.length > 1 ? `form-detail-${moduleId}-${activeDetailId ?? ''}` : `form-detail-${moduleId}`}
          onAddRow={addDetailRow}
          onImportDetail={(activeDetail?.detailImportEnabled ?? form.detailImportEnabled) ? openDetailImport : undefined}
          onRemoveSelected={removeSelectedDetailRows}
          chooserMenuKey={sourceMenu?.kind === 'detail' ? sourceMenu.field.key : null}
          chooserMenuDirection={sourceMenu?.direction ?? 'down'}
          onFieldChange={updateDetailField}
          onChoose={openDetailChooser}
          onFieldBlur={blurDetailField}
          onSortChange={handleDetailSortingChange}
          onSelectionChange={handleDetailRowSelectionChange}
          onResize={saveDetailWidth}
          onPasteRange={pasteDetailRange}
          onClearRange={clearDetailRange}
          onFillDown={fillDetailRangeDown}
          />
        </>
      ) : null}
      {detailImportOpen && formQuery.data ? (
        <DetailImportDialog
          moduleId={moduleId}
          mode={isEdit ? 'edit' : 'new'}
          tableId={activeDetailId}
          masterValues={masterValues}
          onClose={() => setDetailImportOpen(false)}
          onImport={importDetailRows}
        />
      ) : null}
      {chooserField ? (
        <UnifiedChooser
          open
          title={chooserTitle(chooserField)}
          source={chooserSourceOf(chooserField, chooserSource, chooserSerial, masterValues)}
          mode="single"
          masterValues={masterValues}
          onPick={rows => applyChooser(chooserField, rows[0])}
          onClose={() => { setChooserField(null); setChooserSerial(null) }}
          resizable
          storageKey={`chooser-${moduleId}-${chooserField.key}`}
          emptyText="没有可选数据。"
        />
      ) : null}
      {detailChooser ? (
        <UnifiedChooser
          open
          title={chooserTitle(detailChooser.field)}
          source={chooserSourceOf(
            detailChooser.field, detailChooserSource, detailChooserSerial, detailRows[detailChooser.index],
          )}
          mode={detailChooser.field.chooseMultiple ? 'multi' : 'single'}
          masterValues={masterValues}
          detailValues={detailRows[detailChooser.index] ?? undefined}
          onPick={rows => applyDetailChooser(detailChooser.index, detailChooser.field, rows)}
          onClose={() => { setDetailChooser(null); setDetailChooserSerial(null) }}
          resizable
          storageKey={`chooser-${moduleId}-${detailChooser.field.key}`}
          emptyText="没有可选数据。"
        />
      ) : null}
      {sourceMenu ? (
        <ChooserSourceMenu
          anchor={sourceMenu.anchor}
          direction={sourceMenu.direction}
          sources={sourceMenu.field.choosers.filter(item => item.active && item.table)}
          onClose={() => setSourceMenu(null)}
          onPick={source => {
            if (sourceMenu.kind === 'master') {
              setChooserField(sourceMenu.field)
              setChooserSerial(source.serialNo)
              setChooserSource(source)
            } else {
              setDetailChooser({ index: sourceMenu.index, field: sourceMenu.field })
              setDetailChooserSerial(source.serialNo)
              setDetailChooserSource(source)
            }
            setSourceMenu(null)
          }}
        />
      ) : null}
      {attachOpen && keyParam && (
        <AttachmentDialog
          moduleId={Number(moduleId)}
          masterTable={form.masterTable}
          recordKey={buildKey(form, masterValues)}
          title={form.title}
          canUpload={form.canFileUpda}
          canEdit={form.canFileEdit}
          canDelete={form.canFileDele}
          onClose={() => setAttachOpen(false)}
        />
      )}
      {approveOpen && (
        <Modal
          title="送审确认"
          onClose={() => setApproveOpen(false)}
          dialogClassName="erp-dialog-sm"
          ariaLabel="送审确认"
          footer={<>
            <Button variant="secondary" onClick={() => setApproveOpen(false)}>取消</Button>
            <Button variant="primary" loading={workflow.isPending} onClick={() => workflow.mutate({ action: 'approve', message: submitMessage })}>
              确认送审
            </Button>
          </>}
        >
          <div className="mb-2 text-secondary small">
            单据将进入审批链，审批完成前不可编辑/删除。可填写送审说明（选填）。
          </div>
          <input
            className="form-control"
            value={submitMessage}
            onChange={(event) => setSubmitMessage(event.target.value)}
            placeholder="送审说明…"
            aria-label="送审说明"
          />
        </Modal>
      )}
      {reportListOpen && (
        <Modal
          title="本模块报表"
          onClose={() => setReportListOpen(false)}
          ariaLabel="本模块报表"
          dialogClassName="erp-dialog-sm"
          footer={<Button variant="secondary" onClick={() => setReportListOpen(false)}>关闭</Button>}
        >
          {/* 只列当前账号可见的报表：清单来自服务端，前端不猜权限 */}
          {reportOptions.length === 0 ? (
            <EmptyState size="compact" title="没有可见的报表" description="当前模块没有对当前账号可见的报表。" />
          ) : (
            <ul className="list-group list-group-flush">
              {reportOptions.map(option => (
                <li key={option.reportId} className="list-group-item d-flex justify-content-between align-items-center">
                  <Button
                    variant="link"
                    className="text-start"
                    onClick={() => {
                      setReportListOpen(false)
                      openTab(`/report/${encodeURIComponent(option.reportId)}`, { locate: true })
                    }}
                  >
                    {option.reportName}
                  </Button>
                  {option.isDefault && <span className="badge text-bg-light">默认</span>}
                </li>
              ))}
            </ul>
          )}
        </Modal>
      )}
      {historyOpen && keyParam && (
        <Modal
          title="审批历史（流程信息）"
          onClose={() => setHistoryOpen(false)}
          ariaLabel="审批历史"
          bodyStyle={{ maxHeight: '60dvh', overflowY: 'auto' }}
          footer={<Button variant="secondary" onClick={() => setHistoryOpen(false)}>关闭</Button>}
        >
                {historyQuery.isPending ? <LoadingState size="compact" label="正在加载审批历史…" /> : historyQuery.isError ? (
                  <ErrorState size="compact" message={describeApiError(historyQuery.error, '审批历史加载失败。')} onRetry={() => void historyQuery.refetch()} />
                ) : (
                  <WorkflowTimeline rows={(historyQuery.data?.rows ?? []) as WorkflowTimelineRow[]} emptyText="暂无审批记录" />
                )}
        </Modal>
      )}
      {fieldSetupMenu ? (
        <div
          className="erp-field-setup-overlay"
          onClick={() => setFieldSetupMenu(null)}
          onContextMenu={event => { event.preventDefault(); setFieldSetupMenu(null) }}
        >
          <div
            ref={fieldSetupPlacement.ref}
            className="erp-field-setup-menu"
            role="menu"
            style={{ left: fieldSetupPlacement.left, top: fieldSetupPlacement.top }}
            onClick={event => event.stopPropagation()}
          >
            <div className="erp-field-setup-header">{fieldSetupMenu.field.label}</div>
            <button
              type="button"
              className="erp-field-setup-item"
              role="menuitem"
              onClick={() => {
                openTab(`/admin/fields/${encodeURIComponent(form.masterTable)}/${encodeURIComponent(fieldSetupMenu.field.key)}?moduleId=${moduleId}`, { locate: true })
                setFieldSetupMenu(null)
              }}
            >
              字段设置
            </button>
            {/* 版式设计入口：无设计权的用户不渲染该菜单项（服务端写端点仍独立鉴权） */}
            {form.canFormDesign ? (
              <button
                type="button"
                className="erp-field-setup-item"
                role="menuitem"
                onClick={() => {
                  setFieldSetupMenu(null)
                  const next = new URLSearchParams(searchParams)
                  next.set('design', '1')
                  navigate(`${location.pathname}?${next.toString()}`)
                }}
              >
                表单设计
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
      {/* 单据操作（自定义按钮）的参数表单与二次确认：探路返回的"将会发生什么"在这里给用户看 */}
      {documentAction.dialog}
    </div>
  )
  // 弹窗方式下关闭走窗体右上角 X 或工具栏「返回 / 取消」，未保存改动照样由工作区脏位登记兜住
  return inFormShell(formPage)
}

/**
 * 上报一次"服务端拒绝"，让助手能回答"刚才为什么没保存上"。
 * 只上报服务端给出的错误码——客户端自造的错误没有服务端码，服务端白名单也会丢弃。
 */
function reportSaveRejection(cause: unknown, message: string): void {
  if (cause instanceof ApiError && cause.body?.code) {
    reportServerNotice(cause.body.code, message)
  }
}
