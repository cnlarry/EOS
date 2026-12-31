/**
 * 字段抽象类型目录（ADR-049）：FIELDS.F_TYPE 的 14 个系统抽象类型与判定口径。
 * 服务端唯一实现是 EOS.API/Data/FieldTypeCatalog.cs，两端逐条对齐。
 *
 * 同时识别历史物理类型名（nvarchar/decimal/int/bit…）与旧伪类型（String/Integer），
 * 过渡期旧快照、报表聚合列与测试夹具仍可能以物理名出现；新写入只接受 14 个抽象代码。
 */

export const FIELD_TYPES = [
  'TEXT', 'LONG_TEXT', 'INTEGER', 'DECIMAL', 'AMOUNT', 'PRICE', 'QTY', 'RATE', 'PERCENT',
  'DATE', 'DATETIME', 'TIME', 'BOOLEAN', 'GUID',
] as const

export type FieldType = (typeof FIELD_TYPES)[number]

export const FIELD_TYPE_LABELS: Record<FieldType, string> = {
  TEXT: '文本',
  LONG_TEXT: '长文本',
  INTEGER: '整数',
  DECIMAL: '小数',
  AMOUNT: '金额',
  PRICE: '单价',
  QTY: '数量',
  RATE: '比率',
  PERCENT: '百分比',
  DATE: '日期',
  DATETIME: '日期时间',
  TIME: '时间',
  BOOLEAN: '布尔',
  GUID: '唯一标识',
}

/** 数值语义族：类型本身承载语义，也是过渡期 numeric-context 的 fieldRoles 来源。 */
export const NUMERIC_FAMILY_TYPES = new Set<FieldType>(['AMOUNT', 'PRICE', 'QTY', 'RATE', 'PERCENT'])
export const NUMERIC_TYPES = new Set<FieldType>(['INTEGER', 'DECIMAL', 'AMOUNT', 'PRICE', 'QTY', 'RATE', 'PERCENT'])
export const DECIMAL_FAMILY_TYPES = new Set<FieldType>(['DECIMAL', 'AMOUNT', 'PRICE', 'QTY', 'RATE', 'PERCENT'])
export const TEXT_TYPES = new Set<FieldType>(['TEXT', 'LONG_TEXT'])
export const DATE_TIME_TYPES = new Set<FieldType>(['DATE', 'DATETIME', 'TIME'])

const ALIASES: Record<string, FieldType> = {
  text: 'TEXT',
  long_text: 'LONG_TEXT',
  integer: 'INTEGER',
  decimal: 'DECIMAL',
  amount: 'AMOUNT',
  price: 'PRICE',
  qty: 'QTY',
  rate: 'RATE',
  percent: 'PERCENT',
  date: 'DATE',
  datetime: 'DATETIME',
  time: 'TIME',
  boolean: 'BOOLEAN',
  guid: 'GUID',
  'nvarchar': 'TEXT',
  varchar: 'TEXT',
  nchar: 'TEXT',
  char: 'TEXT',
  sysname: 'TEXT',
  ntext: 'LONG_TEXT',
  int: 'INTEGER',
  bigint: 'INTEGER',
  smallint: 'INTEGER',
  tinyint: 'INTEGER',
  numeric: 'DECIMAL',
  float: 'DECIMAL',
  real: 'DECIMAL',
  double: 'DECIMAL',
  money: 'DECIMAL',
  smallmoney: 'DECIMAL',
  datetime2: 'DATETIME',
  smalldatetime: 'DATETIME',
  datetimeoffset: 'DATETIME',
  bit: 'BOOLEAN',
  uniqueidentifier: 'GUID',
  idcard: 'TEXT',
  url: 'TEXT',
  email: 'TEXT',
  phoneno: 'TEXT',
  zipcode: 'TEXT',
  string: 'TEXT',
  binary: 'TEXT',
  varbinary: 'TEXT',
  image: 'TEXT',
  xml: 'TEXT',
  timestamp: 'TEXT',
  rowversion: 'TEXT',
  sql_variant: 'TEXT',
  geometry: 'TEXT',
  geography: 'TEXT',
  hierarchyid: 'TEXT',
}

const PHYSICAL_AFFINITY: Record<FieldType, Set<string>> = {
  TEXT: new Set(['nvarchar', 'varchar', 'nchar', 'char', 'sysname', 'text', 'ntext']),
  LONG_TEXT: new Set(['nvarchar', 'varchar', 'text', 'ntext']),
  INTEGER: new Set(['int', 'bigint', 'smallint', 'tinyint']),
  DECIMAL: new Set(['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney']),
  AMOUNT: new Set(['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney']),
  PRICE: new Set(['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney']),
  QTY: new Set(['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney']),
  RATE: new Set(['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney']),
  PERCENT: new Set(['decimal', 'numeric', 'float', 'real', 'money', 'smallmoney']),
  DATE: new Set(['date']),
  DATETIME: new Set(['datetime', 'datetime2', 'smalldatetime', 'datetimeoffset']),
  TIME: new Set(['time']),
  BOOLEAN: new Set(['bit']),
  GUID: new Set(['uniqueidentifier']),
}

/** 类型归一：抽象代码与旧物理/伪类型统一成 14 个抽象代码之一；空/未知回退 TEXT。 */
export function normalizeFieldType(type?: string | null): FieldType {
  const key = (type ?? '').trim().toLowerCase()
  return ALIASES[key] ?? 'TEXT'
}

/** 结合旧语义族解析最终类型（旧快照里 decimal + numericRole='AMOUNT' 归到 AMOUNT）。 */
export function resolveFieldType(dataType?: string | null, numericRole?: string | null): FieldType {
  const normalized = normalizeFieldType(dataType)
  if (normalized === 'DECIMAL' && numericRole) {
    const role = numericRole.trim().toUpperCase()
    if (NUMERIC_FAMILY_TYPES.has(role as FieldType)) return role as FieldType
  }
  return normalized
}

export function isIntegerFieldType(type?: string | null): boolean {
  return normalizeFieldType(type) === 'INTEGER'
}

export function isNumericFieldType(type?: string | null, numericRole?: string | null): boolean {
  return NUMERIC_TYPES.has(resolveFieldType(type, numericRole))
}

export function isDecimalFamilyFieldType(type?: string | null): boolean {
  return DECIMAL_FAMILY_TYPES.has(normalizeFieldType(type))
}

export function isTextFieldType(type?: string | null): boolean {
  return TEXT_TYPES.has(normalizeFieldType(type))
}

export function isLongTextFieldType(type?: string | null): boolean {
  return normalizeFieldType(type) === 'LONG_TEXT'
}

export function isDateLikeFieldType(type?: string | null): boolean {
  return DATE_TIME_TYPES.has(normalizeFieldType(type))
}

export function isBooleanFieldType(type?: string | null): boolean {
  return normalizeFieldType(type) === 'BOOLEAN'
}

export function isGuidFieldType(type?: string | null): boolean {
  return normalizeFieldType(type) === 'GUID'
}

export function isPhysicalFloatType(physicalType?: string | null): boolean {
  const type = (physicalType ?? '').trim().toLowerCase()
  return type === 'float' || type === 'real'
}

export function isPhysicalDecimalOrNumeric(physicalType?: string | null): boolean {
  const type = (physicalType ?? '').trim().toLowerCase()
  return type === 'decimal' || type === 'numeric'
}

export function isAffinityCompatible(abstractType?: string | null, physicalType?: string | null): boolean {
  if (!physicalType?.trim()) return true
  const normalized = normalizeFieldType(abstractType)
  const allowed = PHYSICAL_AFFINITY[normalized]
  return allowed ? allowed.has(physicalType.trim().toLowerCase()) : true
}

/** 字段设置可编辑矩阵（ADR-049 D4）。 */
export function allowsRegexFieldType(type?: string | null): boolean {
  const t = normalizeFieldType(type)
  return t === 'TEXT' || t === 'LONG_TEXT' || t === 'INTEGER'
}

export function allowsOptionsFieldType(type?: string | null): boolean {
  const t = normalizeFieldType(type)
  return t === 'TEXT' || t === 'LONG_TEXT' || t === 'INTEGER'
}

export function allowsRangeFieldType(type?: string | null): boolean {
  const t = normalizeFieldType(type)
  return NUMERIC_TYPES.has(t) || t === 'DATE' || t === 'DATETIME'
}

export function allowsPlaceholderFieldType(type?: string | null): boolean {
  const t = normalizeFieldType(type)
  return t !== 'BOOLEAN' && t !== 'GUID'
}

export function allowsAutoIncrementFieldType(type?: string | null): boolean {
  return normalizeFieldType(type) === 'INTEGER'
}

/** 数值语义族（由抽象类型推导；非五个语义族返回 null）。 */
export function numericRoleForFieldType(type?: string | null): string | null {
  const normalized = normalizeFieldType(type)
  return NUMERIC_FAMILY_TYPES.has(normalized) ? normalized : null
}

/** 字段设置显示格式预设（按类型分组）。 */
export function fieldFormatPresets(type?: string | null): readonly string[] {
  const t = normalizeFieldType(type)
  if (t === 'DATE' || t === 'DATETIME' || t === 'TIME') {
    return ['yyyy-MM-dd', 'yyyy-MM-dd HH:mm', 'yyyy-MM-dd HH:mm:ss', 'HH:mm:ss']
  }
  if (t === 'AMOUNT') return ['#,##0.00', '#,##0.######', '0.00', '0.##', '0']
  if (t === 'QTY' || t === 'PRICE') return ['#,##0.####', '#,##0.00', '#,##0.######', '0.####', '0']
  if (t === 'PERCENT') return ["#,##0.##'%'", '#,##0.00', '#,##0.##', '0.##']
  if (NUMERIC_TYPES.has(t)) return ['#,##0.######', '#,##0.00', '#,##0.0000', '0.00', '0.0000', '0.##', '0']
  return []
}

/** 类型默认显示格式（与 NumericDisplay/fieldFormat 同口径，供字段设置提示）。 */
export function defaultFieldDisplayFormat(type?: string | null): string {
  switch (normalizeFieldType(type)) {
    case 'INTEGER': return '0（不分组）'
    case 'AMOUNT': return '#,##0.00（固定 2 位、分组）'
    case 'PRICE':
    case 'QTY': return '#,##0.####（最多 4 位、去尾零、分组）'
    case 'RATE':
    case 'DECIMAL': return '#,##0.######（最多 6 位、去尾零、分组）'
    case 'PERCENT': return "#,##0.##'%'（最多 2 位、去尾零，末尾 %）"
    default: return '原样显示'
  }
}
