import {
  IconArrowBarToDown,
  IconArrowBarToUp,
  IconArrowDown,
  IconArrowUp,
  IconChevronRight,
  IconColumns,
  IconEdit,
  IconFilter,
  IconFolder,
  IconHistory,
  IconListDetails,
  IconPhoto,
  IconPlus,
  IconPower,
  IconRefresh,
  IconRocket,
  IconSearch,
  IconTable,
  IconTrash,
} from '@tabler/icons-react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ErrorState, LoadingState } from '../../components/common/AsyncState'
import { ErpCommandBar } from '../../components/common/ErpCommandBar'
import { ErpListCard } from '../../components/common/ErpListCard'
import { ErpPickerInput } from '../../components/common/ErpPickerInput'
import { UnifiedChooser } from '../../components/common/UnifiedChooser'
import { ErpColumnSelector, type ColumnSelectorGroup } from '../../components/common/ErpColumnSelector'
import { ErpListGrid } from '../../components/common/ErpListGrid'
import { useMenuPlacement } from '../../components/common/useMenuPlacement'
import type { ColumnDef } from '../../lib/tanstackTable'
import { Modal } from '../../components/ui/Modal'
import { TabbedPanel } from '../../components/common/TabbedPanel'
import { navigationIcons } from '../../components/layout/navigationIcons'
import { childPad, dotLeft, groupPad, lineTree } from '../../components/layout/menuDepth'
import { Button } from '../../components/ui/Button'
import { useToast } from '../../components/ui/toastContext'
import { apiClient } from '../../services/api'
import { notifyMenuChanged } from '../../services/menuEvents'
import { ApiError } from '../../types/api'
import { parseFilter } from './menuFilter'
import { MenuFieldPicker, MenuFilterBuilder } from './MenuFieldPickers'
import { describeApiError } from '../../lib/errors'

/** 菜单编辑表单页签：**只定义"模块是什么"**（基础 / 主表 / 子表），不定义"模块怎么动"。
 *  行为配置已全部迁出（ADR-033：自定义按钮 → 230103，行为动作 → 230104），
 *  列表分组在 230102。发布结果与版本历史仍在本页——它们是**模块级**事实。 */
type MenuFormTab = string

const MENU_FORM_TABS: { key: MenuFormTab; label: string }[] = [
  { key: 'basic', label: '基础' },
  { key: 'master', label: '主表' },
  { key: 'detail', label: '子表' },
]

/**
 * 菜单节点形态。判据在**服务端**（`dbo.V_MODULE_NODE` + `ModuleRouteValidator.ResolveKind`，
 * 同一规则的两侧实现），这里只消费 `NODE_KIND`，不重算——前端重算会变成第三处判据。
 *
 * 三形态能配的东西完全不同，所以 230101 按形态决定露出哪些页签：
 * - `WORKBENCH`  统一工作台模块：全部配置面（主表/子表/分组/行为动作/校验规则/自定义按钮）；
 * - `CUSTOMPAGE` 自定义承载页：业务由该页面自己解释，只有基础 + 数据源锚点，主表/副表只读；
 * - `DIRECTORY`  目录节点：只承担层级/排序/图标/权限锚点，没有可配项。
 */
type NodeKind = 'WORKBENCH' | 'CUSTOMPAGE' | 'DIRECTORY'

export interface MenuAdminModule {
  M_IDX: number
  M_ALIAS: string | null
  M_DESC: string
  M_URL: string | null
  DETAIL_NO_FIELDS: string | null
  DETAIL_NO_SAVE: boolean
  SEARCH_1: boolean
  SEARCH_2: boolean
  M_P_IDX: number | null
  SORT_IDX: number
  M_TAG: boolean
  AUTO_APPROVE: boolean
  IF_COPY: boolean
  ERROR_NO_SAVE: boolean
  SORT_FIELDS: string | null
  MASTER_TABLE: string | null
  FILTER: string | null
  DETAIL_TABLE: string | null
  NOT_BACK_FIELDS_M: string | null
  NOT_BACK_FIELDS: string | null
  FORM_TABS: string | null
  FORM_COLUMNS: number | null
  MODIFIED_BY: string | null
  MODIFIED_TIME: string | null
  M_ICON: string | null
  Icon: string | null
  /** 模块声明「启用批核」（库列 `MODULES.APPROVE_ENABLED`，ADR-035）：这个模块要有批核入口。 */
  APPROVE_ENABLED: boolean
  /**
   * 模块声明「统一表单」（库列 `MODULES.UNIFIED_FORM_ENABLED`，迁移 355）：浏览、新增、编辑的入口
   * 都在统一表单里，关掉就只有列表（汇总/查询类模块双击不进表单）。与 `APPROVE_ENABLED` 一样
   * 现读、不进定义快照，保存即生效。
   */
  UNIFIED_FORM_ENABLED: boolean
  /**
   * 模块声明「统一表单允许写入」（库列 `MODULES.UNIFIED_FORM_EDIT_ENABLED`）：0 = 表单只能浏览——
   * 表由系统/引擎维护（审计、库存账）。不变量：未勾「统一表单」时该位必须为假（服务端与库约束同口径）。
   */
  UNIFIED_FORM_EDIT_ENABLED: boolean
  /** 模块声明「明细导入」（库列 DETAIL_IMPORT_ENABLED）：需允许写入且有操作副表。 */
  DETAIL_IMPORT_ENABLED?: boolean
  /**
   * 模块备注：写"这个模块是干什么的"等附加信息，给后来接手的人看。
   * 「基础」页签可编辑（2026-10-06 起）；库列 `MODULES.REMARK`（nvarchar(1000)，迁移 324
   * 把它从那批旧系统遗产里单独留下），保存时空串落成 NULL。
   */
  REMARK: string | null
  // 表单呈现配置（打开方式 / 弹窗宽高）与页签级一行几列都**不在这张模块行上**：
  // 它们在表单设计器里配（打开方式与尺寸落 MODULES.FORM_OPEN_MODE 等三列，一行几列落
  // MODULE_FORM_TAB.LAYOUT_COLUMNS）。模块管理只编辑模块自身的字段，不再投影呈现配置
  /** 只读展示字段：操作主/副表描述（服务端由 TABLES.T_DESC 解析，保存时忽略）。 */
  MASTER_TABLE_DESC?: string | null
  DETAIL_TABLE_DESC?: string | null
  /** 只读状态字段：已保存未发布的改动、当前生效快照版本与发布时间。 */
  DIRTY_TAG?: boolean
  PUBLISH_VERSION?: number | null
  PUBLISHED_AT?: string | null
  /**
   * **只读**形态判定（服务端算，保存时忽略）：`WORKBENCH` / `CUSTOMPAGE` / `DIRECTORY`。
   * 缺值（旧响应、测试夹具）按 `WORKBENCH` 处理——漏判的代价是"多显示几个页签"，
   * 而不是把真正要配的东西藏起来。
   */
  NODE_KIND?: string | null
  /** 明细表清单（MODULE_DETAIL_TABLES）：多明细表模型；提供时保存按清单全量替换。 */
  DETAIL_TABLES?: MenuAdminDetailTable[] | null
}

/** 模块管理的明细表条目（对应 MODULE_DETAIL_TABLES 一行）。 */
export interface MenuAdminDetailTable {
  T_ID: string
  SORT_NO?: number
  TITLE?: string | null
  FOREIGN_KEY?: string | null
  DETAIL_NO_FIELDS?: string | null
  DETAIL_NO_SAVE?: boolean
  NOT_BACK_FIELDS?: string | null
  DETAIL_IMPORT_ENABLED?: boolean
  DISPLAY_TITLE?: string | null
}

/** 发布校验结果与发布结果（与后端 WorkbenchPublishResult 对应）。 */
interface PublishValidationCheck {
  code: string
  passed: boolean
  message: string
  severity: string
}

interface WorkbenchPublishResult {
  moduleId: number
  title: string
  published: boolean
  version: number | null
  definitionVersion: string | null
  passed: boolean
  checks: PublishValidationCheck[]
  error?: string | null
}

/** 模块定义快照的历史版本（只读）。 */
interface MenuModuleVersion {
  version: number
  definitionVersion: string
  publishedBy: string | null
  publishedAt: string | null
  validationStatus: string
  isCurrent: boolean
}

/** 菜单同级排序动作。 */
type MenuSortAction = 'top' | 'up' | 'down' | 'bottom'

/** 拖拽落点：before=目标同级之前、after=目标同级之后、into=成为目标子节点（追加末尾）。 */
type DropMode = 'before' | 'after' | 'into'

const parentKeyOf = (module: MenuAdminModule) => (module.M_P_IDX != null && module.M_P_IDX > 0 ? module.M_P_IDX : 0)

const emptyDraft = (parentId: number | null): MenuAdminModule => ({
  M_IDX: 0,
  M_ALIAS: null,
  M_DESC: '',
  M_URL: null,
  DETAIL_NO_FIELDS: null,
  DETAIL_NO_SAVE: false,
  SEARCH_1: false,
  SEARCH_2: false,
  M_P_IDX: parentId && parentId > 0 ? parentId : null,
  SORT_IDX: 0,
  M_TAG: true,
  AUTO_APPROVE: false,
  IF_COPY: false,
  ERROR_NO_SAVE: false,
  SORT_FIELDS: null,
  MASTER_TABLE: null,
  FILTER: null,
  DETAIL_TABLE: null,
  NOT_BACK_FIELDS_M: null,
  NOT_BACK_FIELDS: null,
  FORM_TABS: null,
  FORM_COLUMNS: null,
  MODIFIED_BY: null,
  MODIFIED_TIME: null,
  M_ICON: null,
  Icon: null,
  APPROVE_ENABLED: false,
  UNIFIED_FORM_ENABLED: false,
  UNIFIED_FORM_EDIT_ENABLED: false,
  DETAIL_IMPORT_ENABLED: false,
  REMARK: null,
})

interface TreeEntry {
  module: MenuAdminModule
  children: TreeEntry[]
}

/**
 * 模块状态的直观提示：未保存 > 已保存未发布 > 已发布（未发布过则提示未发布）。
 * 「已保存未发布」表示运行时仍按当前生效快照版本执行，发布后新配置才生效。
 * `publishable=false`（不是统一工作台模块）时"发布"这件事不存在，只保留未保存提示。
 */
function moduleStateBadge(
  draft: MenuAdminModule | null,
  selected: MenuAdminModule | null,
  hasExtraDrafts = false,
  publishable = true,
): { label: string; className: string; title: string } | null {
  if (!draft) return null
  if (!selected) {
    return { label: '新增未保存', className: 'bg-warning-subtle text-warning', title: '该节点尚未保存到模块表。' }
  }
  if (hasExtraDrafts || JSON.stringify(draft) !== JSON.stringify(selected)) {
    return { label: '已修改未保存', className: 'bg-warning-subtle text-warning', title: '当前表单有改动尚未保存。' }
  }
  if (!publishable) return null
  if (selected.DIRTY_TAG) {
    return {
      label: '已保存未发布',
      className: 'bg-warning-subtle text-warning',
      title: selected.PUBLISH_VERSION == null
        ? '已保存但尚未发布过定义快照，运行时按实时元数据读取。'
        : `运行时仍按 module-${selected.M_IDX}-v${selected.PUBLISH_VERSION} 执行，发布后才切换到新配置。`,
    }
  }
  if (selected.PUBLISH_VERSION != null) {
    return {
      label: `已发布 module-${selected.M_IDX}-v${selected.PUBLISH_VERSION}`,
      className: 'bg-success-subtle text-success',
      title: selected.PUBLISHED_AT
        ? `发布于 ${new Date(selected.PUBLISHED_AT).toLocaleString()}，与当前元数据一致。`
        : '已发布，与当前元数据一致。',
    }
  }
  return {
    label: '未发布',
    className: 'bg-secondary-subtle text-secondary',
    title: '该模块尚未发布过定义快照，运行时按实时元数据读取。',
  }
}

interface DefaultColumnField { key: string; label: string; isSelected: boolean; order: number }
interface DefaultColumnsResponse { table: string; tableKind: string; fields: DefaultColumnField[] }

function buildTree(modules: MenuAdminModule[]): TreeEntry[] {
  const byId = new Map<number, TreeEntry>()
  modules.forEach((module) => byId.set(module.M_IDX, { module, children: [] }))
  const roots: TreeEntry[] = []
  modules.forEach((module) => {
    const entry = byId.get(module.M_IDX)!
    const parent = module.M_P_IDX != null && module.M_P_IDX > 0 ? byId.get(module.M_P_IDX) : undefined
    if (parent) parent.children.push(entry)
    else roots.push(entry)
  })
  const sortEntries = (entries: TreeEntry[]) => {
    entries.sort((a, b) => a.module.SORT_IDX - b.module.SORT_IDX || a.module.M_IDX - b.module.M_IDX)
    entries.forEach((entry) => sortEntries(entry.children))
  }
  sortEntries(roots)
  return roots
}

function Input({ label, value, onChange, type = 'text', placeholder, readOnly = false, disabled = false }: {
  label: string
  value: string
  onChange: (value: string) => void
  type?: string
  placeholder?: string
  readOnly?: boolean
  disabled?: boolean
}) {
  const inputId = `erp-menu-field-${label.replace(/[^\w\u4e00-\u9fa5]+/g, '-')}`
  return (
    <div className="mb-2">
      <label className="form-label mb-1" htmlFor={inputId}>{label}</label>
      <input
        id={inputId}
        className="form-control form-control-sm"
        type={type}
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}

/** 选入型输入字段：标签 + ErpPickerInput（只读选入，Backspace/Delete 整值清空替代清除按钮）。 */
function PickerField({ label, value, placeholder, onPick, onClear, deleteMode, tokenSeparator, actionIcon, actionLabel, actionDisabled = false }: {
  label: string
  value: string
  placeholder?: string
  onPick: () => void
  onClear?: (nextValue: string) => void
  deleteMode?: 'whole' | 'token'
  tokenSeparator?: string
  actionIcon: ReactNode
  actionLabel: string
  actionDisabled?: boolean
}) {
  const inputId = `erp-menu-field-${label.replace(/[^\w\u4e00-\u9fa5]+/g, '-')}`
  return (
    <div className="mb-2">
      <label className="form-label mb-1" htmlFor={inputId}>{label}</label>
      <ErpPickerInput
        id={inputId}
        value={value}
        placeholder={placeholder}
        onPick={onPick}
        onClear={onClear}
        deleteMode={deleteMode}
        tokenSeparator={tokenSeparator}
        actionIcon={actionIcon}
        actionLabel={actionLabel}
        actionDisabled={actionDisabled}
      />
    </div>
  )
}

/** 多行文本域：模块备注这类"写一段说明"的字段用（单行 Input 装不下，样式与 Input 同款）。 */
function TextArea({ label, value, onChange, rows = 3, placeholder, readOnly = false }: {
  label: string
  value: string
  onChange: (value: string) => void
  rows?: number
  placeholder?: string
  readOnly?: boolean
}) {
  const inputId = `erp-menu-field-${label.replace(/[^\w\u4e00-\u9fa5]+/g, '-')}`
  return (
    <div className="mb-2">
      <label className="form-label mb-1" htmlFor={inputId}>{label}</label>
      <textarea
        id={inputId}
        className="form-control form-control-sm"
        rows={rows}
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        onChange={(event) => onChange(event.target.value)}
      />
    </div>
  )
}

function Checkbox({ label, checked, onChange, disabled = false }: {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
  disabled?: boolean
}) {
  return (
    <label className="form-check form-switch mb-2">
      <input className="form-check-input" type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
      <span className="form-check-label">{label}</span>
    </label>
  )
}

export function MenuAdminPage() {
  const queryClient = useQueryClient()
  const toast = useToast()
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [draft, setDraft] = useState<MenuAdminModule | null>(null)
  /**
   * 浏览态 / 编辑态：**选中节点只展示，点「编辑」才可输入**。
   * 理由有两条：改名、启停、排序、移动、删除都在左侧菜单上直接操作，选中节点往往是为此而来，
   * 一选中就摆出可输入的表单容易被误改；而配置面（主表/分组/行为动作）本就该是一次显式动作。
   * 新增节点直接进编辑态（它还没有任何内容可浏览）。
   */
  const [editing, setEditing] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Set<number>>(() => new Set())
  const [defaultColumnsOpen, setDefaultColumnsOpen] = useState<null | { table: 'master' | 'detail' }>(null)
  const [defaultColumnGroups, setDefaultColumnGroups] = useState<ColumnSelectorGroup[]>([])
  const [defaultColumnsLoading, setDefaultColumnsLoading] = useState(false)
  const [defaultColumnsError, setDefaultColumnsError] = useState<string | null>(null)
  const [draggedId, setDraggedId] = useState<number | null>(null)
  const [dropTarget, setDropTarget] = useState<{ id: number; mode: DropMode } | null>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; module: MenuAdminModule } | null>(null)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [tableChooser, setTableChooser] = useState<'master' | 'detail' | 'detailExtra' | null>(null)
  const [iconPickerModule, setIconPickerModule] = useState<MenuAdminModule | null>(null)
  const [fieldPicker, setFieldPicker] = useState<null | {
    target: 'sortFields' | 'detailNoFields' | 'notBackM' | 'notBack' | 'detailForeignKey' | 'detailNotBack'
    detailIndex?: number
  }>(null)
  const [filterBuilderOpen, setFilterBuilderOpen] = useState(false)
  const [formTab, setFormTab] = useState<string>('basic')
  // 右键菜单视口定位：菜单树贴近屏幕下缘时翻到落点上方，不被窗口裁掉
  const contextMenuPlacement = useMenuPlacement(contextMenu?.x ?? 0, contextMenu?.y ?? 0, contextMenu !== null)
  // 当前账号在 230101 上的能力：无模块配置权时不渲染配置页签（服务端各端点独立判权，这里只决定是否展示）。
  const capabilitiesQuery = useQuery({
    queryKey: ['menu-admin', 'capabilities'],
    queryFn: () =>
      apiClient.get<{ canBrowse: boolean; canSetup: boolean; canModuleConfig: boolean }>(
        '/admin/menus/capabilities',
      ),
  })
  const canModuleConfig = capabilitiesQuery.data?.canModuleConfig === true
  const [treeQuery, setTreeQuery] = useState('')
  const draggedIdRef = useRef<number | null>(null)
  // 本次在界面上编辑过的默认查询列（未编辑的表不参与保存）
  const [defaultColumnDrafts, setDefaultColumnDrafts] = useState<Record<string, string[]> | null>(null)
  const [publishResult, setPublishResult] = useState<WorkbenchPublishResult | null>(null)
  const [versionsOpen, setVersionsOpen] = useState(false)
  // 发布内部会先保存，避免保存成功提示打断发布流程
  const publishingRef = useRef(false)
  const modules = useQuery({ queryKey: ['menu-admin', 'modules'], queryFn: () => apiClient.get<{ total: number; modules: MenuAdminModule[] }>('/admin/menus') })
  const versions = useQuery({
    queryKey: ['menu-admin', 'versions', selectedId],
    placeholderData: keepPreviousData,
    queryFn: () => apiClient.get<MenuModuleVersion[]>(`/admin/menus/${selectedId}/versions`),
    enabled: versionsOpen && selectedId != null,
  })

  // 配置期提示：主表缺少 APPROVED 但具备批核能力（自动批核/批核过程/
  // 批核按钮）时预警——发布会被 lifecycle_columns 门拦截。仅提示不阻断保存（草稿工作区），
  // 不自动补列（物理列变更走 DbUp 版本化迁移，不设一键补列）；是否发布由服务端终裁。
  const masterTableName = draft?.MASTER_TABLE ?? null
  const masterColumns = useQuery({
    queryKey: ['menu-admin', 'master-columns', masterTableName ?? ''],
    queryFn: async () => masterTableName
      ? apiClient.get<{ name: string }[]>(`/admin/tables/${encodeURIComponent(masterTableName)}/columns`)
      : [],
    enabled: Boolean(masterTableName),
  })
  const byId = useMemo(() => new Map((modules.data?.modules ?? []).map((module) => [module.M_IDX, module])), [modules.data])
  const filteredModules = useMemo(() => {
    const query = treeQuery.trim().toLowerCase()
    const all = modules.data?.modules ?? []
    if (!query) return all
    const localById = new Map(all.map((module) => [module.M_IDX, module]))
    const matched = new Set<number>()
    for (const module of all) {
      const hit = module.M_DESC.toLowerCase().includes(query)
        || (module.M_ALIAS ?? '').toLowerCase().includes(query)
        || String(module.M_IDX).includes(query)
      if (!hit) continue
      let current: number | null | undefined = module.M_IDX
      while (current != null && current > 0) {
        matched.add(current)
        current = localById.get(current)?.M_P_IDX ?? null
      }
    }
    return all.filter((module) => matched.has(module.M_IDX))
  }, [modules.data, treeQuery])
  const tree = useMemo(() => buildTree(filteredModules), [filteredModules])
  const selected = selectedId != null ? byId.get(selectedId) ?? null : null
  // 形态取自服务端投影；**新增节点还没有形态**（服务端保存时才算），按"全都能配"展示，
  // 让用户先把节点定义出来（承载页与主表正是这几种形态的输入）。
  // 缺值（旧响应、测试夹具）同样按 WORKBENCH 处理：漏判的代价是多显示几个页签，
  // 而不是把真正要配的东西藏起来。
  const nodeKind: NodeKind | null = selected == null
    ? null
    : (selected.NODE_KIND === 'CUSTOMPAGE' || selected.NODE_KIND === 'DIRECTORY'
      ? selected.NODE_KIND
      : 'WORKBENCH')
  const isCustomPage = nodeKind === 'CUSTOMPAGE'
  // 统一工作台（含新增）：行为三类配置才有消费方；工作台定义不装配的节点配了也是空转。
  // 列表分组不在此处：见 230102 模块分组（MODULE_GROUPS）。
  const isWorkbenchShape = nodeKind === null || nodeKind === 'WORKBENCH'
  // 自定义承载页的数据源锚点：主表/副表由开发团队定义（报表数据集、搜索中心与选择器按它取数），
  // 只读；没有数据源表的那一栏不出现（12 个自定义承载页只有页面、没有数据源）。
  const showMasterTab = !isCustomPage || draft?.MASTER_TABLE != null
  const showDetailTab = !isCustomPage || draft?.DETAIL_TABLE != null
  // 页签：基础 / 主表 / 明细表；多明细形态按表拆页签（MODULE_DETAIL_TABLES），尾部带「＋ 添加明细表」入口。
  const detailTableList = Array.isArray(draft?.DETAIL_TABLES) ? draft.DETAIL_TABLES : null
  const formTabs = useMemo(() => {
    const base = MENU_FORM_TABS.filter((tab) => {
      if (tab.key === 'master') return showMasterTab
      if (tab.key === 'detail') return !detailTableList && showDetailTab
      return true
    }).map(tab => ({ key: String(tab.key), label: tab.label }))
    if (!detailTableList) return base
    if (!isWorkbenchShape && detailTableList.length === 0) return base
    const detailTabs = detailTableList.map((table, index) => ({
      key: `detail:${index}`,
      label: table.TITLE || table.DISPLAY_TITLE || table.T_ID,
    }))
    return [
      ...base,
      ...detailTabs,
      ...(isWorkbenchShape ? [{ key: 'detail-add', label: '＋ 添加明细表' }] : []),
    ]
  }, [showMasterTab, showDetailTab, detailTableList, isWorkbenchShape])
  const activeFormTab: string = formTabs.some((tab) => tab.key === formTab) ? formTab : 'basic'
  const activeDetailIndex = activeFormTab.startsWith('detail:') ? Number(activeFormTab.slice('detail:'.length)) : -1
  // 批核能力声明了、主表却没有状态位列：能力判定会拿不到状态，配置期就要提示。
  // （曾经还看 FORM_BUTTONS 里有没有 approve/deapprove 码，该列已随迁移 320 退役。）
  // 只对统一工作台模块提示：自动批核只在工作台保存链上生效，其余形态的该标志位不会被消费。
  const masterMissingConfirmTag = isWorkbenchShape
    && Boolean(masterTableName)
    && draft?.AUTO_APPROVE === true
    && masterColumns.data !== undefined
    && !masterColumns.data.some((column) => column.name.toLowerCase() === 'approved')
  const stateBadge = moduleStateBadge(
    draft,
    selected,
    defaultColumnDrafts != null,
    isWorkbenchShape,
  )

  // 切换模块时丢弃上一模块的关联草稿与发布结果，避免误提交到新模块
  useEffect(() => {
    setDefaultColumnDrafts(null)
    setPublishResult(null)
  }, [selectedId])

  const versionColumns = useMemo<ColumnDef<MenuModuleVersion, unknown>[]>(() => [
    { accessorKey: 'definitionVersion', header: '版本', cell: (info) => <code>{String(info.getValue())}</code> },
    {
      accessorKey: 'publishedAt',
      header: '发布时间',
      cell: (info) => {
        const value = info.getValue() as string | null
        return value ? new Date(value).toLocaleString() : '—'
      },
    },
    { accessorKey: 'publishedBy', header: '发布人', cell: (info) => String(info.getValue() ?? '—') },
    { accessorKey: 'validationStatus', header: '校验', cell: (info) => String(info.getValue() ?? '') },
    { accessorKey: 'isCurrent', header: '当前生效', cell: (info) => (info.getValue() ? '是' : '') },
  ], [])

  // 同级兄弟显示顺序（SORT_IDX,M_IDX），供排序按钮与拖拽定位使用
  const siblingsByParent = useMemo(() => {
    const map = new Map<number, number[]>()
    for (const module of modules.data?.modules ?? []) {
      const key = parentKeyOf(module)
      const list = map.get(key) ?? []
      list.push(module.M_IDX)
      map.set(key, list)
    }
    map.forEach((list) => list.sort((a, b) =>
      (byId.get(a)?.SORT_IDX ?? 0) - (byId.get(b)?.SORT_IDX ?? 0) || a - b))
    return map
  }, [modules.data, byId])
  const siblingIds = selected != null ? siblingsByParent.get(parentKeyOf(selected)) ?? [] : []
  const selectedIndex = selectedId != null ? siblingIds.indexOf(selectedId) : -1

  // 有子节点的菜单组集合（用于拖拽落点：仅菜单组中间区域允许拖入）
  const parentIds = useMemo(
    () => new Set(
      (modules.data?.modules ?? [])
        .map((module) => module.M_P_IDX)
        .filter((parent): parent is number => parent != null && parent > 0),
    ),
    [modules.data],
  )
  // 全部父节点均已展开时视为「已全部展开」，切换按钮显示折叠全部
  const allExpanded = useMemo(
    () => parentIds.size > 0 && [...parentIds].every((id) => expandedIds.has(id)),
    [parentIds, expandedIds],
  )

  /** nodeId 是否位于 ancestorId 的子树内（沿 M_P_IDX 上溯）。 */
  const isDescendantOf = (ancestorId: number, nodeId: number) => {
    let current: number | null | undefined = nodeId
    const visited = new Set<number>()
    while (current != null && current > 0 && !visited.has(current)) {
      if (current === ancestorId) return true
      visited.add(current)
      current = byId.get(current)?.M_P_IDX
    }
    return false
  }

  /** 目标节点在父级中的下一个同级 id（无则 null=末尾）。 */
  const nextSiblingId = (id: number) => {
    const module = byId.get(id)
    if (!module) return null
    const list = siblingsByParent.get(parentKeyOf(module)) ?? []
    const index = list.indexOf(id)
    return index >= 0 && index < list.length - 1 ? list[index + 1] : null
  }

  /** 计算拖拽移动是否会产生实际变化（同父且顺序一致时为无操作）。 */
  const wouldChange = (id: number, parentId: number | null, beforeId: number | null) => {
    const module = byId.get(id)
    if (!module) return false
    const parentKey = parentId ?? 0
    if (parentKeyOf(module) !== parentKey) return true
    // beforeId 指向自身：同父下与原位一致（例如“插到上一行之后”恰等于当前位置），直接视为无操作
    if (beforeId === id) return false
    const list = [...(siblingsByParent.get(parentKey) ?? [])]
    const index = list.indexOf(id)
    if (index >= 0) list.splice(index, 1)
    const insertAt = beforeId != null ? list.indexOf(beforeId) : list.length
    if (insertAt < 0) return true
    list.splice(insertAt, 0, id)
    return !(siblingsByParent.get(parentKey) ?? []).every((value, i) => value === list[i])
  }

  /**
   * 根据鼠标在目标行内的纵向位置判定落点模式：
   * - 前 30% before、后 30% after；
   * - 中间 40%：菜单组（有子节点）允许 into（成为其子节点）；
   *   叶子行一律按 before（插到该行之前）——拖到哪行就排到哪行，避免“拖到上一行
   *   中间被解析成 after 自身”而成为无操作。
   */
  const dropModeFor = (clientY: number, rect: DOMRect, canAcceptChildren: boolean): DropMode => {
    const height = rect.height || 1
    const ratio = (clientY - rect.top) / height
    if (ratio < 0.3) return 'before'
    if (ratio > 0.7) return 'after'
    return canAcceptChildren ? 'into' : 'before'
  }

  /**
   * 保存载荷：模块行 + 行为动作/校验规则 + 默认查询列，由服务端在同一事务内落库。
   * 未加载或未编辑过的部分传 null，表示保持不动。
   */
  const buildDefaultColumns = () =>
    defaultColumnDrafts == null
      ? null
      : Object.entries(defaultColumnDrafts).map(([table, fieldIds]) => ({ table, fieldIds }))

  const save = useMutation({
    mutationFn: async (input: MenuAdminModule) => {
      // 本页只保存"模块是什么"：行为配置（动作 / 校验规则 / 按钮）已迁到 230103 / 230104 各自的配置面，
      // 不再随本端点提交——本端点因此也不需要作用域（不碰 `MODULE_BUSINESS_ACTION` 等表）。
      const payload = {
        module: input,
        defaultColumns: buildDefaultColumns(),
      }
      if (selectedId != null && byId.has(selectedId)) {
        await apiClient.put(`/admin/menus/${selectedId}`, payload)
        return selectedId
      }
      const created = await apiClient.post<{ id: number }>('/admin/menus', payload)
      return created.id
    },
    onSuccess: async (savedId, input) => {
      await queryClient.invalidateQueries({ queryKey: ['menu-admin', 'modules'] })
      await queryClient.invalidateQueries({ queryKey: ['module-business-config', savedId] })
      notifyMenuChanged()
      setSelectedId(savedId)
      // 保存后回到浏览态，并用刷新后的列表数据回填表单（含服务端重算的 NODE_KIND）；
      // 列表尚未包含该节点时回退为本次提交的内容，避免表单被清空、需要用户重新在左侧选中。
      const data = queryClient.getQueryData<{ total: number; modules: MenuAdminModule[] }>(['menu-admin', 'modules'])
      const fresh = data?.modules.find((module) => module.M_IDX === savedId)
      setDraft(fresh ? { ...fresh } : { ...input, M_IDX: savedId })
      setEditing(false)
      setDefaultColumnDrafts(null)
      setPublishResult(null)
      if (!publishingRef.current) toast.notify({ variant: 'success', message: '菜单保存成功。' })
    },
    onError: (error) => {
      toast.notify({ variant: 'danger', title: '保存失败', message: error instanceof ApiError ? error.body.message : '保存失败。' })
    },
  })

  /** 发布：先按当前编辑内容保存（同一事务），再发布模块定义快照。 */
  const publish = useMutation({
    mutationFn: async () => {
      if (!draft) throw new Error('没有可发布的模块。')
      publishingRef.current = true
      let savedId: number
      try {
        savedId = await save.mutateAsync(draft)
      } finally {
        publishingRef.current = false
      }
      const results = await apiClient.post<WorkbenchPublishResult[]>(
        `/admin/module-business-config/${savedId}/publish`,
      )
      return results[0]
    },
    onSuccess: async (result) => {
      setPublishResult(result)
      await queryClient.invalidateQueries({ queryKey: ['menu-admin', 'modules'] })
    },
    onError: (error) => {
      setPublishResult(null)
      toast.notify({ variant: 'danger', title: '发布失败', message: describeApiError(error, '发布失败。') })
    },
  })

  /** 树内改名：菜单名称属呈现属性，立即生效、不标脏、不需要发布。 */
  const rename = useMutation({
    mutationFn: async ({ id, description }: { id: number; description: string }) => {
      await apiClient.put(`/admin/menus/${id}/rename`, { description })
    },
    onSuccess: async (_, { id, description }) => {
      await queryClient.invalidateQueries({ queryKey: ['menu-admin', 'modules'] })
      notifyMenuChanged()
      setDraft((current) => (current && current.M_IDX === id ? { ...current, M_DESC: description } : current))
    },
    onError: (error) => {
      toast.notify({ variant: 'danger', title: '重命名失败', message: error instanceof ApiError ? error.body.message : '重命名失败。' })
    },
  })

  /** 启用/停用：只决定侧栏是否显示，不标脏、不需要发布。 */
  const setEnabled = useMutation({
    mutationFn: async ({ id, enabled }: { id: number; enabled: boolean }) => {
      await apiClient.put(`/admin/menus/${id}/enabled`, { enabled })
    },
    onSuccess: async (_, { id, enabled }) => {
      await queryClient.invalidateQueries({ queryKey: ['menu-admin', 'modules'] })
      notifyMenuChanged()
      setDraft((current) => (current && current.M_IDX === id ? { ...current, M_TAG: enabled } : current))
    },
    onError: (error) => {
      toast.notify({ variant: 'danger', title: '启停失败', message: error instanceof ApiError ? error.body.message : '启停失败。' })
    },
  })

  const remove = useMutation({
    mutationFn: async (id: number) => {
      await apiClient.delete(`/admin/menus/${id}`)
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['menu-admin', 'modules'] })
      notifyMenuChanged()
      setSelectedId(null)
      setDraft(null)
      toast.notify({ variant: 'success', message: '删除成功。' })
    },
    onError: (error) => {
      toast.notify({ variant: 'danger', title: '删除失败', message: error instanceof ApiError ? error.body.message : '删除失败。' })
    },
  })

  const sort = useMutation({
    mutationFn: async ({ id, action }: { id: number; action: MenuSortAction }) => {
      await apiClient.put(`/admin/menus/${id}/sort`, { action })
    },
    onSuccess: async (_, { id }) => {
      await queryClient.invalidateQueries({ queryKey: ['menu-admin', 'modules'] })
      notifyMenuChanged()
      const data = queryClient.getQueryData<{ total: number; modules: MenuAdminModule[] }>(['menu-admin', 'modules'])
      const fresh = data?.modules.find((module) => module.M_IDX === id)
      if (fresh) {
        setSelectedId(id)
        setDraft({ ...fresh })
      }
    },
    onError: (error) => {
      toast.notify({ variant: 'danger', title: '排序失败', message: error instanceof ApiError ? error.body.message : '排序失败。' })
    },
  })

  const canMoveUp = selectedId != null && selectedIndex > 0 && !sort.isPending
  const canMoveDown = selectedId != null && selectedIndex >= 0 && selectedIndex < siblingIds.length - 1 && !sort.isPending

  const move = useMutation({
    mutationFn: async ({ id, parentId, beforeId }: { id: number; parentId: number | null; beforeId: number | null }) => {
      await apiClient.put(`/admin/menus/${id}/move`, { parentId, beforeId })
    },
    onSuccess: async (_, { id }) => {
      await queryClient.invalidateQueries({ queryKey: ['menu-admin', 'modules'] })
      notifyMenuChanged()
      const data = queryClient.getQueryData<{ total: number; modules: MenuAdminModule[] }>(['menu-admin', 'modules'])
      const fresh = data?.modules.find((module) => module.M_IDX === id)
      if (fresh) {
        // 自动展开新父链，保证拖入后节点可见
        const freshById = new Map(data!.modules.map((module) => [module.M_IDX, module]))
        const ancestors: number[] = []
        let parent = fresh.M_P_IDX
        while (parent != null && parent > 0) {
          ancestors.push(parent)
          parent = freshById.get(parent)?.M_P_IDX ?? null
        }
        setExpandedIds((current) => {
          const next = new Set(current)
          ancestors.forEach((ancestor) => next.add(ancestor))
          return next.size === current.size ? current : next
        })
        setSelectedId(id)
        setDraft({ ...fresh })
      }
    },
    onError: (error) => {
      toast.notify({ variant: 'danger', title: '移动失败', message: error instanceof ApiError ? error.body.message : '移动失败。' })
    },
  })

  const requestSort = (action: MenuSortAction) => {
    if (selectedId == null) return
    const dirty = draft != null && selected != null && JSON.stringify(draft) !== JSON.stringify(selected)
    if (dirty && !window.confirm('当前有未保存的菜单修改，调整顺序后将丢弃这些修改。继续吗？')) return
    void sort.mutate({ id: selectedId, action })
  }

  const resetDrag = () => {
    draggedIdRef.current = null
    setDraggedId(null)
    setDropTarget(null)
  }

  const closeContextMenu = () => setContextMenu(null)

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('keydown', onKey)
    }
  }, [contextMenu])

  const openContextMenu = (module: MenuAdminModule) => (event: React.MouseEvent) => {
    event.preventDefault()
    event.stopPropagation()
    selectModule(module)
    // 夹取与翻转交给 useMenuPlacement（按菜单真实尺寸判定），这里只记鼠标落点
    setContextMenu({ x: event.clientX, y: event.clientY, module })
  }

  const startRename = (module: MenuAdminModule) => {
    closeContextMenu()
    setEditingId(module.M_IDX)
    setRenameValue(module.M_DESC)
  }

  const commitRename = (module: MenuAdminModule) => {
    const value = renameValue.trim()
    setEditingId(null)
    if (value && value !== module.M_DESC) {
      rename.mutate({ id: module.M_IDX, description: value })
    }
  }

  const toggleEnabled = (module: MenuAdminModule) => {
    closeContextMenu()
    setEnabled.mutate({ id: module.M_IDX, enabled: !module.M_TAG })
  }

  /** 取消编辑：丢弃改动、退回浏览态（新增节点没有可回退的原样，直接清掉表单）。 */
  const discardDraft = () => {
    setDraft(selected ? { ...selected } : null)
    setDefaultColumnDrafts(null)
    setPublishResult(null)
    setEditing(false)
    setFormTab('basic')
  }

  const addChildOf = (module: MenuAdminModule) => {
    closeContextMenu()
    setSelectedId(null)
    setDraft(emptyDraft(module.M_IDX))
    setFormTab('basic')
    setEditing(true)
    setExpandedIds((current) => {
      const next = new Set(current)
      next.add(module.M_IDX)
      return next
    })
  }

  const requestDelete = (module: MenuAdminModule) => {
    closeContextMenu()
    if (window.confirm(`确定删除菜单节点「${module.M_DESC}」吗？有下级菜单或已产生业务数据的模块不可删除。`)) {
      void remove.mutate(module.M_IDX)
    }
  }

  const openIconPicker = (module: MenuAdminModule) => {
    closeContextMenu()
    setIconPickerModule(module)
  }

  const iconEntries = useMemo(() => Object.entries(navigationIcons), [])

  const pickTable = (kind: 'master' | 'detail' | 'detailExtra', tableId: string, tableDesc: string | null) => {
    if (kind === 'detailExtra') {
      // 多明细清单：追加一张明细表（同一张表不重复加入）
      setTableChooser(null)
      patch((d) => {
        const tables = d.DETAIL_TABLES ?? []
        if (tables.some(table => table.T_ID.toUpperCase() === tableId.toUpperCase())) return d
        const next = [...tables, {
          T_ID: tableId,
          SORT_NO: (tables.length + 1) * 10,
          TITLE: null,
          DETAIL_NO_FIELDS: null,
          DETAIL_NO_SAVE: false,
          NOT_BACK_FIELDS: null,
          DETAIL_IMPORT_ENABLED: false,
          DISPLAY_TITLE: tableDesc ?? tableId,
        }]
        setFormTab(`detail:${next.length - 1}`)
        return { ...d, DETAIL_TABLES: next }
      })
      return
    }
    patch((d) => ({
      ...d,
      ...(kind === 'master'
        ? { MASTER_TABLE: tableId, MASTER_TABLE_DESC: tableDesc }
        : { DETAIL_TABLE: tableId, DETAIL_TABLE_DESC: tableDesc }),
    }))
    setTableChooser(null)
  }

  const patchDetailTable = (index: number, changes: Partial<MenuAdminDetailTable>) => {
    patch((d) => {
      const tables = [...(d.DETAIL_TABLES ?? [])]
      if (!tables[index]) return d
      tables[index] = { ...tables[index], ...changes }
      return { ...d, DETAIL_TABLES: tables }
    })
  }

  const openTableChooser = (kind: 'master' | 'detail' | 'detailExtra') => {
    setTableChooser(kind)
  }

  const tableKindLabel = (kind: string | null) => {
    const upper = kind?.toUpperCase()
    if (upper === 'P') return '主表'
    if (upper === 'S') return '副表'
    return upper ? upper : '其他'
  }

  /** 主表过滤条件文本的即时可读性判断（构建器语法子集；高级写法仍可手动编辑）。 */
  const filterStatus = useMemo(() => {
    const value = draft?.FILTER ?? ''
    if (!value.trim()) return { className: 'text-secondary small mt-1', text: '留空表示无行级限制' }
    const parsed = parseFilter(value)
    if (parsed == null) {
      return {
        className: 'text-warning small mt-1',
        text: '当前文本无法由构建器解析（可能是 ISNULL、函数或列运算等高级写法，或格式不完整），建议点击右侧构建按钮检查',
      }
    }
    return { className: 'text-success small mt-1', text: `格式有效：${parsed.length} 个条件` }
  }, [draft?.FILTER])

  const handleDragStart = (module: MenuAdminModule) => (event: React.DragEvent) => {
    draggedIdRef.current = module.M_IDX
    setDraggedId(module.M_IDX)
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', String(module.M_IDX))
  }

  const handleDragOver = (module: MenuAdminModule) => (event: React.DragEvent) => {
    const dragId = draggedIdRef.current
    if (dragId == null || dragId === module.M_IDX || isDescendantOf(dragId, module.M_IDX)) return
    event.preventDefault()
    event.stopPropagation()
    const mode = dropModeFor(event.clientY, event.currentTarget.getBoundingClientRect(), parentIds.has(module.M_IDX))
    setDropTarget((current) => (current?.id === module.M_IDX && current.mode === mode ? current : { id: module.M_IDX, mode }))
  }

  const handleDrop = (module: MenuAdminModule) => (event: React.DragEvent) => {
    event.preventDefault()
    event.stopPropagation()
    const dragId = draggedIdRef.current
    if (dragId == null || dragId === module.M_IDX || isDescendantOf(dragId, module.M_IDX)) {
      resetDrag()
      return
    }
    const mode = dropModeFor(event.clientY, event.currentTarget.getBoundingClientRect(), parentIds.has(module.M_IDX))
    let parentId: number | null
    let beforeId: number | null
    if (mode === 'into') {
      parentId = module.M_IDX
      beforeId = null
    } else {
      parentId = module.M_P_IDX != null && module.M_P_IDX > 0 ? module.M_P_IDX : null
      beforeId = mode === 'before' ? module.M_IDX : nextSiblingId(module.M_IDX)
    }
    if (wouldChange(dragId, parentId, beforeId)) {
      void move.mutate({ id: dragId, parentId, beforeId })
    }
    resetDrag()
  }

  const openDefaultColumns = async (table: 'master' | 'detail') => {
    if (selectedId == null) {
      toast.notify({ variant: 'warning', message: '请先保存该菜单节点，再设置默认查询列。' })
      return
    }
    setDefaultColumnsLoading(true)
    setDefaultColumnsError(null)
    try {
      const data = await apiClient.get<DefaultColumnsResponse>(`/admin/menus/${selectedId}/default-columns`, { query: { table } })
      setDefaultColumnGroups([{
        id: 'default',
        label: table === 'master' ? '主表字段' : '副表字段',
        fields: data.fields.map((field) => ({ key: field.key, label: field.label })),
        visibleKeys: data.fields.filter((field) => field.isSelected).sort((a, b) => a.order - b.order).map((field) => field.key),
        defaultKeys: [],
      }])
      setDefaultColumnsOpen({ table })
    } catch (error) {
      setDefaultColumnsError(describeApiError(error, '加载默认查询列失败。'))
    } finally {
      setDefaultColumnsLoading(false)
    }
  }

  /** 当前编辑对象是否有未保存改动：模块行、默认查询列、行为配置草稿任一脏即算。 */
  const hasUnsavedChanges = () =>
    draft != null && (
      selected == null
      || JSON.stringify(draft) !== JSON.stringify(selected)
      || defaultColumnDrafts != null
    )

  /** 离开当前编辑对象前的确认：草稿脏时先问一句，避免静默丢掉刚配的东西。 */
  const confirmLeaveCurrent = () =>
    !hasUnsavedChanges()
    || window.confirm('当前模块有未保存的修改（含行为配置），继续将丢弃这些修改。是否继续？')

  const selectModule = (module: MenuAdminModule) => {
    if (module.M_IDX !== selectedId && !confirmLeaveCurrent()) return
    setSelectedId(module.M_IDX)
    setDraft({ ...module })
    setFormTab('basic')
    setEditing(false)
  }

  const startNewRoot = () => {
    if (selectedId != null && !confirmLeaveCurrent()) return
    setSelectedId(null)
    setDraft(emptyDraft(null))
    setFormTab('basic')
    setEditing(true)
  }

  const startNewChild = () => {
    if (selectedId == null) {
      toast.notify({ variant: 'warning', message: '请先在左侧选择一父级菜单，然后再增加子节点。' })
      return
    }
    if (!confirmLeaveCurrent()) return
    setSelectedId(null)
    setDraft(emptyDraft(selectedId))
    setFormTab('basic')
    setEditing(true)
  }

  const renderTree = (entries: TreeEntry[], depth: number) =>
    entries.map((entry) => {
      const module = entry.module
      const hasChildren = entry.children.length > 0
      const searching = treeQuery.trim().length > 0
      const expanded = searching || expandedIds.has(module.M_IDX)
      const active = module.M_IDX === selectedId
      const isDragging = draggedId === module.M_IDX
      const dropClass = dropTarget?.id === module.M_IDX ? ` erp-drop-${dropTarget.mode}` : ''
      const nodeClass = `erp-menu-node${dropClass}${isDragging ? ' erp-menu-dragging' : ''}`
      const Icon = navigationIcons[module.Icon ?? 'folder'] ?? IconFolder
      const label = editingId === module.M_IDX ? (
        <span className="nav-link-title erp-menu-rename-wrap" onClick={(event) => event.stopPropagation()}>
          <input
            className="form-control form-control-sm erp-menu-rename-input"
            autoFocus
            value={renameValue}
            onChange={(event) => setRenameValue(event.target.value)}
            onBlur={() => commitRename(module)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') commitRename(module)
              if (event.key === 'Escape') setEditingId(null)
            }}
          />
        </span>
      ) : (
        <span className="nav-link-title">
          <span className={module.M_TAG ? '' : 'text-secondary'}>{module.M_DESC || '（未命名）'}</span>
          <span className="erp-menu-tree-id">{module.M_IDX}</span>
          {!module.M_TAG && <span className="badge bg-secondary-subtle text-secondary ms-1">停用</span>}
        </span>
      )
      const dragProps = {
        draggable: true,
        onDragStart: handleDragStart(module),
        onDragEnd: resetDrag,
        onDragOver: handleDragOver(module),
        onDrop: handleDrop(module),
        onContextMenu: openContextMenu(module),
      }
      const groupStyle =
        depth > 0 ? ({ '--menu-gpad': `${groupPad(depth + 1)}px` } as React.CSSProperties) : undefined
      const childStyle =
        depth > 0
          ? ({ '--menu-cpad': `${childPad(depth + 1)}px`, '--menu-dot': `${dotLeft(depth + 1)}px` } as React.CSSProperties)
          : undefined
      return (
        <Fragment key={module.M_IDX}>
          {hasChildren ? (
            <>
              <div className={`${nodeClass} erp-nav-group erp-nav-group-depth-${depth + 1}`} style={groupStyle} {...dragProps}>
                <button
                  type="button"
                  className={`nav-link erp-nav-group-toggle ${active ? 'group-active' : ''}`}
                  aria-expanded={expanded}
                  onClick={() => {
                    selectModule(module)
                    setExpandedIds((current) => {
                      const next = new Set(current)
                      if (next.has(module.M_IDX)) next.delete(module.M_IDX)
                      else next.add(module.M_IDX)
                      return next
                    })
                  }}
                >
                  {depth === 0 && <span className="nav-link-icon"><Icon size={18} stroke={1.7} /></span>}
                  {depth > 0 && <IconChevronRight className="erp-nav-chevron" size={13} />}
                  {label}
                </button>
              </div>
              {expanded && (
                <div
                  className="erp-nav-children"
                  style={{ '--menu-line': `${lineTree(depth + 2)}px` } as React.CSSProperties}
                >
                  {renderTree(entry.children, depth + 1)}
                </div>
              )}
            </>
          ) : (
            <div className={nodeClass} {...dragProps}>
              <button
                type="button"
                className={`nav-link ${depth > 0 ? 'erp-nav-child' : ''} ${active ? 'active' : ''}`}
                onClick={() => selectModule(module)}
                style={childStyle}
              >
                {depth === 0 && <span className="nav-link-icon"><Icon size={18} stroke={1.7} /></span>}
                {label}
              </button>
            </div>
          )}
        </Fragment>
      )
    })

  const patch = (updater: (draft: MenuAdminModule) => MenuAdminModule) => {
    if (draft) setDraft(updater(draft))
  }

  const errorMessage = describeApiError(modules.error, '发生未知错误，请稍后重试。')
  const fieldPickerDetail = fieldPicker?.detailIndex != null ? detailTableList?.[fieldPicker.detailIndex] ?? null : null
  const fieldPickerTable = fieldPicker === null
    ? null
    : fieldPickerDetail
      ? fieldPicker.target === 'detailNoFields'
        ? draft?.MASTER_TABLE ?? null
        : fieldPickerDetail.T_ID
      : fieldPicker.target === 'sortFields' || fieldPicker.target === 'notBackM' || fieldPicker.target === 'detailNoFields'
        ? draft?.MASTER_TABLE ?? null
        : draft?.DETAIL_TABLE ?? null
  const fieldPickerValue = fieldPicker === null || draft === null
    ? ''
    : fieldPickerDetail
      ? fieldPicker.target === 'detailForeignKey'
        ? fieldPickerDetail.FOREIGN_KEY ?? ''
        : fieldPicker.target === 'detailNoFields'
          ? fieldPickerDetail.DETAIL_NO_FIELDS ?? ''
          : fieldPickerDetail.NOT_BACK_FIELDS ?? ''
      : fieldPicker.target === 'sortFields'
        ? draft.SORT_FIELDS ?? ''
        : fieldPicker.target === 'detailNoFields'
          ? draft.DETAIL_NO_FIELDS ?? ''
          : fieldPicker.target === 'notBackM'
            ? draft.NOT_BACK_FIELDS_M ?? ''
            : draft.NOT_BACK_FIELDS ?? ''
  const fieldPickerTitle = fieldPicker?.target === 'sortFields'
    ? '选择排序字段（可升/降序）'
    : fieldPicker?.target === 'detailForeignKey'
      ? '选择关联列（按主键顺序）'
      : fieldPicker?.target === 'detailNoFields' && fieldPicker.detailIndex != null
        ? '选择新增明细必需字段'
        : fieldPicker?.target === 'detailNotBack'
          ? '选择不可解批副表字段'
          : '选择字段'

  return (
    <div className="erp-base-page erp-menu-admin">
      <ErpListCard
        ariaLabel="菜单管理工具栏"
        search={<strong>{selected ? `已选择：${selected.M_DESC}（ID：${selected.M_IDX}）` : '已选择：—'}</strong>}
        actions={(
          <>
            <Button size="sm" icon={<IconPlus size={16} />} onClick={startNewRoot}>新增根节点</Button>
            <Button size="sm" icon={<IconPlus size={16} />} onClick={startNewChild}>新增子节点</Button>
            {/* 发布快照只属于统一工作台模块：其余形态没有快照可看，按钮不出现 */}
            {isWorkbenchShape && (
              <Button size="sm" icon={<IconHistory size={16} />} title="查看该模块的历史发布版本" disabled={selectedId == null} onClick={() => setVersionsOpen(true)}>版本历史</Button>
            )}
            <Button size="sm" icon={<IconRefresh size={16} />} onClick={() => void modules.refetch()}>刷新</Button>
          </>
        )}
      >
        <div className="card-body p-0">
          <div className="row g-0">
            <div className="col-lg-5 border-end erp-menu-tree">
              <div className="erp-menu-tree-header">
                <div className="erp-menu-tree-toolbar">
                  <div className="erp-nav-search erp-menu-search">
                    <IconSearch size={16} aria-hidden="true" />
                    <input
                      type="search"
                      value={treeQuery}
                      onChange={(event) => setTreeQuery(event.target.value)}
                      placeholder="搜索菜单…"
                      aria-label="搜索菜单树"
                    />
                    {treeQuery && (
                      <button type="button" className="erp-nav-search-clear" aria-label="清除搜索" onClick={() => setTreeQuery('')}>×</button>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setExpandedIds(allExpanded ? new Set() : new Set(parentIds))}
                  >
                    {allExpanded ? '折叠全部' : '展开全部'}
                  </Button>
                </div>
                <div className="erp-menu-sort-bar">
                  <Button size="sm" variant="secondary" icon={<IconArrowBarToUp size={16} />} title="将所选菜单移动到同级最前" disabled={!canMoveUp} onClick={() => requestSort('top')}>最前</Button>
                  <Button size="sm" variant="secondary" icon={<IconArrowUp size={16} />} title="将所选菜单向前移动一位" disabled={!canMoveUp} onClick={() => requestSort('up')}>前一步</Button>
                  <Button size="sm" variant="secondary" icon={<IconArrowDown size={16} />} title="将所选菜单向后移动一位" disabled={!canMoveDown} onClick={() => requestSort('down')}>后一步</Button>
                  <Button size="sm" variant="secondary" icon={<IconArrowBarToDown size={16} />} title="将所选菜单移动到同级最后" disabled={!canMoveDown} onClick={() => requestSort('bottom')}>最后</Button>
                </div>
              </div>
              {modules.isPending ? <LoadingState label="正在加载菜单…" /> : modules.isError ? (
                <ErrorState message={errorMessage} onRetry={() => void modules.refetch()} />
              ) : (
                <div className="p-2">{renderTree(tree, 0)}</div>
              )}
            </div>
            {contextMenu && (
              <div
                ref={contextMenuPlacement.ref}
                className="erp-menu-context-menu"
                style={{ left: contextMenuPlacement.left, top: contextMenuPlacement.top }}
                role="menu"
                onClick={(event) => event.stopPropagation()}
              >
                <button type="button" role="menuitem" onClick={() => startRename(contextMenu.module)}>
                  <IconEdit size={14} /> 重命名
                </button>
                <button type="button" role="menuitem" onClick={() => toggleEnabled(contextMenu.module)}>
                  <IconPower size={14} /> {contextMenu.module.M_TAG ? '停用' : '启用'}
                </button>
                <button type="button" role="menuitem" onClick={() => addChildOf(contextMenu.module)}>
                  <IconPlus size={14} /> 添加子节点
                </button>
                {parentKeyOf(contextMenu.module) === 0 && (
                  <button type="button" role="menuitem" onClick={() => openIconPicker(contextMenu.module)}>
                    <IconPhoto size={14} /> 更换图标
                  </button>
                )}
                <button type="button" role="menuitem" className="text-danger" onClick={() => requestDelete(contextMenu.module)}>
                  <IconTrash size={14} /> 删除
                </button>
              </div>
            )}
            <div className="col-lg-7">
              {draft ? (
                <div className="p-3 erp-menu-form">
                  <TabbedPanel
                    tabs={formTabs}
                    activeKey={activeFormTab}
                    onActiveKeyChange={(key) => {
                      if (key === 'detail-add') {
                        if (editing && draft?.MASTER_TABLE) openTableChooser('detailExtra')
                        return
                      }
                      setFormTab(key)
                    }}
                  >
                    {activeFormTab === 'basic' && (
                      <>
                        <div className="row g-2">
                          <div className="col-6">
                            <Input label="菜单名称" readOnly={!editing} value={draft.M_DESC} onChange={(value) => patch((d) => ({ ...d, M_DESC: value }))} />
                          </div>
                          <div className="col-6">
                            <Input label="菜单别名" readOnly={!editing} value={draft.M_ALIAS ?? ''} onChange={(value) => patch((d) => ({ ...d, M_ALIAS: value || null }))} />
                          </div>
                        </div>
                        <Input label="页面链接（承载页）" readOnly={!editing} value={draft.M_URL ?? ''} placeholder="留空=目录节点；单据模块填 /workbench；自定义页填真实路径" onChange={(value) => patch((d) => ({ ...d, M_URL: value || null }))} />
                        {/* 备注：库列 MODULES.REMARK。写"这个模块是干什么的"，方便后来接手的人一眼看懂；
                            它不参与任何运行期契约（不装配工作台定义、不进快照），纯粹是给人看的说明 */}
                        <TextArea
                          label="备注"
                          readOnly={!editing}
                          value={draft.REMARK ?? ''}
                          rows={3}
                          placeholder="这个模块是干什么的、有什么口径约定——写给后来接手的人看"
                          onChange={(value) => patch((d) => ({ ...d, REMARK: value || null }))}
                        />
                      </>
                    )}
                    {activeFormTab === 'master' && (
                      <>
                        <div className="row g-2">
                          <div className="col-6">
                            {isCustomPage ? (
                              <Input label="数据源主表名" readOnly value={draft.MASTER_TABLE ?? ''} onChange={(value) => patch((d) => ({ ...d, MASTER_TABLE: value || null }))} />
                            ) : (
                              <PickerField
                                label="操作主表名"
                                value={draft.MASTER_TABLE ?? ''}
                                onPick={() => openTableChooser('master')}
                                onClear={editing ? () => patch((d) => ({ ...d, MASTER_TABLE: null, MASTER_TABLE_DESC: null })) : undefined}
                                actionIcon={<IconTable size={16} />}
                                actionLabel="选择操作主表"
                                actionDisabled={!editing}
                              />
                            )}
                            {isWorkbenchShape && (
                              <div className="d-flex gap-2">
                                <Button size="sm" icon={<IconColumns size={14} />} onClick={() => void openDefaultColumns('master')} disabled={!editing || !draft.MASTER_TABLE || selectedId == null}>默认列</Button>
                              </div>
                            )}
                            {isCustomPage && (
                              <div className="text-secondary small">
                                主表由开发团队定义：报表数据集、搜索中心与统一选择器都按它取数，改这里会打断那些消费方，故只读。
                              </div>
                            )}
                          </div>
                          <div className="col-6">
                            <PickerField
                              label={isCustomPage ? '数据源过滤条件' : '主表过滤条件'}
                              value={draft.FILTER ?? ''}
                              onPick={() => setFilterBuilderOpen(true)}
                              onClear={editing ? () => patch((d) => ({ ...d, FILTER: null })) : undefined}
                              actionIcon={<IconFilter size={16} />}
                              actionLabel="构建主表过滤条件"
                              actionDisabled={!editing || !draft.MASTER_TABLE}
                            />
                            <div className={filterStatus.className}>{filterStatus.text}</div>
                            {isCustomPage && (
                              <div className="text-secondary small">同一条件也是报表的数据范围与选择器的数据范围（它们不经快照、实时读这里），所以自定义承载页也保留可编辑。</div>
                            )}
                          </div>
                        </div>
                        {masterMissingConfirmTag && (
                          <div className="alert alert-warning py-2 px-3 small mb-2">
                            主表缺少 APPROVED：当前配置具备批核能力（自动批核/批核过程/批核按钮），发布时将被 lifecycle_columns 门拦截。请补列后重发布，或关闭批核能力。
                          </div>
                        )}
                        {isWorkbenchShape && (
                          <>
                            <div className="row g-2">
                              <div className="col-6">
                                <PickerField
                                  label="排序字段"
                                  value={draft.SORT_FIELDS ?? ''}
                                  onPick={() => setFieldPicker({ target: 'sortFields' })}
                                  onClear={editing ? (next) => patch((d) => ({ ...d, SORT_FIELDS: next || null })) : undefined}
                                  deleteMode="token"
                                  tokenSeparator=","
                                  actionIcon={<IconListDetails size={16} />}
                                  actionLabel="选择排序字段"
                                  actionDisabled={!editing || !draft.MASTER_TABLE}
                                />
                              </div>
                              <div className="col-6">
                                <PickerField
                                  label="字段有值时不可解批（主表）"
                                  value={draft.NOT_BACK_FIELDS_M ?? ''}
                                  onPick={() => setFieldPicker({ target: 'notBackM' })}
                                  onClear={editing ? (next) => patch((d) => ({ ...d, NOT_BACK_FIELDS_M: next || null })) : undefined}
                                  deleteMode="token"
                                  actionIcon={<IconListDetails size={16} />}
                                  actionLabel="选择不可解批主表字段"
                                  actionDisabled={!editing || !draft.MASTER_TABLE}
                                />
                              </div>
                            </div>
                            <div className="text-secondary small fw-semibold mt-2 mb-1">单据行为</div>
                            <div className="d-flex flex-wrap gap-3">
                              {/* 批核两开关（ADR-035 §6）：标题与字段同名同义，「启用批核」紧接「自动批核」。
                                  联动：勾「自动批核」⇒「启用批核」自动选中；取消「启用批核」⇒「自动批核」一并取消。
                                  服务端另有不变量兜底（未启用批核 ⇒ 自动批核为假），前端这一层只改善体验。 */}
                              <Checkbox label="启用批核" disabled={!editing} checked={draft.APPROVE_ENABLED} onChange={(checked) => patch((d) => ({ ...d, APPROVE_ENABLED: checked, AUTO_APPROVE: checked ? d.AUTO_APPROVE : false }))} />
                              <Checkbox label="自动批核" disabled={!editing} checked={draft.AUTO_APPROVE} onChange={(checked) => patch((d) => ({ ...d, AUTO_APPROVE: checked, APPROVE_ENABLED: checked ? true : d.APPROVE_ENABLED }))} />
                              <Checkbox label="可以复制" disabled={!editing} checked={draft.IF_COPY} onChange={(checked) => patch((d) => ({ ...d, IF_COPY: checked }))} />
                              <Checkbox label="异常记录不可保存" disabled={!editing} checked={draft.ERROR_NO_SAVE} onChange={(checked) => patch((d) => ({ ...d, ERROR_NO_SAVE: checked }))} />
                            </div>
                            {/* 统一表单两开关（与批核两开关同位置、同一套联动纪律）：
                                「统一表单」（浏览 / 新增 / 编辑的入口都在它里面）是主声明；「允许写入」是它下面的一位——
                                勾「允许写入」⇒「统一表单」自动选中；取消「统一表单」⇒ 写入位一并取消。
                                取消「允许写入」即"表单只能浏览"（审计、库存账这类由系统/引擎维护的表）。 */}
                            <div className="d-flex flex-wrap gap-3 mt-2">
                              <Checkbox label="统一表单（浏览、新增、编辑）" disabled={!editing} checked={draft.UNIFIED_FORM_ENABLED} onChange={(checked) => patch((d) => ({ ...d, UNIFIED_FORM_ENABLED: checked, UNIFIED_FORM_EDIT_ENABLED: checked ? d.UNIFIED_FORM_EDIT_ENABLED : false }))} />
                              <Checkbox label="允许写入（新增、修改、删除）" disabled={!editing || !draft.UNIFIED_FORM_ENABLED} checked={draft.UNIFIED_FORM_EDIT_ENABLED} onChange={(checked) => patch((d) => ({ ...d, UNIFIED_FORM_EDIT_ENABLED: checked, UNIFIED_FORM_ENABLED: checked ? true : d.UNIFIED_FORM_ENABLED, DETAIL_IMPORT_ENABLED: checked ? d.DETAIL_IMPORT_ENABLED : false }))} />
                              {!Array.isArray(draft.DETAIL_TABLES) && (
                              <Checkbox
                                label="明细导入（统一表单明细网格）"
                                disabled={!editing || !draft.UNIFIED_FORM_EDIT_ENABLED || !draft.DETAIL_TABLE}
                                checked={draft.DETAIL_IMPORT_ENABLED === true}
                                onChange={(checked) => patch((d) => ({ ...d, DETAIL_IMPORT_ENABLED: checked }))}
                              />
                              )}
                            </div>
                            <div className="text-secondary small mt-1">
                                           </div>
                          </>
                        )}
                        {/* 通用查询两面都留着：搜索中心（/search-center）是独立于承载页的可达面，
                            只要有主表就能用，与"由谁承载"无关。 */}
                        <div className="d-flex flex-wrap gap-3 mt-2">
                          <Checkbox label="通用查询（主表）" disabled={!editing} checked={draft.SEARCH_1} onChange={(checked) => patch((d) => ({ ...d, SEARCH_1: checked }))} />
                        </div>
                      </>
                    )}
                    {activeFormTab === 'detail' && (
                      Array.isArray(draft.DETAIL_TABLES) ? (
                        <div>
                          <div className="d-flex align-items-center gap-2 mb-2">
                            <span className="text-secondary small fw-semibold">明细表清单（多明细）</span>
                            <Button size="sm" title="新增明细表" disabled={!editing || !draft.MASTER_TABLE} onClick={() => openTableChooser('detailExtra')}>新增明细表</Button>
                          </div>
                          {draft.DETAIL_TABLES.length === 0 && (
                            <div className="text-secondary small mb-2">暂无明细表：点「新增明细表」从表清单选择，可配置多张。</div>
                          )}
                          <div className="d-flex flex-wrap gap-3 my-2">
                            <Checkbox label="通用查询（副表）" disabled={!editing} checked={draft.SEARCH_2} onChange={(checked) => patch((d) => ({ ...d, SEARCH_2: checked }))} />
                          </div>
                        </div>
                      ) : (
                      <>
                        <div className="row g-2">
                          <div className="col-6">
                            {isCustomPage ? (
                              <Input label="数据源副表名" readOnly value={draft.DETAIL_TABLE ?? ''} onChange={(value) => patch((d) => ({ ...d, DETAIL_TABLE: value || null }))} />
                            ) : (
                              <PickerField
                                label="操作副表名"
                                value={draft.DETAIL_TABLE ?? ''}
                                onPick={() => openTableChooser('detail')}
                                onClear={editing ? () => patch((d) => ({ ...d, DETAIL_TABLE: null, DETAIL_TABLE_DESC: null, DETAIL_IMPORT_ENABLED: false })) : undefined}
                                actionIcon={<IconTable size={16} />}
                                actionLabel="选择操作副表"
                                actionDisabled={!editing}
                              />
                            )}
                            {isWorkbenchShape && (
                              <div className="d-flex gap-2">
                                <Button size="sm" icon={<IconColumns size={14} />} onClick={() => void openDefaultColumns('detail')} disabled={!editing || !draft.DETAIL_TABLE || selectedId == null}>默认列</Button>
                              </div>
                            )}
                            {isCustomPage && (
                              <div className="text-secondary small">副表与主表同口径：由开发团队定义，报表与选择器按它取字段。</div>
                            )}
                          </div>
                          {isWorkbenchShape && (
                            <div className="col-6">
                              <PickerField
                                label="新增明细时必需字段"
                                value={draft.DETAIL_NO_FIELDS ?? ''}
                                onPick={() => setFieldPicker({ target: 'detailNoFields' })}
                                onClear={editing ? (next) => patch((d) => ({ ...d, DETAIL_NO_FIELDS: next || null })) : undefined}
                                deleteMode="token"
                                actionIcon={<IconListDetails size={16} />}
                                actionLabel="选择新增明细必需字段"
                                actionDisabled={!editing || !draft.DETAIL_TABLE}
                              />
                            </div>
                          )}
                        </div>
                        {isWorkbenchShape && (
                          <div className="row g-2">
                            <div className="col-6">
                              <PickerField
                                label="字段有值时不可解批（副表）"
                                value={draft.NOT_BACK_FIELDS ?? ''}
                                onPick={() => setFieldPicker({ target: 'notBack' })}
                                onClear={editing ? (next) => patch((d) => ({ ...d, NOT_BACK_FIELDS: next || null })) : undefined}
                                deleteMode="token"
                                actionIcon={<IconListDetails size={16} />}
                                actionLabel="选择不可解批副表字段"
                                actionDisabled={!editing || !draft.DETAIL_TABLE}
                              />
                            </div>
                          </div>
                        )}
                        <div className="d-flex flex-wrap gap-3 my-2">
                          <Checkbox label="通用查询（副表）" disabled={!editing} checked={draft.SEARCH_2} onChange={(checked) => patch((d) => ({ ...d, SEARCH_2: checked }))} />
                          {isWorkbenchShape && (
                            <Checkbox label="无明细资料不可保存" disabled={!editing} checked={draft.DETAIL_NO_SAVE} onChange={(checked) => patch((d) => ({ ...d, DETAIL_NO_SAVE: checked }))} />
                          )}
                        </div>
                      </>
                      )
                    )}
                    {activeDetailIndex >= 0 && detailTableList?.[activeDetailIndex] && (() => {
                      const table = detailTableList[activeDetailIndex]
                      return (
                        <div>
                          <div className="d-flex align-items-center gap-2 mb-2">
                            <span className="small fw-semibold">{table.T_ID}</span>
                            {table.DISPLAY_TITLE && <span className="small text-secondary">{table.DISPLAY_TITLE}</span>}
                            <span className="small text-secondary">顺序 {activeDetailIndex + 1}</span>
                            <div className="d-flex gap-1 ms-auto">
                              <Button size="sm" variant="ghost" title="上移该明细表" disabled={!editing || activeDetailIndex === 0} onClick={() => {
                                patch((d) => {
                                  const list = [...(d.DETAIL_TABLES ?? [])]
                                  const temp = list[activeDetailIndex - 1]
                                  list[activeDetailIndex - 1] = list[activeDetailIndex]
                                  list[activeDetailIndex] = temp
                                  return { ...d, DETAIL_TABLES: list }
                                })
                                setFormTab(`detail:${activeDetailIndex - 1}`)
                              }}>上移</Button>
                              <Button size="sm" variant="ghost" title="下移该明细表" disabled={!editing || activeDetailIndex >= detailTableList.length - 1} onClick={() => {
                                patch((d) => {
                                  const list = [...(d.DETAIL_TABLES ?? [])]
                                  const temp = list[activeDetailIndex + 1]
                                  list[activeDetailIndex + 1] = list[activeDetailIndex]
                                  list[activeDetailIndex] = temp
                                  return { ...d, DETAIL_TABLES: list }
                                })
                                setFormTab(`detail:${activeDetailIndex + 1}`)
                              }}>下移</Button>
                              <Button size="sm" variant="ghost" disabled={!editing} title="移除该明细表" onClick={() => {
                                patch((d) => ({ ...d, DETAIL_TABLES: (d.DETAIL_TABLES ?? []).filter((_, i) => i !== activeDetailIndex) }))
                                setFormTab(activeDetailIndex > 0 ? `detail:${activeDetailIndex - 1}` : 'basic')
                              }}>移除</Button>
                              {isWorkbenchShape && (
                                <Button size="sm" icon={<IconColumns size={14} />} onClick={() => void openDefaultColumns('detail')} disabled={!editing || selectedId == null}>默认列</Button>
                              )}
                            </div>
                          </div>
                          <div className="row g-2">
                            <div className="col-6">
                              <Input label="页签标题" readOnly value={table.TITLE ?? ''} onChange={(value) => patchDetailTable(activeDetailIndex, { TITLE: value || null })} />
                            </div>
                            <div className="col-6">
                              <PickerField
                                label="关联列（按主键顺序，; 分隔；留空取同名）"
                                value={table.FOREIGN_KEY ?? ''}
                                onPick={() => setFieldPicker({ target: 'detailForeignKey', detailIndex: activeDetailIndex })}
                                onClear={editing ? (next) => patchDetailTable(activeDetailIndex, { FOREIGN_KEY: next || null }) : undefined}
                                deleteMode="token"
                                actionIcon={<IconListDetails size={16} />}
                                actionLabel="选择关联列"
                                actionDisabled={!editing}
                              />
                            </div>
                            <div className="col-6">
                              <PickerField
                                label="新增明细时必需字段"
                                value={table.DETAIL_NO_FIELDS ?? ''}
                                onPick={() => setFieldPicker({ target: 'detailNoFields', detailIndex: activeDetailIndex })}
                                onClear={editing ? (next) => patchDetailTable(activeDetailIndex, { DETAIL_NO_FIELDS: next || null }) : undefined}
                                deleteMode="token"
                                actionIcon={<IconListDetails size={16} />}
                                actionLabel="选择新增明细必需字段"
                                actionDisabled={!editing || !draft.MASTER_TABLE}
                              />
                            </div>
                            <div className="col-6">
                              <PickerField
                                label="不可解批字段（副表）"
                                value={table.NOT_BACK_FIELDS ?? ''}
                                onPick={() => setFieldPicker({ target: 'detailNotBack', detailIndex: activeDetailIndex })}
                                onClear={editing ? (next) => patchDetailTable(activeDetailIndex, { NOT_BACK_FIELDS: next || null }) : undefined}
                                deleteMode="token"
                                actionIcon={<IconListDetails size={16} />}
                                actionLabel="选择不可解批副表字段"
                                actionDisabled={!editing}
                              />
                            </div>
                          </div>
                          <div className="d-flex flex-wrap gap-3 mt-2">
                            <Checkbox label="无明细资料不可保存" disabled={!editing} checked={table.DETAIL_NO_SAVE === true} onChange={(checked) => patchDetailTable(activeDetailIndex, { DETAIL_NO_SAVE: checked })} />
                            <Checkbox label="明细导入（该表）" disabled={!editing || !draft.UNIFIED_FORM_EDIT_ENABLED} checked={table.DETAIL_IMPORT_ENABLED === true} onChange={(checked) => patchDetailTable(activeDetailIndex, { DETAIL_IMPORT_ENABLED: checked })} />
                          </div>
                        </div>
                      )
                    })()}
                    {/* 行为配置面已迁出本页（ADR-033）：自定义按钮 → 230103，行为动作 → 230104。
                        本页只留发布与版本历史——它们是模块级事实，结构性改动仍从这里统一发布。 */}
                  </TabbedPanel>
                  {publishResult?.published && (
                    <div className="alert alert-success py-2 mb-0 mt-3" role="alert">
                      发布成功：{publishResult.definitionVersion ?? `module-${publishResult.moduleId}-v${publishResult.version}`}。
                    </div>
                  )}
                  {publishResult && !publishResult.published && (
                    publishResult.checks.some((check) => !check.passed) ? (
                      <div className="alert alert-warning py-2 mb-0 mt-3" role="alert">
                        发布未通过校验，未写入新快照：
                        <ul className="mb-0 mt-1">
                          {publishResult.checks
                            .filter((check) => !check.passed)
                            .map((check) => (
                              <li key={check.code}>{check.message}</li>
                            ))}
                        </ul>
                      </div>
                    ) : (
                      <div className="alert alert-info py-2 mb-0 mt-3" role="alert">
                        当前快照已是最新，无需重发布（v{publishResult.version ?? '—'}）。
                      </div>
                    )
                  )}
                  <div className="d-flex align-items-center gap-2 mt-3 flex-wrap">
                    {/* 浏览态只给进入编辑的入口（发布是"对已保存配置"的动作，浏览态就能做）；
                        编辑态才是保存/取消。改名、启停、排序、移动、删除都在左侧菜单上，不在这里。 */}
                    <ErpCommandBar
                      items={editing
                        ? [
                            { action: 'save', label: '保存', variant: 'primary', loading: save.isPending, onClick: () => void save.mutate(draft) },
                            ...(canModuleConfig && isWorkbenchShape
                              ? [{
                                  action: 'publish',
                                  label: '发布',
                                  icon: <IconRocket size={16} />,
                                  loading: publish.isPending,
                                  disabled: save.isPending,
                                  onClick: () => publish.mutate(),
                                }]
                              : []),
                            { action: 'cancel', label: '取消', onClick: discardDraft },
                          ]
                        : [
                            { action: 'edit' as const, label: '编辑', icon: <IconEdit size={16} />, onClick: () => setEditing(true) },
                            ...(canModuleConfig && isWorkbenchShape && selectedId != null
                              ? [{
                                  action: 'publish' as const,
                                  label: '发布',
                                  icon: <IconRocket size={16} />,
                                  loading: publish.isPending,
                                  onClick: () => publish.mutate(),
                                }]
                              : []),
                          ]}
                    />
                    {stateBadge && (
                      <span className={`badge ${stateBadge.className}`} title={stateBadge.title}>{stateBadge.label}</span>
                    )}
                  </div>
                  {selected?.MODIFIED_BY && (
                    <div className="text-secondary mt-2" style={{ fontSize: 12 }}>
                      最后更新：{selected.MODIFIED_BY}（{selected.MODIFIED_TIME ? new Date(selected.MODIFIED_TIME).toLocaleString() : '—'}）
                    </div>
                  )}
                </div>
              ) : (
                <div className="p-4 text-secondary text-center">请在左侧选择菜单节点查看或配置，或点击「新增根节点 / 新增子节点」。</div>
              )}
            </div>
          </div>
        </div>
      </ErpListCard>
      <UnifiedChooser
        open={tableChooser !== null}
        title={tableChooser === 'master' ? '选择操作主表' : tableChooser === 'detail' ? '选择操作副表' : '选择明细表'}
        source={{ kind: 'sourceKey', key: 'menu-admin.tables' }}
        getRowId={(row) => String(row.T_ID)}
        mode="single"
        onPick={(rows) => {
          const row = rows[0]
          if (row && tableChooser) pickTable(tableChooser, String(row.T_ID), row.T_DESC == null ? null : String(row.T_DESC))
        }}
        onClose={() => setTableChooser(null)}
        searchPlaceholder="搜索表名/描述…"
        columnRenderers={{
          T_KIND: (row) => tableKindLabel(row.T_KIND as string | null),
        }}
        emptyText="没有匹配的表。"
      />
      {iconPickerModule && (
        <Modal
          title={`更换图标：${iconPickerModule.M_DESC}`}
          onClose={() => setIconPickerModule(null)}
          dialogClassName="erp-dialog-lg"
        >
          <div className="erp-menu-icon-grid">
                  <button
                    type="button"
                    className={`erp-menu-icon-option${iconPickerModule.M_ICON ? '' : ' active'}`}
                    title="默认图标"
                    onClick={() => {
                      void save.mutate({ ...iconPickerModule, M_ICON: null })
                      setIconPickerModule(null)
                    }}
                  >
                    <IconFolder size={20} />
                    <span>默认</span>
                  </button>
                  {iconEntries.map(([name, IconComponent]) => (
                    <button
                      key={name}
                      type="button"
                      className={`erp-menu-icon-option${iconPickerModule.M_ICON === name ? ' active' : ''}`}
                      title={name}
                      onClick={() => {
                        void save.mutate({ ...iconPickerModule, M_ICON: name })
                        setIconPickerModule(null)
                      }}
                    >
                      <IconComponent size={20} />
                      <span>{name}</span>
                    </button>
                  ))}
          </div>
        </Modal>
      )}
      <MenuFieldPicker
        open={fieldPicker !== null}
        title={fieldPickerTitle}
        table={fieldPickerTable}
        mode={fieldPicker?.target === 'sortFields' ? 'sort' : 'multi'}
        value={fieldPickerValue}
        onSave={(value) => {
          if (!fieldPicker) return
          if (fieldPicker.detailIndex != null) {
            if (fieldPicker.target === 'detailForeignKey') patchDetailTable(fieldPicker.detailIndex, { FOREIGN_KEY: value || null })
            else if (fieldPicker.target === 'detailNoFields') patchDetailTable(fieldPicker.detailIndex, { DETAIL_NO_FIELDS: value || null })
            else if (fieldPicker.target === 'detailNotBack') patchDetailTable(fieldPicker.detailIndex, { NOT_BACK_FIELDS: value || null })
            return
          }
          if (fieldPicker.target === 'sortFields') patch((d) => ({ ...d, SORT_FIELDS: value || null }))
          else if (fieldPicker.target === 'detailNoFields') patch((d) => ({ ...d, DETAIL_NO_FIELDS: value || null }))
          else if (fieldPicker.target === 'notBackM') patch((d) => ({ ...d, NOT_BACK_FIELDS_M: value || null }))
          else if (fieldPicker.target === 'notBack') patch((d) => ({ ...d, NOT_BACK_FIELDS: value || null }))
        }}
        onClose={() => setFieldPicker(null)}
      />
      <MenuFilterBuilder
        open={filterBuilderOpen}
        table={draft?.MASTER_TABLE ?? null}
        value={draft?.FILTER ?? ''}
        onSave={(value) => patch((d) => ({ ...d, FILTER: value || null }))}
        onClose={() => setFilterBuilderOpen(false)}
      />
      {versionsOpen && (
        <Modal
          title={`版本历史：${selected?.M_DESC ?? ''}`}
          onClose={() => setVersionsOpen(false)}
          size="lg"
          scrollable
          footer={<div className="d-flex justify-content-end"><Button variant="secondary" onClick={() => setVersionsOpen(false)}>关闭</Button></div>}
        >
          {versions.isPending ? <LoadingState label="正在加载版本…" /> : versions.isError ? (
            <ErrorState message={describeApiError(versions.error, '加载版本历史失败。')} onRetry={() => void versions.refetch()} />
          ) : (
            <ErpListGrid
              plain
              listId="menu-admin-versions"
              columns={versionColumns}
              rows={versions.data}
              rowKey={(row) => String(row.version)}
              fetching={versions.isFetching}
              sorting={{ mode: 'client' }}
              empty={<div className="p-3 text-secondary">该模块尚未发布过定义快照。</div>}
              tableProps={{ copyable: false }}
            />
          )}
        </Modal>
      )}
      <ErpColumnSelector
        open={defaultColumnsOpen !== null}
        title={defaultColumnsOpen?.table === 'detail' ? '副表默认查询列' : '主表默认查询列'}
        groups={defaultColumnGroups}
        loading={defaultColumnsLoading}
        loadError={defaultColumnsError}
        onRetry={() => defaultColumnsOpen && void openDefaultColumns(defaultColumnsOpen.table)}
        saving={false}
        onClose={() => { setDefaultColumnsOpen(null); setDefaultColumnGroups([]); setDefaultColumnsError(null) }}
        onSave={async (selection) => {
          // 只记录草稿，随「保存」与模块一起提交（同一事务）
          const table = defaultColumnsOpen?.table
          if (table) {
            const fieldIds = selection.default ?? []
            setDefaultColumnDrafts((current) => ({ ...(current ?? {}), [table]: fieldIds }))
          }
          setDefaultColumnsOpen(null)
          setDefaultColumnGroups([])
          setDefaultColumnsError(null)
        }}
      />
    </div>
  )
}
