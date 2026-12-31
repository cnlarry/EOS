/**
 * 表单选择器数据源（与 EOS.API FieldChooserSource 对应）：
 * - filter 恒为 null（FILTER_STRUCT 仅字段设置可见，运行期由 form-chooser 端点按 serialNo 取权威定义）；
 * - returnMapping = RETURN_ITEMS JSON（有序回填映射，[{target,column}]）；
 * - serialNo：多来源「各是各的入口」时传给 form-chooser 指定来源。
 */
export interface FormChooserSource {
  active: boolean
  table: string | null
  description: string | null
  moduleId: number | null
  filter: string | null
  returnMapping: string | null
  serialNo: number | null
  /**
   * 服务端注册数据源的键（非空时该来源用统一选择器的 sourceKey 分支取数）：
   * 列与排序由服务端注册表给出，前端只传过滤值。
   */
  sourceKey?: string | null
}

/**
 * 下拉选项（解析自 FIELDS.FORM_OPTIONS，如 'O=外含税;I=内含税'）。
 * 标签以 `!` 结尾的项为**可见但不可选**（未实现的档位要让人看得见、但选不了），服务端解析为 disabled。
 */
export interface FormOptionItem {
  value: string
  label: string
  disabled?: boolean
}

import type { DocumentActionMeta } from './documentActionRunner'

/** 自定义按钮（单据操作）的元数据；类型与执行器共用一份定义（此处再导出，页面只依赖本文件）。 */
export type { DocumentActionMeta }

/** 表单页签（来自 `MODULE_FORM_TAB`，TAB_NO=1 为常驻的"默认"页签） */
export interface FormTab {
  no: number
  title: string
  /**
   * 该页签的布局列数（`MODULE_FORM_TAB.LAYOUT_COLUMNS`，NOT NULL DEFAULT 4）：
   * 同一表单的不同页签可以一行几列各不相同。缺省（历史快照）按 4 列兜底。
   */
  columns?: number | null
}

/** 单个录入字段（GET /api/document-workbench/{moduleId}/form-definition 返回项） */
export interface FormFieldDefinition {
  key: string
  label: string
  /** 终端录入帮助（FIELDS.F_HELP）；空值不下发。 */
  help?: string | null
  /** 输入框占位提示（FIELDS.PLACEHOLDER）；空值不下发。 */
  placeholder?: string | null
  /** 数值/日期最小值（FIELDS.MIN_VALUE）。 */
  minValue?: string | null
  /** 数值/日期最大值（FIELDS.MAX_VALUE）。 */
  maxValue?: string | null
  /** 必填失败提示文案（FIELDS.VERIFY_MESSAGE）。 */
  verifyMessage?: string | null
  /** 正则失败提示文案（FIELDS.REGEX_MESSAGE）。 */
  regexMessage?: string | null
  /** 通用区划控件配置（FORM_OPTIONS 为 {"control":"area",...}）：三级联动，只提交最深区划码。 */
  area?: { nameField?: string | null; maxLevel: number; requireFull: boolean } | null
  /** 复合格自定义标题（同组主字段行承载；空值回退主字段标签）。 */
  cellTitle?: string | null
  dataType: string
  /** 物理列类型（sys.columns，ADR-049）：仅作物理亲和性提示与值转换兜底；虚拟字段为空。 */
  physicalDataType?: string | null
  displayLength: number
  displayFormat: string | null
  isRequired: boolean
  verifyIndex: number | null
  regex: string | null
  defaultValue: string | null
  isReadonly: boolean
  isVisible: boolean
  onlyChoose: boolean
  chooseMultiple: boolean
  choosePage: string | null
  choosers: FormChooserSource[]
  isPrimaryKey: boolean
  isAutoIncrement: boolean
  isVirtual: boolean
  isCost: boolean
  isSecrecy: boolean
  serverFilled: boolean
   maxLength: number | null
   tabNo: number
   formOrder: number | null
   span: number
   newLine: boolean
   cellGroup: string | null
   cellRole: number
   options: FormOptionItem[]
   displayOnly: boolean
   /** 复制（IF_COPY）时是否带出该字段值（FIELDS.CAN_COPY，默认 true） */
   canCopy: boolean
   /** 数值精度/小数位（sys.types，仅 decimal/numeric； 超精度校验依据） */
   precision?: number | null
   scale?: number | null
   /** 行跨度（模块级版式：1..3） */
   rowSpan?: number | null
   /** 所属分节（模块级版式；与复合格解耦） */
   sectionId?: string | null
   /**
    * 数值语义族（`FIELDS.NUMERIC_ROLE`）：AMOUNT/QTY/PRICE/RATE/PERCENT。
    * 服务端不下发它（会惊动定义快照），由页面按 `numeric-context` 的 `fieldRoles` 挂上，
    * 仅用于显示默认（金额固定两位）。
    */
   numericRole?: string | null
   }

/** 一张明细表的元数据与按表字段集（多明细表模型：MODULE_DETAIL_TABLES） */
export interface FormDetailTable {
  moduleId: number
  tableId: string
  sortNo: number
  title: string | null
  foreignKey: string
  foreignKeyColumns: string[]
  detailNoFields: string | null
  detailNoSave: boolean
  notBackFields: string | null
  /** 明细级「明细导入」开关 */
  detailImportEnabled: boolean
  displayTitle: string
  /** 该明细表按权限/模式过滤后的字段集 */
  fields: FormFieldDefinition[]
}

/** 统一表单定义（按当前用户权限过滤后的录入视图） */
export interface FormDefinition {
  moduleId: number
  title: string
  masterTable: string
  hasAdd: boolean
  hasEdit: boolean
  mode: 'new' | 'edit' | 'view'
  masterFields: FormFieldDefinition[]
  /** 首张明细表的字段集（单明细兼容投影；多明细请按 detailTables[].fields 取） */
  detailFields: FormFieldDefinition[]
  masterPkOrder: string[]
  detailNoFields: string
  detailDfVerify: string
  tabs: FormTab[]
  // 栅格列数不在这里：一行几列只看页签（`tabs[].columns`，见 `resolveTabColumns`）——
  // 原先那个模块级兜底段已随迁移 322 删除
  /** 打开方式（`MODULES.FORM_OPEN_MODE`）：tab 本页签 / newtab 新页签 / dialog 弹窗 */
  openMode?: string | null
  /** 弹窗方式的窗体宽度（px）；只有弹窗方式下发 */
  dialogWidth?: number | null
  /** 弹窗方式的窗体高度（px）；只有弹窗方式下发 */
  dialogHeight?: number | null
  /** 模块是否有批核入口（模块声明「启用批核」/ 已配置流程 / 自动批核 / 有批核效果链）——ADR-035 起不再含"效果引擎接管"那一维 */
  hasWorkflow: boolean
  /** 无副作用批核能力（无批核效果链、无流程定义）：批核/解批按钮据此与 hasWorkflow 取并集显隐 */
  hasStatelessApprove: boolean
  /**
   * 批核/解批入口能力：流程 / 遗留批核过程 / 效果链 / 无副作用自动批核四者取并集（服务端判定）。
   * 效果链接管的模块没有过程也没有流程，只有这个标志为真，按钮必须据此显示。
   */
  hasApproveCapability?: boolean
  /**
   * 结案能力（主表有 `FINISHED` 物理列，与服务端 `RunFinishCoreAsync` 同源）。
   * 为 false 的模块没有结案流程：工具栏不显示结案动作，状态区只显示批核，底部信息区只有三组。
   */
  hasFinishCapability?: boolean
  /**
   * 生命周期字段（建立/修改/批核/结案的人·日期·状态位）：**只随浏览态下发**，
   * 不参与版式、不在 masterFields 里；前端把它们渲染成状态徽标 + 主卡底部的固定信息区。
   * 新增/编辑态为空数组；旧服务端可能缺省。
   */
  lifecycleFields?: FormFieldDefinition[] | null
  /** 模块允许复制（MODULES.IF_COPY） */
  ifCopy: boolean
  /** 模块级「明细导入」开关（MODULES.DETAIL_IMPORT_ENABLED，运行时读取） */
  detailImportEnabled?: boolean
  /** 全部明细表元数据与按表字段集（按 SORT_NO 排序） */
  detailTables?: FormDetailTable[]
  /** 模块纳入通用查询（MODULES.SEARCH_1/SEARCH_2） */
  searchMaster: boolean
  searchDetail: boolean
  /** 新增模式服务端默认值（单别/单号/日期等），edit 模式为空对象 */
  defaultValues: Record<string, string>
   /** 删除/批核/结案/附件操作权限（服务端 ModuleRights 下发，视图按位显隐） */
   canDelete: boolean
   canApprove: boolean
   canDeapprove: boolean
   canEndCase: boolean
   canUnEndCase: boolean
   canFileView: boolean
   canFileUpda: boolean
   canFileEdit: boolean
   canFileDele: boolean
   /** 新增/编辑用户权限 */
   canAddNew: boolean
   canEdit: boolean
   /** 帮助页地址已随迁移 321 退场（MODULES.HELP_URL 物理删除，浏览态不再有「帮助」按钮） */
   /** 字段设置权限（2302 字段维护 CanSetup）：为 true 时表单标签右键可进入字段设置页 */
   canSetup: boolean
   /** 版式设计权（FORM_DESIGN_TAG）：为 true 时表单标签右键出现【表单设计】；服务端写端点独立鉴权 */
   canFormDesign: boolean
   /**
    * 自定义按钮（服务端随定义下发的、当前用户已获授权的单据操作）。
    * 未授权的操作不会出现在这里——按钮是"不存在"，不是"禁用"；服务端对每次点击仍独立鉴权。
    */
   userActions?: DocumentActionMeta[] | null
   }

/** 模块权限（与 EOS.API ModuleRights 对应， 扩展后） */
export interface ModuleRights {
  canBrowse: boolean
  canViewCost: boolean
  canViewSecrecy: boolean
  canSetup: boolean
  deniedMasterFields: string[]
  deniedDetailFields: string[]
  canAddNew: boolean
  canEdit: boolean
  canDelete: boolean
  denyNewMasterFields: string[]
  denyNewDetailFields: string[]
  denyModiMasterFields: string[]
  denyModiDetailFields: string[]
  dataFilter: string
}
