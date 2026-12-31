import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { IconPencil, IconPlus, IconTrash } from '@tabler/icons-react'
import { LoadingState } from '../../components/common/AsyncState'
import { TabbedPanel, type TabbedPanelTab } from '../../components/common/TabbedPanel'
import { Button } from '../../components/ui/Button'
import { apiClient } from '../../services/api'
import { DataSourceEditorModal } from './DataSourceEditorModal'
import {
  parseFilterRows,
  parseReturnRows,
  serializeFilterRows,
  serializeReturnRows,
  type FilterRowDraft,
  type ReturnRowDraft,
} from './chooserDraft'
import { ConvertFunctionBuilder, VirtualExpressionBuilder } from './ExpressionBuilders'
import {
  buildExpression,
  emptyModel,
  modelFromStructure,
  modelIssue,
  type ExpressionModel,
  type ExpressionRegistry,
  type ExpressionStructure,
  type TableColumn,
  type TableRelations,
} from './expressionBuilder'
import {
  FIELD_TYPES,
  FIELD_TYPE_LABELS,
  allowsOptionsFieldType,
  allowsPlaceholderFieldType,
  allowsRangeFieldType,
  allowsRegexFieldType,
  defaultFieldDisplayFormat,
  fieldFormatPresets,
  isAffinityCompatible,
  type FieldType,
} from '../../lib/fieldTypes'

/** 与 14 个系统抽象类型同步的显示预设（ADR-049）。 */
function formatPresetsFor(dataType: string): readonly string[] {
  return fieldFormatPresets(dataType)
}

/**
 * 切换字段类型时的配置清理（ADR-049 D4）：清空与新类型不兼容的配置项，
 * 返回新草稿与被清理项名称，供表单给出一次性说明。
 */
function applyTypeChange(value: FieldMeta, nextType: FieldType): { next: FieldMeta; cleared: string[] } {
  const next: FieldMeta = { ...value, dataType: nextType }
  const cleared: string[] = []
  if (!allowsRegexFieldType(nextType) && (next.regex || next.regexMessage)) {
    next.regex = null
    next.regexMessage = null
    cleared.push('正则表达式/格式提示')
  }
  if (!allowsOptionsFieldType(nextType) && next.options) {
    next.options = null
    cleared.push('下拉选项')
  }
  if (!allowsRangeFieldType(nextType) && (next.minValue || next.maxValue)) {
    next.minValue = null
    next.maxValue = null
    cleared.push('最小值/最大值')
  }
  if (!allowsPlaceholderFieldType(nextType) && next.placeholder) {
    next.placeholder = null
    cleared.push('占位提示')
  }
  return { next, cleared }
}

export interface ChooserSource {
  active: boolean
  table: string | null
  description: string | null
  moduleId: number | null
  filter: string | null
  returnMapping: string | null
  serialNo: number | null
}

export interface FieldInput {
  label: string
  dataType: string
  width: number
  align: string | null
  headerAlign: string
  format: string | null
  isVisible: boolean
  isDefault: boolean
  isQueryable: boolean
  isReadonly: boolean
  isRequired: boolean
  isCost: boolean
  isSecrecy: boolean
  defaultValue: string | null
  verifyIndex: number | null
  regex: string | null
  remark: string | null
  browseUrl: string | null
  browseModuleId: number | null
  onlyChoose: boolean
  chooseMultiple: boolean
  choosePage: string | null
  choosers: ChooserSource[]
  canCopy: boolean
  /** 下拉选项枚举（FORM_OPTIONS）：有值即渲染下拉框；字段取值语义，与表单版式无关。 */
  options: string | null
  /** 虚拟表达式（仅虚拟字段提交）：空串 = 清空，null/缺省 = 本次不改。 */
  virtualExpression?: string | null
  /** 受控转换函数名：空串 = 清空，null/缺省 = 本次不改。 */
  convertFunction?: string | null
  /** 字段帮助（F_HELP）：随表单定义下发，显示在主表字段标签后的 "?"。 */
  help: string | null
  /** 输入框占位提示（PLACEHOLDER）。 */
  placeholder: string | null
  /** 允许的最小值/最大值（MIN_VALUE / MAX_VALUE，仅数值/日期字段）。 */
  minValue: string | null
  maxValue: string | null
  /** 必填/正则失败提示文案（VERIFY_MESSAGE / REGEX_MESSAGE）。 */
  verifyMessage: string | null
  regexMessage: string | null
}

export interface FieldMeta extends FieldInput {
  key: string
  tableId: string
  isVirtual: boolean
  virtualExpression: string | null
  isAutoIncrement: boolean
  convertFunction: string | null
  lastUpdatedBy: string | null
  lastUpdatedAt: string | null
  isPrimaryKey?: boolean
  physicalExists?: boolean
  physicalType?: string | null
  typeMatches?: boolean | null
  /** 单据生命周期系统列：结构锁定，仅名称/显示/备注类可改。 */
  isSystemColumn?: boolean
}

export interface SetupLookup {
  value: string
  label: string
}

/** 字段类型只接受 14 个系统抽象代码（与服务端 FieldTypeCatalog.All 一致，ADR-049）。 */

export type FieldSection = 'basic' | 'sources' | 'permissions' | 'advanced' | 'history'

const SECTION_TABS: TabbedPanelTab<FieldSection>[] = [
  { key: 'basic', label: '基本信息' },
  { key: 'sources', label: '数据来源' },
  { key: 'permissions', label: '权限与行为' },
  { key: 'advanced', label: '高级设置' },
]

/** 原始表达式输入的可访问名（与构建器控件区分，两者编辑同一份文本）。 */
const EXPRESSION_TEXT_LABELS: Record<ExpressionKind, string> = {
  virtual_exp: '虚拟表达式文本',
  convert_function: '转换函数文本',
}

/** 字段变更历史事件（AUDIT_EVENT，RESOURCE_TYPE=FIELD_ADMIN）。 */
export interface FieldHistoryChange {
  name: string
  oldValue: string | null
  newValue: string | null
}

export interface FieldHistoryEvent {
  occurredAt: string
  actorUserId: string
  /** 操作人姓名（后端对照 SYS_EMPLOYEE.Emp_Name 解析，缺省回退 user id）。 */
  actorName?: string
  action: string
  summary: string | null
  changes: FieldHistoryChange[]
}

export type ExpressionKind = 'virtual_exp' | 'convert_function'

export interface FieldEditorEndpoints {
  load: () => Promise<FieldMeta | null>
  save: (input: FieldInput, tableId: string, fieldId: string, original: FieldInput | null) => Promise<void>
  tables?: () => Promise<SetupLookup[]>
  modules?: () => Promise<SetupLookup[]>
  /** 受控表达式注册表（转换函数名 + 白名单版本）：构建器下拉的唯一来源。 */
  expressionRegistry?: () => Promise<ExpressionRegistry>
  /** 表达式结构回读：构建器初始化（服务端解析器，前端不另立语法）。 */
  parseExpression?: (kind: ExpressionKind, expression: string | null) => Promise<ExpressionStructure>
  /** 表关联白名单（QUERY_RELATION）：虚拟表达式构建器的跨表引用候选。 */
  tableRelations?: (tableId: string) => Promise<TableRelations>
  /** 表列（物理列 + 受控虚拟列）：构建器的列选项。 */
  tableColumns?: (tableId: string) => Promise<TableColumn[]>
}

/**
 * 构建器与表达式文本的同步状态：
 * pending/loading = 结构回读中；ready = 构建器与文本一致可编辑；
 * idle = 文本被手工编辑，构建器待按文本重新载入；unsupported = 构建器不覆盖的形态，只能用原始文本。
 */
type StructureState =
  | { status: 'pending' }
  | { status: 'loading' }
  | { status: 'ready'; model: ExpressionModel }
  | { status: 'idle' }
  | { status: 'unsupported' }
  | { status: 'error'; message: string }

const EXPRESSION_KINDS: ExpressionKind[] = ['virtual_exp', 'convert_function']

function initialStructure(): Record<ExpressionKind, StructureState> {
  return {
    virtual_exp: { status: 'pending' },
    convert_function: { status: 'pending' },
  }
}

interface FieldEditorFormProps {
  mode: 'new' | 'edit'
  tableId: string
  fieldKey?: string
  endpoints: FieldEditorEndpoints
  onCancel: () => void
  onSaved: () => void
  /** 全尺寸页面模式：追加「变更历史」选项卡（AUDIT_EVENT 字段级明细）。 */
  historyTab?: boolean
  /** 保存动作句柄（页面工具栏按钮触发 Form 内部保存；React 19 ref 作为普通 prop）。 */
  actionRef?: React.MutableRefObject<{ save: () => void; saveAsync: () => Promise<void> } | null>
  /** 保存状态回调（页面工具栏按钮禁用/loading 联动；dirty 供页面做未保存离开确认）。 */
  onStateChange?: (state: { canSave: boolean; saving: boolean; dirty: boolean }) => void
  /** 底部操作区渲染（弹窗用）；页面模式由页面工具栏承担，不传。 */
  renderActions?: (action: { canSave: boolean; saving: boolean; onSave: () => void; onCancel: () => void }) => React.ReactNode
}

function emptyChoosers(): ChooserSource[] {
  return []
}

function emptyDraft(tableId: string): FieldMeta {
  return {
    key: '', tableId,
    label: '', dataType: 'TEXT', width: 100, align: '', headerAlign: 'center', format: null,
    isVisible: true, isDefault: true, isQueryable: true, isReadonly: false, isRequired: false,
    isCost: false, isSecrecy: false, defaultValue: null, verifyIndex: null, regex: null, remark: null,
    browseUrl: null, browseModuleId: null, onlyChoose: false, chooseMultiple: false, choosePage: null,
    choosers: emptyChoosers(),
    options: null,
    help: null,
    placeholder: null, minValue: null, maxValue: null, verifyMessage: null, regexMessage: null,
    isVirtual: false, virtualExpression: null, canCopy: true, isAutoIncrement: false, convertFunction: null,
    lastUpdatedBy: null, lastUpdatedAt: null,
  }
}

/**
 * 草稿 → 提交载荷：表达式随字段一起保存，故这两种值留在 input 里一起提交。
 * 空串 = 清空；虚拟表达式只对虚拟字段提交（非虚拟字段上它不生效，也不该被动过）。
 */
function extractInput(meta: FieldMeta): FieldInput {
  const { key: _key, tableId: _tableId, isVirtual, isAutoIncrement: _auto, virtualExpression, convertFunction, lastUpdatedBy: _by, lastUpdatedAt: _at, ...input } = meta
  return {
    ...input,
    virtualExpression: isVirtual ? virtualExpression ?? '' : null,
    convertFunction: convertFunction ?? '',
  }
}

/** 表达式文本读取（草稿按 kind 取对应列）；写入统一走 setExpressionValue。 */
function currentExpression(meta: FieldMeta, kind: ExpressionKind): string | null {
  return kind === 'virtual_exp' ? meta.virtualExpression : meta.convertFunction
}

function regexIssue(regex: string | null): string | null {
  if (!regex) return null
  try {
    new RegExp(regex)
    return null
  } catch {
    return '正则表达式无法编译，请检查语法。'
  }
}

function moveItem<T>(items: T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta
  if (target < 0 || target >= items.length) return items
  const next = [...items]
  const [item] = next.splice(index, 1)
  next.splice(target, 0, item)
  return next
}

/** 数据源构建器草稿统一按列表位置（i{index}）索引：初始化/弹窗读回/保存序列化三处同键。 */
function chooserUiKey(index: number): string {
  return `i${index}`
}

/** 把构建器行按列表位置合并回 choosers（保存序列化与 dirty 对比共用同一口径）。 */
function mergeChooserUi(
  value: FieldMeta,
  ui: Record<string, { filterRows: FilterRowDraft[]; returnRows: ReturnRowDraft[] }>,
): FieldMeta {
  return {
    ...value,
    choosers: value.choosers.map((source, index) => {
      const entry = ui[chooserUiKey(index)]
      return entry
        ? { ...source, filter: serializeFilterRows(entry.filterRows), returnMapping: serializeReturnRows(entry.returnRows) }
        : source
    }),
  }
}

export function FieldEditorForm({ mode, tableId, fieldKey, endpoints, onCancel, onSaved, historyTab = false, actionRef, onStateChange, renderActions }: FieldEditorFormProps) {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<FieldMeta | null>(null)
  const [original, setOriginal] = useState<FieldMeta | null>(null)
  const [section, setSection] = useState<FieldSection>('basic')
  // 高级设置构建器：结构回读状态 + 已解析键（字段标识 + 文本），同一文本只解析一次
  const [exprStructure, setExprStructure] = useState<Record<ExpressionKind, StructureState>>(initialStructure)
  const parsedRef = useRef<Record<ExpressionKind, string>>({ virtual_exp: '', convert_function: '' })
  // P2/P4 构建器状态：过滤行/回填行（按列表位置 i{index} 键）、来源表选择、列/目标字段选择
  const [chooserUi, setChooserUi] = useState<Record<string, { filterRows: FilterRowDraft[]; returnRows: ReturnRowDraft[] }>>({})
  const [dataSourceEditor, setDataSourceEditor] = useState<{ index: number } | null>(null)
  const [typeNotice, setTypeNotice] = useState<string | null>(null)
  // dirty 基线：取「构建器行回写后」的草稿快照，解析/序列化往返不产生假 dirty
  const baselineRef = useRef<string | null>(null)
  // 已初始化的字段标识：同字段后台重取（refetch/窗口聚焦）不覆盖编辑中的草稿
  const loadedKeyRef = useRef<string | null>(null)
  // 已应用的服务端快照版本（dataUpdatedAt）：保存后的失效重取带来新版本时才重建草稿
  const snapshotRef = useRef(-1)
  // 编辑中标记的 ref 镜像：载入效果据此判断"是否允许用服务端快照覆盖草稿"
  const dirtyRef = useRef(false)
  const [historyLimit, setHistoryLimit] = useState(20)

  useEffect(() => {
    if (mode !== 'new') return
    const empty = emptyDraft(tableId)
    setDraft(empty)
    setOriginal(null)
    setChooserUi({})
    baselineRef.current = JSON.stringify(empty)
    loadedKeyRef.current = `empty:${tableId}`
    setSection('basic')
    setTypeNotice(null)
  }, [mode, tableId])

  const loadQuery = useQuery({
    queryKey: ['field-editor', 'load', tableId, fieldKey ?? '', mode],
    queryFn: endpoints.load,
    enabled: Boolean(fieldKey) && (mode === 'edit' || mode === 'new'),
  })
  const historyQuery = useQuery({
    queryKey: ['field-admin', 'history', tableId, fieldKey ?? ''],
    queryFn: async () => fieldKey
      ? apiClient.get<FieldHistoryEvent[]>(`/admin/fields/${encodeURIComponent(tableId)}/${encodeURIComponent(fieldKey)}/history`)
      : [],
    enabled: historyTab && mode === 'edit' && Boolean(fieldKey),
  })
  useEffect(() => {
    const data = loadQuery.data
    if (!data) return
    const loadedKey = `${mode}:${tableId}:${fieldKey ?? ''}`
    // 同字段：编辑中忽略后台重取（不覆盖未保存改动），未编辑且服务端快照有新版时才重建草稿
    //（保存成功后失效重取就靠这一步拿到最新快照，否则再次保存会用旧快照被乐观锁误判）
    if (loadedKeyRef.current === loadedKey
      && (dirtyRef.current || snapshotRef.current === loadQuery.dataUpdatedAt)) return
    loadedKeyRef.current = loadedKey
    snapshotRef.current = loadQuery.dataUpdatedAt
    const nextDraft = mode === 'edit' ? data : { ...data, key: '', tableId }
    const ui = Object.fromEntries(
      (data.choosers ?? []).map((source, index) => [
        chooserUiKey(index),
        { filterRows: parseFilterRows(source.filter), returnRows: parseReturnRows(source.returnMapping) },
      ]),
    )
    setDraft(nextDraft)
    setOriginal(mode === 'edit' ? data : null)
    parsedRef.current = { virtual_exp: '', convert_function: '' }
    setExprStructure(initialStructure())
    setChooserUi(ui)
    baselineRef.current = JSON.stringify(mergeChooserUi(nextDraft, ui))
    setTypeNotice(null)
  }, [mode, loadQuery.data, loadQuery.dataUpdatedAt, tableId, fieldKey])

  const tablesQuery = useQuery({
    queryKey: ['field-editor', 'tables'],
    queryFn: endpoints.tables ?? (async () => [] as SetupLookup[]),
    enabled: Boolean(endpoints.tables),
  })
  const modulesQuery = useQuery({
    queryKey: ['field-editor', 'modules'],
    queryFn: endpoints.modules ?? (async () => [] as SetupLookup[]),
    enabled: Boolean(endpoints.modules),
  })

  const lastPayloadRef = useRef<string | null>(null)
  const save = useMutation({
    mutationFn: async (value: FieldMeta) => {
      // P2/P4：把构建器行序列化回 FILTER_STRUCT / RETURN_ITEMS JSON
      const payload = mergeChooserUi(value, chooserUi)
      lastPayloadRef.current = JSON.stringify(payload)
      return endpoints.save(extractInput(payload), payload.tableId, payload.key, original ? extractInput(original) : null)
    },
    onSuccess: () => {
      // 保存成功后以提交内容为新基线，并同步归零 dirty（onSaved 触发的返回导航不得被离开确认拦截）
      if (lastPayloadRef.current != null) baselineRef.current = lastPayloadRef.current
      onStateChange?.({ canSave, saving: false, dirty: false })
      // 保存后服务端已是新值，而原快照仍是保存前的：失效重取，
      // 让再次保存（重复保存/离开确认保存）拿到最新快照，不被服务端乐观锁误判为并发修改
      void queryClient.invalidateQueries({ queryKey: ['field-editor', 'load', tableId, fieldKey ?? '', mode] })
      void queryClient.invalidateQueries({ queryKey: ['field-admin', 'fields', tableId] })
      onSaved()
    },
  })

  const updateChooser = (index: number, patch: Partial<ChooserSource>) => {
    setDraft(prev => prev ? { ...prev, choosers: prev.choosers.map((source, i) => i === index ? { ...source, ...patch } : source) } : prev)
  }

  const moveChooser = (index: number, delta: -1 | 1) => {
    if (!draft) return
    const keys = draft.choosers.map((_, i) => chooserUiKey(i))
    const nextKeys = moveItem(keys, index, delta)
    if (nextKeys === keys) return
    setDraft(prev => prev ? { ...prev, choosers: moveItem(prev.choosers, index, delta) } : prev)
    setChooserUi(prev => {
      // 构建器草稿跟随数据项一起搬移，保持「位置键 ↔ 数据」对齐
      const next: typeof prev = {}
      nextKeys.forEach((key, position) => { if (prev[key]) next[chooserUiKey(position)] = prev[key] })
      return next
    })
  }

  const removeChooser = (index: number) => {
    if (!draft) return
    const source = draft.choosers[index]
    if (!source) return
    if (!window.confirm(`确定要删除数据源「${source.description || source.table || '未命名数据源'}」吗？删除在保存字段后生效。`)) return
    setDraft(prev => prev ? { ...prev, choosers: prev.choosers.filter((_, i) => i !== index) } : prev)
    setChooserUi(prev => {
      const next: typeof prev = {}
      draft.choosers.forEach((_, i) => {
        if (i === index) return
        const entry = prev[chooserUiKey(i)]
        if (entry) next[chooserUiKey(i < index ? i : i - 1)] = entry
      })
      return next
    })
  }

  const expressionValue = (kind: ExpressionKind): string | null => (draft ? currentExpression(draft, kind) : null)
  const setExpressionValue = (kind: ExpressionKind, value: string | null) => {
    if (!draft) return
    if (kind === 'virtual_exp') setDraft({ ...draft, virtualExpression: value || null })
    else setDraft({ ...draft, convertFunction: value || null })
  }
  /** 结构回读键：字段标识 + 文本，同一文本只解析一次。 */
  const structureKey = (value: string) => `${fieldKey ?? ''}|${value}`

  /** 结构回读：结果落到构建器状态；期间文本已变则丢弃过期响应。 */
  const parseStructure = async (kind: ExpressionKind, value: string, table: string) => {
    const key = structureKey(value)
    parsedRef.current[kind] = key
    if (!value) {
      setExprStructure(prev => ({ ...prev, [kind]: { status: 'ready', model: emptyModel(kind, table) } }))
      return
    }
    if (!endpoints.parseExpression) {
      setExprStructure(prev => ({ ...prev, [kind]: { status: 'unsupported' } }))
      return
    }
    setExprStructure(prev => ({ ...prev, [kind]: { status: 'loading' } }))
    try {
      const structure = await endpoints.parseExpression(kind, value)
      if (parsedRef.current[kind] !== key) return
      const model = modelFromStructure(kind, structure, table)
      setExprStructure(prev => ({ ...prev, [kind]: model ? { status: 'ready', model } : { status: 'unsupported' } }))
    } catch (error) {
      if (parsedRef.current[kind] !== key) return
      setExprStructure(prev => ({ ...prev, [kind]: { status: 'error', message: error instanceof Error ? error.message : String(error) } }))
    }
  }

  // 打开高级设置时按当前文本识别形态；模型与文本一致时构建器可直接编辑
  useEffect(() => {
    if (section !== 'advanced' || !draft) return
    for (const kind of EXPRESSION_KINDS) {
      const value = currentExpression(draft, kind) ?? ''
      if (parsedRef.current[kind] === structureKey(value)) continue
      void parseStructure(kind, value, draft.tableId)
    }
    // 本效果即由表达式文本本身驱动，parseStructure 读的是同一批值
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section, draft?.tableId, draft?.virtualExpression, draft?.convertFunction, endpoints])

  /** 构建器改动：写回表达式文本；模型缺项时保留既有文本，只由构建器提示缺什么。 */
  const applyExpressionModel = (kind: ExpressionKind, model: ExpressionModel) => {
    setExprStructure(prev => ({ ...prev, [kind]: { status: 'ready', model } }))
    const text = buildExpression(kind, model)
    if (text === null) return
    parsedRef.current[kind] = structureKey(text)
    setExpressionValue(kind, text)
  }

  /** 原始文本编辑：构建器与文本不再同步，需显式「载入构建器」重建。 */
  const editExpressionText = (kind: ExpressionKind, value: string) => {
    parsedRef.current[kind] = structureKey(value)
    setExprStructure(prev => ({ ...prev, [kind]: { status: 'idle' } }))
    setExpressionValue(kind, value)
  }

  const isNew = mode === 'new'
  /** 系统列结构锁：新建态不涉及，编辑态锁定类型/校验/数据源/权限与分组。 */
  const locked = !isNew && draft?.isSystemColumn === true
  const tabs: TabbedPanelTab<FieldSection>[] = historyTab
    ? [...SECTION_TABS, { key: 'history', label: '变更历史' }]
    : SECTION_TABS
  const canSave = Boolean(draft && draft.label.trim() && draft.width >= 40 && draft.width <= 300
    && regexIssue(draft.regex) === null && (!isNew || (draft.key.trim() && draft.tableId.trim())))
  const dirty = draft != null && baselineRef.current != null
    && JSON.stringify(mergeChooserUi(draft, chooserUi)) !== baselineRef.current
  const lastStateRef = useRef<{ canSave: boolean; saving: boolean; dirty: boolean } | null>(null)
  useEffect(() => {
    dirtyRef.current = dirty
  }, [dirty])

  useEffect(() => {
    if (actionRef) {
      actionRef.current = {
        save: () => { if (draft) save.mutate(draft) },
        saveAsync: () => (draft ? save.mutateAsync(draft).then(() => undefined) : Promise.resolve()),
      }
    }
    const next = { canSave, saving: save.isPending, dirty }
    const last = lastStateRef.current
    if (!last || last.canSave !== next.canSave || last.saving !== next.saving || last.dirty !== next.dirty) {
      lastStateRef.current = next
      onStateChange?.(next)
    }
  })

  const renderBuilder = (kind: ExpressionKind) => {
    const state = exprStructure[kind]
    const currentTable = draft?.tableId ?? tableId
    const model = state.status === 'ready' ? state.model : emptyModel(kind, currentTable)
    const builderDisabled = state.status !== 'ready'
    const issue = state.status === 'ready' ? modelIssue(kind, state.model) : null
    const change = (next: ExpressionModel) => applyExpressionModel(kind, next)
    return (
      <div className="border rounded p-2 mb-2">
        <div className="d-flex justify-content-between align-items-center mb-1">
          <span className="text-secondary small">构建器（按服务端白名单/受限语法生成）</span>
          {(state.status === 'pending' || state.status === 'loading') && <span className="text-secondary small">正在识别表达式形态…</span>}
        </div>
        {kind === 'virtual_exp' && <VirtualExpressionBuilder currentTable={currentTable} model={model} onChange={change} endpoints={endpoints} disabled={builderDisabled} />}
        {kind === 'convert_function' && <ConvertFunctionBuilder model={model} onChange={change} endpoints={endpoints} disabled={builderDisabled} />}
        {issue && <div className="small mt-1 text-warning-emphasis">构建器尚未拼出可用表达式：{issue}（下方文本保持原值）</div>}
        {state.status === 'idle' && (
          <div className="d-flex align-items-center gap-2 mt-1">
            <span className="text-secondary small">表达式已手工编辑，构建器待同步。</span>
            <Button size="sm" variant="secondary" onClick={() => void parseStructure(kind, expressionValue(kind) ?? '', currentTable)}>载入构建器</Button>
          </div>
        )}
        {state.status === 'unsupported' && (
          <div className="text-secondary small mt-1">当前表达式为构建器不覆盖的形态（受控算术或未通过受控语法），请用下方原始文本编辑；清空文本后可用构建器新建。</div>
        )}
        {state.status === 'error' && (
          <div className="d-flex align-items-center gap-2 mt-1">
            <span className="text-danger small">构建器初始化失败：{state.message}</span>
            <Button size="sm" variant="secondary" onClick={() => void parseStructure(kind, expressionValue(kind) ?? '', currentTable)}>重试</Button>
          </div>
        )}
      </div>
    )
  }

  const renderExpressionRow = (kind: ExpressionKind, label: string, multiline: boolean, placeholder: string) => {
    const value = expressionValue(kind) ?? ''
    return (
      <div className="col-12">
        <label className="form-label">{label}</label>
        {renderBuilder(kind)}
        <div className="text-secondary small mb-1">原始表达式（构建器写入这里；构建器不覆盖的形态可直接编辑；保存字段即生效）</div>
        {multiline
          ? <textarea className="form-control font-monospace" rows={3} aria-label={EXPRESSION_TEXT_LABELS[kind]} value={value} placeholder={placeholder} onChange={(event) => editExpressionText(kind, event.target.value)} />
          : <input className="form-control" aria-label={EXPRESSION_TEXT_LABELS[kind]} value={value} placeholder={placeholder} onChange={(event) => editExpressionText(kind, event.target.value)} />}
      </div>
    )
  }

  return (
    <div>
      <datalist id="field-setup-tables">{tablesQuery.data?.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</datalist>
            <div>
              {mode === 'edit' && loadQuery.isPending ? (
                <LoadingState label="正在加载字段元数据…" />
              ) : mode === 'edit' && loadQuery.isError ? (
                <div className="alert alert-danger">无法加载该字段的元数据，请确认当前账号具有字段设置权限。</div>
              ) : draft ? (
                <div onPointerDown={event => event.stopPropagation()}>
                    <TabbedPanel tabs={tabs} activeKey={section} onActiveKeyChange={setSection} label="字段设置分区">
                    {typeNotice && (
                      <div className="alert alert-info py-2 px-3 small" role="status">{typeNotice}</div>
                    )}
                    <div className="row g-3">
                    {section === 'basic' && <>
                      <div className="col-md-4">
                        <label className="form-label">数据表</label>
                        {isNew ? (
                          <input className="form-control" list="field-setup-tables" value={draft.tableId} onChange={event => setDraft({ ...draft, tableId: event.target.value })} />
                        ) : (
                          <input className="form-control" value={draft.tableId} disabled />
                        )}
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">字段名称</label>
                        {isNew ? (
                          <input className="form-control" value={draft.key} onChange={event => setDraft({ ...draft, key: event.target.value })} />
                        ) : (
                          <input className="form-control" value={draft.key} disabled />
                        )}
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">字段标题</label>
                        <input className="form-control" value={draft.label} onChange={event => setDraft({ ...draft, label: event.target.value })} />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">字段类型</label>
                        <select
                          className="form-select"
                          value={draft.dataType}
                          disabled={locked}
                          onChange={event => {
                            const nextType = event.target.value as FieldType
                            const result = applyTypeChange(draft, nextType)
                            setDraft(result.next)
                            if (draft.dataType !== nextType) {
                              setTypeNotice(result.cleared.length > 0
                                ? `已切换字段类型为 ${nextType}，并清空新类型不支持的配置：${result.cleared.join('、')}。`
                                : `已切换字段类型为 ${nextType}。`)
                            }
                          }}
                        >
                          {FIELD_TYPES.map((type) => (
                            <option key={type} value={type}>{type}（{FIELD_TYPE_LABELS[type]}）</option>
                          ))}
                        </select>
                        {!isNew && (
                          <div className="form-hint">
                            类型决定录入控件、校验与显示格式；物理列类型与长度/精度/小数位只从 sys.columns 读取，物理亲和性不一致仅提示、不阻塞保存
                          </div>
                        )}
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">列宽</label>
                        <input type="number" min="40" max="300" className="form-control" value={draft.width} onChange={event => setDraft({ ...draft, width: Number(event.target.value) })} />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">对齐</label>
                        <select className="form-select" value={draft.align ?? ''} onChange={event => setDraft({ ...draft, align: event.target.value })}>
                          <option value="">默认（数字右对齐 / 其它左对齐）</option>
                          <option value="left">左对齐</option>
                          <option value="center">居中</option>
                          <option value="right">右对齐</option>
                        </select>
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">标题对齐</label>
                        <select className="form-select" value={draft.headerAlign} onChange={event => setDraft({ ...draft, headerAlign: event.target.value })}>
                          <option value="left">左对齐</option>
                          <option value="center">居中</option>
                          <option value="right">右对齐</option>
                        </select>
                      </div>
                      <div className="col-md-4">
                        <label className="form-label" htmlFor="field-display-format">显示格式</label>
                        <input
                          id="field-display-format"
                          className="form-control"
                          list="field-format-presets"
                          value={draft.format ?? ''}
                          onChange={event => setDraft({ ...draft, format: event.target.value })}
                          placeholder={draft.dataType === 'DATE' || draft.dataType === 'DATETIME' || draft.dataType === 'TIME' ? 'yyyy-MM-dd' : '#,##0.00'}
                        />
                        <datalist id="field-format-presets">
                          {formatPresetsFor(draft.dataType ?? '').map(preset => <option key={preset} value={preset} />)}
                        </datalist>
                        <div className="form-hint">
                          从下拉选常用格式，或直接输入。留空按类型默认：{defaultFieldDisplayFormat(draft.dataType)}；渲染时仍会做格式合法性校验。
                        </div>
                      </div>
                      <div className="col-md-4 d-flex flex-wrap gap-3">
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isVisible} onChange={() => setDraft({ ...draft, isVisible: !draft.isVisible })} />
                          <span className="form-check-label">可见</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isDefault} onChange={() => setDraft({ ...draft, isDefault: !draft.isDefault })} />
                          <span className="form-check-label">默认字段</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isQueryable} onChange={() => setDraft({ ...draft, isQueryable: !draft.isQueryable })} />
                          <span className="form-check-label">允许查询</span>
                        </label>
                      </div>
                      {!isNew && (
                        <div className="col-12 d-flex gap-2 flex-wrap align-items-center">
                          <span className={`badge ${draft.isPrimaryKey ? 'bg-blue-lt' : 'bg-secondary-lt'}`}>主键{draft.isPrimaryKey ? '：是' : '：否'}</span>
                          <span className={`badge ${draft.physicalExists === false ? 'bg-danger-lt' : 'bg-green-lt'}`}>
                            物理列：{draft.physicalExists === false ? '不存在' : draft.physicalType ?? '未知'}
                          </span>
                          {draft.physicalExists && draft.physicalType && !isAffinityCompatible(draft.dataType, draft.physicalType) && (
                            <span className="badge bg-warning-lt">类型不一致（元数据 {draft.dataType} / 物理 {draft.physicalType ?? '—'}）</span>
                          )}
                        </div>
                      )}
                      {!isNew && draft.physicalExists === false && !draft.isVirtual && (
                        <div className="col-12">
                          <div className="alert alert-warning py-2 px-3 small mb-0">
                            该字段元数据引用的物理列不存在（幽灵字段），列表已默认隐藏。编辑仅影响元数据，不影响查询与录入。
                          </div>
                        </div>
                      )}
                    <div className="col-12">
                      <hr className="my-2" />
                    </div>
                      <div className="col-md-4">
                        <label className="form-label">默认值</label>
                        <input className="form-control" value={draft.defaultValue ?? ''} disabled={locked} onChange={event => setDraft({ ...draft, defaultValue: event.target.value })} />
                        <div className="form-hint">保存时按字段类型与物理元数据校验（非法默认值会被服务端拒绝）；布尔统一保存为 1/0。</div>
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">检验顺序</label>
                        <input type="number" className="form-control" value={draft.verifyIndex ?? ''} onChange={event => setDraft({ ...draft, verifyIndex: event.target.value === '' ? null : Number(event.target.value) })} />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">正则表达式</label>
                        <input
                          className={`form-control${regexIssue(draft.regex) ? ' is-invalid' : ''}`}
                          value={draft.regex ?? ''}
                          disabled={locked || !allowsRegexFieldType(draft.dataType)}
                          placeholder={allowsRegexFieldType(draft.dataType) ? '如 ^[A-Z0-9]{8}$' : '仅文本、长文本或整数字段可配置正则'}
                          onChange={event => setDraft({ ...draft, regex: event.target.value })}
                        />
                        {regexIssue(draft.regex) && <div className="invalid-feedback">{regexIssue(draft.regex)}</div>}
                        {!allowsRegexFieldType(draft.dataType) && (
                          <div className="form-hint">正则表达式仅对文本（TEXT/LONG_TEXT）与整数字段开放；数值/日期由类型规则保证。</div>
                        )}
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">下拉选项（FORM_OPTIONS）</label>
                        <input
                          className="form-control"
                          value={draft.options ?? ''}
                          disabled={locked || !allowsOptionsFieldType(draft.dataType)}
                          placeholder={allowsOptionsFieldType(draft.dataType)
                            ? '如 O=外含税;I=内含税;N=不含税；有值即渲染下拉框；标签末尾加 ! 表示可见但不可选（未实现的档位）'
                            : '仅文本、长文本或整数字段可配置下拉选项'}
                          onChange={event => setDraft({ ...draft, options: event.target.value || null })}
                        />
                        {!allowsOptionsFieldType(draft.dataType) && (
                          <div className="form-hint">下拉选项仅对文本（TEXT/LONG_TEXT）与整数字段开放。</div>
                        )}
                      </div>
                      <div className="col-md-4">
                        <label className="form-label" htmlFor="field-help">字段帮助（F_HELP）</label>
                        <textarea
                          id="field-help"
                          className="form-control"
                          rows={2}
                          value={draft.help ?? ''}
                          disabled={locked}
                          placeholder="显示在统一表单主表字段名后的 ? 帮助；纯文本，最多 1000 字"
                          onChange={event => setDraft({ ...draft, help: event.target.value || null })}
                        />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label" htmlFor="field-placeholder">占位提示（PLACEHOLDER）</label>
                        <input
                          id="field-placeholder"
                          className="form-control"
                          value={draft.placeholder ?? ''}
                          disabled={locked || !allowsPlaceholderFieldType(draft.dataType)}
                          placeholder={allowsPlaceholderFieldType(draft.dataType) ? '输入框灰字示例；下拉字段作为空项标签（最多 200 字）' : '布尔与 GUID 字段不支持占位提示'}
                          onChange={event => setDraft({ ...draft, placeholder: event.target.value || null })}
                        />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label" htmlFor="field-min-value">最小值（MIN_VALUE）</label>
                        <input
                          id="field-min-value"
                          className="form-control"
                          value={draft.minValue ?? ''}
                          disabled={locked || !allowsRangeFieldType(draft.dataType)}
                          placeholder={allowsRangeFieldType(draft.dataType) ? '如 0 或 2026-01-01' : '仅数值/日期字段可设置'}
                          onChange={event => setDraft({ ...draft, minValue: event.target.value || null })}
                        />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label" htmlFor="field-max-value">最大值（MAX_VALUE）</label>
                        <input
                          id="field-max-value"
                          className="form-control"
                          value={draft.maxValue ?? ''}
                          disabled={locked || !allowsRangeFieldType(draft.dataType)}
                          placeholder={allowsRangeFieldType(draft.dataType) ? '如 100 或 2026-12-31' : '仅数值/日期字段可设置'}
                          onChange={event => setDraft({ ...draft, maxValue: event.target.value || null })}
                        />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label" htmlFor="field-verify-message">必填失败提示（VERIFY_MESSAGE）</label>
                        <input
                          id="field-verify-message"
                          className="form-control"
                          value={draft.verifyMessage ?? ''}
                          disabled={locked}
                          placeholder="留空使用系统默认文案"
                          onChange={event => setDraft({ ...draft, verifyMessage: event.target.value || null })}
                        />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label" htmlFor="field-regex-message">正则失败提示（REGEX_MESSAGE）</label>
                        <input
                          id="field-regex-message"
                          className="form-control"
                          value={draft.regexMessage ?? ''}
                          disabled={locked}
                          placeholder="留空使用系统默认文案"
                          onChange={event => setDraft({ ...draft, regexMessage: event.target.value || null })}
                        />
                      </div>
                      <div className="col-md-4 d-flex flex-wrap gap-3">
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isRequired} disabled={locked} onChange={() => setDraft({ ...draft, isRequired: !draft.isRequired })} />
                          <span className="form-check-label">不能为空</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isReadonly} disabled={locked} onChange={() => setDraft({ ...draft, isReadonly: !draft.isReadonly })} />
                          <span className="form-check-label">只读</span>
                        </label>
                      </div>
                    </>}
                    {section === 'permissions' && <>
                      <div className="col-12 d-flex gap-4">
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isCost} disabled={locked} onChange={() => setDraft({ ...draft, isCost: !draft.isCost })} />
                          <span className="form-check-label">成本字段</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isSecrecy} disabled={locked} onChange={() => setDraft({ ...draft, isSecrecy: !draft.isSecrecy })} />
                          <span className="form-check-label">保密字段</span>
                        </label>
                      </div>
                      <div className="col-md-8">
                        <label className="form-label">查看详情 URL</label>
                        <input className="form-control" placeholder="仅允许站内相对路径" value={draft.browseUrl ?? ''} disabled={locked} onChange={event => setDraft({ ...draft, browseUrl: event.target.value })} />
                      </div>
                      <div className="col-md-4">
                        <label className="form-label">浏览权限模块 ID</label>
                        <select className="form-select" value={draft.browseModuleId ?? ''} disabled={locked} onChange={event => setDraft({ ...draft, browseModuleId: event.target.value === '' ? null : Number(event.target.value) })}>
                          <option value="">不限制</option>{modulesQuery.data?.map(item => <option key={item.value} value={item.value}>{item.label} ({item.value})</option>)}</select>
                      </div>
                      <div className="col-12 d-flex gap-4">
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.onlyChoose} disabled={locked} onChange={() => setDraft({ ...draft, onlyChoose: !draft.onlyChoose })} />
                          <span className="form-check-label">数据仅可选入</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.chooseMultiple} disabled={locked} onChange={() => setDraft({ ...draft, chooseMultiple: !draft.chooseMultiple })} />
                          <span className="form-check-label">支持多笔选入</span>
                        </label>
                      </div>
                      <div className="col-12">
                        <label className="form-label">自定义数据选择页面</label>
                        <input className="form-control" value={draft.choosePage ?? ''} disabled={locked} onChange={event => setDraft({ ...draft, choosePage: event.target.value })} />
                      </div>
                    </>}
                    {section === 'sources' && <>
                      <div className="col-12 d-flex justify-content-end mb-2">
                        <Button size="sm" variant="primary" icon={<IconPlus size={16} />} disabled={locked} onClick={() => setDataSourceEditor({ index: draft.choosers.length })}>新增数据源</Button>
                      </div>
                      {draft.choosers.length === 0 && (
                        <div className="col-12 text-secondary">暂无数据源。点击右上角「新增数据源」配置取数通道（过滤条件/回填映射在弹窗内构建）。</div>
                      )}
                      {draft.choosers.map((source, index) => (
                        <div className="col-12" key={chooserUiKey(index)}>
                          <div className="border rounded p-2 d-flex align-items-center gap-2">
                            <input className="form-check-input" type="checkbox" checked={source.active} disabled={locked} onChange={() => updateChooser(index, { active: !source.active })} title="启用/停用" />
                            <div className="flex-grow-1">
                              <div className="fw-semibold">{source.description || source.table || '未命名数据源'}</div>
                              <div className="text-secondary small font-monospace">
                                {source.table ?? ''}{source.moduleId != null ? ` · ${modulesQuery.data?.find(item => item.value === String(source.moduleId))?.label ?? `模块 ${source.moduleId}`}` : ''}
                              </div>
                            </div>
                            <Button size="sm" variant="secondary" disabled={locked || index === 0} title="上移" onClick={() => moveChooser(index, -1)}>↑</Button>
                            <Button size="sm" variant="secondary" disabled={locked || index === draft.choosers.length - 1} title="下移" onClick={() => moveChooser(index, 1)}>↓</Button>
                            <Button size="sm" variant="ghost" icon={<IconPencil size={16} />} disabled={locked} onClick={() => setDataSourceEditor({ index })}>编辑</Button>
                            <Button size="sm" variant="danger" icon={<IconTrash size={16} />} disabled={locked} onClick={() => removeChooser(index)}>删除</Button>
                          </div>
                        </div>
                      ))}
                    </>}
                    {section === 'advanced' && <>
                      <div className="col-12">
                        <div className="alert alert-warning">高级表达式会影响数据读取和单据处理：表达式随本字段一起保存即生效（无需发布），保存时由服务端做受控解析校验，未通过校验的表达式不会落库。虚拟表达式只对虚拟字段生效；转换函数必须取自受控注册表。</div>
                      </div>
                      <div className="col-12 d-flex gap-4">
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isVirtual} disabled />
                          <span className="form-check-label">虚拟字段</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.canCopy} disabled={locked} onChange={() => setDraft({ ...draft, canCopy: !draft.canCopy })} />
                          <span className="form-check-label">数据可复制</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isAutoIncrement} disabled />
                          <span className="form-check-label" title="自动增长仅整数（INTEGER）字段可用，由物理列决定">自动增长（仅整数）</span>
                        </label>
                        <label className="form-check">
                          <input className="form-check-input" type="checkbox" checked={draft.isPrimaryKey ?? false} disabled />
                          <span className="form-check-label">主键标记（IS_PK）</span>
                        </label>
                      </div>
                      {/* 虚拟表达式只对虚拟字段生效：读取侧按 IS_VIRTUAL=1 决定是否解析 VIRTUAL_EXP，
                          非虚拟字段上的表达式不会进入运行时，故不给编辑入口 */}
                      {draft.isVirtual && renderExpressionRow('virtual_exp', '虚拟表达式（表.列）', true, '如 CLIENT.CLIENT_NAME（须在 QUERY_RELATION 白名单内）')}
                      {renderExpressionRow('convert_function', '转换函数', false, '如 f_get_emp_name_by_id（受控注册表）')}
                      <div className="col-md-6">
                        <label className="form-label">最后修改人</label>
                        <input className="form-control" value={draft.lastUpdatedBy ?? ''} disabled />
                      </div>
                      <div className="col-md-6">
                        <label className="form-label">最后修改时间</label>
                        <input className="form-control" value={draft.lastUpdatedAt ? new Date(draft.lastUpdatedAt).toLocaleString('zh-CN') : ''} disabled />
                      </div>
                      <div className="col-12">
                        <label className="form-label">字段备注</label>
                        <textarea className="form-control" rows={3} value={draft.remark ?? ''} onChange={event => setDraft({ ...draft, remark: event.target.value })} />
                      </div>
                    </>}
                    {section === 'history' && (
                      <div className="col-12">
                        {historyQuery.isPending && <LoadingState label="正在加载变更历史…" />}
                        {historyQuery.isError && <div className="alert alert-danger">变更历史加载失败。</div>}
                        {historyQuery.data && historyQuery.data.length === 0 && (
                          <div className="text-secondary">暂无字段变更记录。</div>
                        )}
                        <div className="d-flex flex-column gap-2">
                          {historyQuery.data?.slice(0, historyLimit).map(event => (
                            <div key={`${event.occurredAt}-${event.action}-${event.actorUserId}`} className="border rounded p-2">
                              <div className="d-flex justify-content-between align-items-center">
                                <strong>{event.action === 'CREATE' ? '新增' : event.action === 'UPDATE' ? '修改' : event.action === 'DELETE' ? '删除' : event.action}</strong>
                                <span className="text-secondary small">{event.occurredAt} · {event.actorName || event.actorUserId}</span>
                              </div>
                              {event.summary && <div className="small text-secondary mt-1">{event.summary}</div>}
                              {event.changes.length > 0 && (
                                <table className="table table-sm table-bordered mt-1 mb-0">
                                  <thead><tr><th>字段</th><th>原值</th><th>新值</th></tr></thead>
                                  <tbody>
                                    {event.changes.slice(0, 30).map(change => (
                                      <tr key={change.name}>
                                        <td className="text-nowrap">{change.name}</td>
                                        <td className="text-secondary text-break">{change.oldValue ?? ''}</td>
                                        <td className="text-break">{change.newValue ?? ''}</td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              )}
                              {event.changes.length > 30 && (
                                <div className="small text-secondary mt-1">字段级明细共 {event.changes.length} 条，其余 {event.changes.length - 30} 条省略。</div>
                              )}
                            </div>
                          ))}
                        </div>
                        {historyQuery.data && historyQuery.data.length > historyLimit && (
                          <Button size="sm" variant="secondary" className="mt-2" onClick={() => setHistoryLimit(limit => limit + 20)}>
                            加载更多（还有 {historyQuery.data.length - historyLimit} 条）
                          </Button>
                        )}
                      </div>
                    )}
                    </div>
                  </TabbedPanel>
                  {dataSourceEditor != null && (
                    <DataSourceEditorModal
                      open
                      initial={dataSourceEditor.index < draft.choosers.length
                        ? {
                            source: draft.choosers[dataSourceEditor.index],
                            filterRows: chooserUi[chooserUiKey(dataSourceEditor.index)]?.filterRows ?? [],
                            returnRows: chooserUi[chooserUiKey(dataSourceEditor.index)]?.returnRows ?? [],
                          }
                        : null}
                      currentTable={tableId}
                      endpoints={endpoints}
                      onClose={() => setDataSourceEditor(null)}
                      onSave={draftData => {
                        const index = dataSourceEditor.index
                        setDraft(prev => prev ? { ...prev, choosers: index < prev.choosers.length
                          ? prev.choosers.map((item, i) => i === index ? draftData.source : item)
                          : [...prev.choosers, draftData.source] } : prev)
                        setChooserUi(prev => ({ ...prev, [chooserUiKey(index)]: { filterRows: draftData.filterRows, returnRows: draftData.returnRows } }))
                      }}
                    />
                  )}
                  {save.isError && <div className="alert alert-danger mt-3 mb-0">{String((save.error as Error)?.message ?? '保存失败')}</div>}
                  {renderActions?.({
                    canSave,
                    saving: save.isPending,
                    onSave: () => draft && save.mutate(draft),
                    onCancel,
                  })}
                </div>
              ) : (
                <div className="text-secondary text-center py-5">未找到该字段的元数据。</div>
              )}
            </div>
          </div>
  )
}
