import { ApiError } from '../../types/api'
import { describeApiError } from '../../lib/errors'
import { fieldVariant } from './formFieldKind'
import type { FormDefinition, FormFieldDefinition } from './formDefinition'
import { createId } from '../../lib/uuid'
import { isBooleanFieldType } from '../../lib/fieldTypes'

/**
 * 一张明细表的提交内容（按 tableId 对应 MODULE_DETAIL_TABLES）。
 * 省略该表即不触碰该表明细；传空 rows 数组表示清空该表明细。
 */
export interface DetailTableSaveRequest {
  tableId: string
  rows: Record<string, string>[]
  /**
   * 明细各行**原有的项次**（按行下标对齐 rows；新行给 null）。
   * 项次是明细行的身份（下游单据按"单号 + 项次"引用明细），回传既有项次后，
   * 删行/调序不会让其余行被服务端重编号。
   */
  serials?: (string | null)[]
  /** 明细行同上，按行下标对齐 rows；无来源的行给 null */
  chooserSources?: (Record<string, number> | null)[]
}

/** 统一表单保存载荷（主表 values + 按明细表分区的 detailTables，edit 时带 original 并发快照；强制幂等键） */
export interface SaveRecordRequest {
  values: Record<string, string>
  /**
   * 明细表分区。**可省略**——"没提交明细"与"提交了空明细"在服务端是两条路：
   * 前者是"不碰明细"，后者是"把该表明细清空"，而要求明细的明细表（`MODULE_DETAIL_TABLES.DETAIL_NO_SAVE=1`）
   * 只拒绝后者（`DETAIL_REQUIRED`「该模块无明细资料不可保存」）。新增且明细为空时省略，
   * 才不会把"建单"这一步堵死（月结单的明细本就由「生成快照」生成）。
   */
  detailTables?: DetailTableSaveRequest[]
  original?: Record<string, string>
  idempotencyKey?: string
  /** 本次提交里用户在界面上选过的来源（字段键 → 来源序号）；未重选的字段不下发 */
  chooserSources?: Record<string, number>
}

/**
 * 明细行内携带「本行选过的来源」的隐藏键：只驻留前端行对象，保存时汇总成
 * detailChooserSources 单独下发；提交载荷按字段定义逐键取值，因此不会进 details。
 */
export const DETAIL_CHOOSER_SOURCE_KEY = '__chooserSources'

/** 读出明细行的「字段 → 来源序号」；无记录或非法时返回 null。 */
export function readDetailChooserSources(row: Record<string, string>): Record<string, number> | null {
  const raw = row[DETAIL_CHOOSER_SOURCE_KEY]
  if (!raw) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const entries = Object.entries(parsed as Record<string, unknown>)
      .filter(([, value]) => typeof value === 'number' && Number.isFinite(value)) as [string, number][]
    return entries.length > 0 ? Object.fromEntries(entries) : null
  } catch {
    return null
  }
}

/** 记录明细行某字段选用的来源（同一行重复选择时后者覆盖）。 */
export function withDetailChooserSource(
  row: Record<string, string>,
  fieldKey: string,
  serialNo: number | null | undefined,
): Record<string, string> {
  if (serialNo == null) return row
  const merged = { ...(readDetailChooserSources(row) ?? {}), [fieldKey]: serialNo }
  return { ...row, [DETAIL_CHOOSER_SOURCE_KEY]: JSON.stringify(merged) }
}

/** 保存/批核/结案响应 */
export interface RecordSaveResponse {
  key: string[]
  flowStarted?: boolean
  warnings?: { code: string; message: string }[]
}

/** 幂等键生成：一次用户操作意图一个键，成功后换新键 */
export function newIdempotencyKey(): string {
  return createId()
}

/** 读取返回的一张明细表的行集（tableId 对应 MODULE_DETAIL_TABLES.T_ID） */
export interface RecordDetailTableBundle {
  tableId: string
  rows: Record<string, unknown>[]
}

export interface RecordBundle {
  master: Record<string, unknown>
  detailTables: RecordDetailTableBundle[]
  /** 在途流程状态（服务端 FlowState 投影）：None/InProgress/Completed/Withdrawn */
  flowState?: 'None' | 'InProgress' | 'Completed' | 'Withdrawn'
}

/** 取读取结果里某张明细表的行（缺省首表）；表不存在时返回空数组。 */
export function detailTableRows(bundle: RecordBundle, tableId?: string | null): Record<string, unknown>[] {
  const tables = bundle.detailTables ?? []
  if (tableId) {
    const match = tables.find(table => table.tableId.toLowerCase() === tableId.toLowerCase())
    return match?.rows ?? []
  }
  return tables[0]?.rows ?? []
}

/** 明细网格行：__id 为表格行键，__index 映射 detailRows 原始行号 */
export interface DetailGridRow {
  __id: string
  __index: number
  [key: string]: unknown
}

export function buildKey(form: FormDefinition, values: Record<string, string>): string[] {
  return form.masterPkOrder.map(column => values[column] ?? '')
}

/** 常见单别/类别类主键列：这些列是「单据类别」而非单据编号，面包屑单号应跳过。 */
const DOC_NO_SKIP_PATTERN = /TYPE|KIND|CLASS|GRADE|_ID$|_IDX|_NO_FIELDS|SERIAL_NO/i

/**
 * 从主键值中提取单据编号用于面包屑：
 * 跳过单别/类别类列（如 单别/单据类别），取剩余主键值（通常即单号）；
 * 若主键全为类别列则回退为主键值组合；无任何主键值返回 null（如新增未生成单号）。
 */
export function extractDocNo(form: FormDefinition, values: Record<string, string>): string | null {
  const nonCategory = form.masterPkOrder
    .map(column => ({ column, value: values[column] ?? '' }))
    .filter(item => item.value && !DOC_NO_SKIP_PATTERN.test(item.column))
  if (nonCategory.length > 0) return nonCategory.map(item => item.value).join('-')
  const any = form.masterPkOrder.map(column => values[column] ?? '').filter(Boolean)
  return any.length > 0 ? any.join('-') : null
}

export function emptyValue(field: FormFieldDefinition): string {
  if (field.defaultValue != null) return field.defaultValue
  if (isBooleanFieldType(field.dataType)) return '0'
  return ''
}

/**
 * 明细编辑控件的可用最小列宽。DISPLAY_LENGTH 是只读列表展示宽度（往往只有几十像素），
 * 编辑态直接套用会把输入控件压到无法操作；此处按控件变体给列宽下限，
 * 并配合 `minWidthFloor` 让拖拽/历史宽度也不能低于该下限。
 */
export function detailControlMinWidth(field: FormFieldDefinition): number {
  const variant = fieldVariant(field)
  if (variant === 'checkbox') return 56
  if (variant === 'select') return 104
  if (variant === 'date' || variant === 'datetime') return 132
  const hasChooser = field.choosers.some(source => source.active && source.table)
  return hasChooser ? 168 : 110
}

/**
 * 数值输入规范化：
 * 全角数字/句点转半角、去除千分位逗号，可解析时输出不变文化的普通数字串；
 * 不可解析（含货币符号等）原样返回，交由校验报错。
 */
/**
 * 数值输入规范化（ADR-037 决定八）。
 *
 * 目标：同一串输入在任何 locale 下都得到**唯一**解释，不按当前 locale 猜。
 *
 * 规则（确定性，与 locale 无关）：
 * 1. 同时出现 `.` 和 `,` → 最后出现的那个是小数点，另一个是千分位；
 * 2. 只有 `,`：多次出现或后跟 3 位 → 千分位；否则（1~2 位）当小数点，`1,5` → `1.5`；
 * 3. 只有 `.`：多次出现 → 千分位（德语 `1.234.567`）；单次 → 小数点。
 *
 * 第 3 条对 `1.234` 是有歧义的（英语 1.234、德语 1234），统一按小数点解释——
 * 与接口、数据库、后端 `InvariantCulture` 的口径一致。按 locale 猜会让同一串
 * 输入在不同人的机器上存成不同值，那比"德语区用户要改用点号"更糟。
 */
export function canonicalizeDecimalValue(raw: string): string {
  let text = (raw ?? '').trim()
  if (!text) return ''
  text = text
    .replace(/[０-９]/g, character => String.fromCharCode(character.charCodeAt(0) - 0xFEE0))
    .replace(/．/g, '.')
    .replace(/，/g, ',')
    // 全角/长音变体减号归一到 ASCII，否则负号会被当成普通字符丢掉
    .replace(/[－﹣−ー]/g, '-')
  if (/^%/.test(text) || text.endsWith('%')) return text

  const negative = text.startsWith('-')
  const body = negative ? text.slice(1) : text.replace(/^\+/, '')
  const dot = body.lastIndexOf('.')
  const comma = body.lastIndexOf(',')

  let decimalMark = ''
  if (dot >= 0 && comma >= 0) {
    decimalMark = dot > comma ? '.' : ','
  } else if (comma >= 0) {
    const parts = body.split(',')
    const groupLike = parts.length > 2 || (parts.length === 2 && parts[1].length === 3)
    decimalMark = groupLike ? '' : ','
  } else if (dot >= 0) {
    decimalMark = body.split('.').length > 2 ? '' : '.'
  }

  const normalized = decimalMark === ','
    ? body.replace(/\./g, '').replace(',', '.')
    : decimalMark === '.'
      // 点是小数点：只去掉千分位逗号，保留点
      ? body.replace(/,/g, '')
      : body.replace(/[.,]/g, '')

  const numeric = Number((negative ? '-' : '') + normalized)
  return Number.isFinite(numeric) ? String(numeric) : text
}

/**
 * 只读可见字段随保存提交（与服务端规则一致）：ONLY_CHOOSE 带选择器字段（CURR_ID/TAX_ID）
 * 与只读必填联动字段（如 CURR_RATE，由币别带出）必须提交，否则服务端必填校验失败；
 * displayOnly/serverFilled/虚拟字段仍不提交（服务端维护）。
 *
 * 主键例外：主档编号是记录的身份，服务端在编辑态把它标成只读、并拒收与记录键不同的值。
 * 它不进提交体（也就不用进并发快照）——"只读但必填"那条口子是给联动列留的，不是给身份键留的。
 */
/** 明细行内由用户直接键入/粘贴的字段口径：可见、非只读、非服务端填充、非纯展示、非虚拟。 */
export function isUserWritableField(field: FormFieldDefinition): boolean {
  return field.isVisible && !field.isReadonly && !field.serverFilled && !field.displayOnly && !field.isVirtual
}

export function writableFields(fields: FormFieldDefinition[]): FormFieldDefinition[] {
  return fields.filter(field => field.isVisible && !field.serverFilled && !field.isVirtual && !field.displayOnly
    && (!field.isReadonly
      || (!field.isPrimaryKey && (field.isRequired || field.choosers.some(source => source.active && source.table)))))
}

/** 统一选择器标题：字段标签 + 数据源描述（多选后缀由 UnifiedChooser 内部追加） */
export function chooserTitle(field: FormFieldDefinition): string {
  const source = field.choosers.find(item => item.active && item.table)
  return `${field.label}${source?.description ? `（${source.description}）` : ''}`
}

/** 回填映射条目。 */
export interface ChooserReturnItem {
  target: string
  column: string
}

/**
 * 解析 RETURN_ITEMS JSON；空/非法返回空数组（不抛错）。
 * 键名大小写不敏感：契约是 `target`/`column`，但库内存在历史写成 `Target`/`Column` 的存量行，
 * 只认小写会把整条映射静默读成空——选择器照常弹出、选完却什么都不回填，且不报任何错。
 */
export function parseReturnItems(raw: string | null | undefined): ChooserReturnItem[] {
  if (!raw) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const items: ChooserReturnItem[] = []
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue
      const byLowerKey = new Map<string, unknown>()
      for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
        byLowerKey.set(key.toLowerCase(), value)
      }
      const target = byLowerKey.get('target')
      const column = byLowerKey.get('column')
      if (typeof target !== 'string' || typeof column !== 'string') continue
      items.push({ target, column })
    }
    return items
  } catch {
    return []
  }
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return '该模块未启用统一表单编辑（含存盘后业务逻辑的模块暂不开放，或不在白名单内）。'
  return describeApiError(error, '无法加载表单定义。')
}

export function summarizeFieldErrors(master: Record<string, string>, details: Record<string, string>[]): string {
  const messages = [...Object.values(master), ...details.flatMap(row => Object.values(row))]
  return messages.slice(0, 3).join('；')
}
