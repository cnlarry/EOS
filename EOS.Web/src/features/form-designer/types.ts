/**
 * 表单设计态的数据形状（与后端 /api/v1/admin/form-layout 契约一一对应）。
 *
 * 版式是**模块级**的：同一个字段在不同模块里可以排在不同的位置、藏或不藏；
 * 页签集合也属于模块。设计态只改版式，不改字段定义（标签/类型/必填/格式仍在字段维护）。
 *
 * 设计器同时持有**表单呈现配置**（打开方式 / 弹窗宽高，即 `MODULES.FORM_OPEN_MODE` 等三列）：
 * 它与版式同一笔保存、同一次重发布，所以"保存即生效"——不像模块管理里的元数据草稿
 * 那样要人工点发布（见 docs/guide/42 §三）。
 * **栅格列数不在呈现配置里**：它是**页签级事实**（`MODULE_FORM_TAB.LAYOUT_COLUMNS`，见 `DesignTab.columns`）。
 */

export interface DesignTab {
  no: number
  title: string
  /**
   * 该页签的布局列数 1..4（库内 `MODULE_FORM_TAB.LAYOUT_COLUMNS`，NOT NULL DEFAULT 4）。
   * 同一个表单的不同页签可以一行几列各不相同（页签 1 一行两列、页签 2 一行一列）。
   * 从服务端来可能缺省（历史快照），归一后一律是 1..4 的具体值。
   */
  columns?: number | null
}

/** 版式行：一行 = 一个字段在某张表（模块主表或明细表）表单上的位置与占位。 */
export interface DesignRow {
  key: string
  label: string
  dataType: string
  tabNo: number
  orderNo: number
  span: number
  rowSpan: number
  newLine: boolean
  sectionId: string | null
  cellGroup: string | null
  cellRole: number
  /** 复合格自定义标题（同组主字段行承载；为空回退主字段标签） */
  cellTitle?: string | null
  /** 已移出表单（写 `MODULE_FORM_LAYOUT.IS_HIDDEN`）：主表仍在画布上以删除线标注，
   *  明细不再出现在表头上——放回入口是选择器「添加字段/添加列」（草稿里显示中的行不进候选，
   *  已移出的因此仍在候选里），主表在画布上右键「放回表单」同样可以。 */
  hidden: boolean
  /** 不可移出：主键、单据系统列、用户可填的必填列（服务端保存期同样拒绝）。 */
  locked: boolean
  lockReason: string | null
  /** 当前用户在该字段上是否可见（成本/保密/禁止字段在池中仍列出，但带锁图标）。 */
  userVisible: boolean
  required: boolean
  isPrimaryKey: boolean
  hasChooser: boolean
  isVirtual: boolean
}

/** 字段池条目：已注册但未排进本模块表单的字段。 */
export interface PoolField {
  key: string
  label: string
  dataType: string
  userVisible: boolean
  required: boolean
  isPrimaryKey: boolean
  hasChooser: boolean
  isVirtual: boolean
  locked: boolean
  lockReason: string | null
}

/**
 * 设计态固定区字段（主表生命周期列）：只用于画布下方的预览，不进入版式行/字段池。
 * 运行态由 `FormDefinition.lifecycleFields` 提供同一批字段。
 */
export interface SystemField {
  key: string
  label: string
  dataType: string
  displayFormat?: string | null
}

export interface TableDesign {
  table: string
  layout: DesignRow[]
  pool: PoolField[]
  /** 该表是否已有定制行（false/缺省 = 当前是推导默认，界面据此提示"未定制"） */
  customized?: boolean
}

export interface DetailTableDesign {
  table: string
  title?: string
  /** 兼容两种下发形状：`{table,title,detail}` 与扁平的 `TableDesign + table` */
  detail?: TableDesign
  layout?: DesignRow[]
  pool?: PoolField[]
  customized?: boolean
}

export interface DesignState {
  moduleId: number
  title: string
  masterTable: string
  detailTable: string | null
  /** 打开方式：TAB / NEWTAB / DIALOG（后端已规范化为大写）。 */
  openMode: string
  /** 弹窗宽高（px）：只有 DIALOG 方式下才有值，其余为 null（画板铺满可用区域）。 */
  dialogWidth: number | null
  dialogHeight: number | null
  tabs: DesignTab[]
  master: TableDesign
  detail: TableDesign
  /** 多明细表的按表设计态（后端 detailTables；缺省按单明细旧字段回落）。 */
  detailTables?: DetailTableDesign[]
  baseUpdatedAt: string | null
  /** 主表生命周期字段（固定区预览）；旧服务端缺省。 */
  systemFields?: SystemField[]
}

export interface TabInput {
  no: number
  title: string
  /** 该页签的布局列数 1..4（写入侧一律落具体值，不提交 null） */
  columns: number
}

export interface RowInput {
  key: string
  tabNo: number
  span: number
  rowSpan: number
  newLine: boolean
  sectionId: string | null
  cellGroup: string | null
  cellRole: number
  hidden: boolean
  cellTitle?: string | null
}

export interface DetailRowInput {
  key: string
  hidden: boolean
  cellGroup?: string | null
  cellRole?: number
  cellTitle?: string | null
}

export interface SavePayload {
  baseUpdatedAt: string | null
  idempotencyKey: string
  /** 页签各带自己的布局列数（服务端按它写入 `MODULE_FORM_TAB.LAYOUT_COLUMNS`）。 */
  tabs: TabInput[]
  master: RowInput[]
  /** 明细表按表全量提交（含复合格字段）。 */
  detailTables: { table: string; rows: DetailRowInput[] }[]
  /** 呈现配置三项随同一笔保存提交（服务端据此写 MODULES 并重发布，保存即生效）。 */
  openMode: string
  dialogWidth: number | null
  dialogHeight: number | null
}

export interface SaveResponse {
  status: string
  message: string | null
  definitionVersion: string | null
  state: DesignState | null
}

export interface TemplateOption {
  moduleId: number
  title: string
  masterTable: string
  columns: number
  hasDetail: boolean
}

/** 本地草稿：字段池与版式行在同一份结构里编辑，保存时整份提交（全量替换）。 */
/** 可套用来源：只列共用同一主表的模块（跨主表套用会排出业务上不该出现的字段）。 */
export interface FormLayoutTemplate {
  moduleId: number
  title: string
  masterTable: string
  columns: number
  hasDetail: boolean
}

export interface DesignDraft {
  /** 所属模块（导出/导入版式文件时要写进文件并核对，故草稿自带） */
  moduleId: number
  title: string
  /** 呈现配置：与版式同草稿、同一次提交（打开方式决定画板是不是按弹窗尺寸摆） */
  openMode: string
  dialogWidth: number | null
  dialogHeight: number | null
  masterTable: string
  detailTable: string | null
  tabs: DesignTab[]
  master: DesignRow[]
  masterPool: PoolField[]
  detail: DesignRow[]
  detailPool: PoolField[]
  /** 多明细表的按表草稿（detail/detailPool 是首表/当前表工作副本，其余表行在保存时原样带回）。 */
  detailTables?: { table: string; title: string; rows: DesignRow[]; pool: PoolField[] }[]
  /** 主表生命周期字段：画布下方的固定区预览，不参与版式编辑。 */
  systemFields?: SystemField[]
  /** 加载时的原始版式，供"恢复该字段默认排版"与"放弃修改"使用。 */
  baseline: {
    tabs: DesignTab[]
    master: DesignRow[]
    detail: DesignRow[]
    /** 多明细表：各表加载时的原始行（“恢复该字段默认排版”按当前明细表取对应基线）。 */
    detailTables?: { table: string; rows: DesignRow[] }[]
  }
}

export type DesignTable = 'master' | 'detail'
