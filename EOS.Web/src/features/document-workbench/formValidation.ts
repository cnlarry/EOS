import type { FormFieldDefinition } from './formDefinition'
import { canonicalizeDecimalValue } from './formEditorUtils'
import { fieldVariant } from './formFieldKind'
import { dateTextTimestamp, isParseableDateText } from './dateTimeValue'
import {
  isBooleanFieldType,
  isDecimalFamilyFieldType,
  isGuidFieldType,
  isIntegerFieldType,
  isPhysicalFloatType,
  isTextFieldType,
  numericRoleForFieldType,
} from '../../lib/fieldTypes'

export type FieldErrors = Record<string, string>

/**
 * 字段校验判定码：
 * 与服务端 RecordPayloadValidator 的结论一一对应，两端由同一份
 * `EOS.API.Tests/form-validation-parity.json` 一致性比对锁定——任一端修改规则必须先改 fixture。
 */
export type FieldVerdictCode =
  | 'ok'
  | 'VALUE_TOO_LONG'
  | 'REQUIRED_FIELD_MISSING'
  | 'REGEX_MISMATCH'
  | 'INVALID_VALUE'
  | 'SCALE_EXCEEDED'
  | 'PRECISION_EXCEEDED'
  | 'RANGE_VIOLATION'
  | 'INVALID_OPTION'

/** 判定码 → 展示文案（与服务端 FieldError.Message 文本保持一致） */
export const VERDICT_MESSAGES: Record<Exclude<FieldVerdictCode, 'ok'>, string> = {
  VALUE_TOO_LONG: '内容长度超出限制（最多 {max} 字符）。',
  REQUIRED_FIELD_MISSING: '该字段不能为空。',
  REGEX_MISMATCH: '内容不符合格式要求。',
  INVALID_VALUE: '数值格式不正确。',
  SCALE_EXCEEDED: '小数位超出精度。',
  PRECISION_EXCEEDED: '数值超出精度范围。',
  // 区间越界与自定义提示文案由 verdict.message 直接给出
  RANGE_VIOLATION: '',
  INVALID_OPTION: '内容不在下拉选项范围内。',
}

export interface FieldVerdict {
  code: FieldVerdictCode
  /** 规范化后的提交值（trim 契约 / 数值规范化）；错误时为原输入 */
  value: string
  messageArgs?: Record<string, number>
  /** 覆盖默认文案（自定义必填/正则提示、区间越界）；为空则按判定码取 VERDICT_MESSAGES */
  message?: string
}

/**
 * 数值精度上下文（`GET /document-workbench/{moduleId}/numeric-context`，ADR-037）。
 *
 * 金额的小数位跟**币别**、数量的小数位跟**单位**，而不是跟存储类型的 scale。
 * 这份数据单独下发而不塞进 form-definition，是为了不惊动定义快照。
 */
export interface NumericContext {
  currencyDecimals: Record<string, number>
  currencyRounding: Record<string, string>
  unitDecimals: Record<string, number>
  /** 本模块主子表的字段语义族：F_ID → AMOUNT/QTY/PRICE/RATE/PERCENT */
  fieldRoles: Record<string, string>
}

/** 单次判定的业务精度：金额取单据币别，数量取该行单位。 */
interface NumericLimit {
  role: string
  decimals: number
}

function resolveLimit(
  field: FormFieldDefinition,
  context: NumericContext | undefined,
  amountDecimals: number | undefined,
  quantityDecimals: number | undefined,
): NumericLimit | null {
  const role = context?.fieldRoles[field.key.toUpperCase()]
    ?? field.numericRole
    ?? numericRoleForFieldType(field.dataType)
    ?? undefined
  if (!role) return null
  if (role === 'AMOUNT' && amountDecimals != null) return { role, decimals: amountDecimals }
  if (role === 'QTY' && quantityDecimals != null) return { role, decimals: quantityDecimals }
  return null
}

/**
 * 单字段判定（纯函数）：镜像服务端 ValidateSubmitted + CheckRequiredAndRegex 管线。
 * - trim 契约：校验与产出值均基于 trim 后文本；
 * - 空串等价 null：跳过长度/正则，必填报 REQUIRED_FIELD_MISSING；
 * - decimal 变体：canonicalize 后必须可解析，且受 precision/scale 拒绝式约束；
 * - date/datetime 变体：必须可解析为 yyyy-MM-dd[THH:mm[:ss]]；
 * - bit：任意值合法（true/1/是 → '1'，否则 '0'），无必填语义。
 */
export function evaluateField(
  field: FormFieldDefinition,
  rawInput: string | undefined,
  limit?: NumericLimit | null,
): FieldVerdict {
  const raw = rawInput ?? ''
  const trimmed = raw.trim()
  const isBoolean = isBooleanFieldType(field.dataType) || fieldVariant(field) === 'checkbox'
  if (isBoolean) {
    return { code: 'ok', value: trimmed === '1' || trimmed.toLowerCase() === 'true' || trimmed === '是' ? '1' : '0' }
  }
  if (trimmed === '') {
    // 空串等价 null：长度/正则不适用；必填在此拦截（与服务端转换后 null 一致）
    if (field.isRequired) return { code: 'REQUIRED_FIELD_MISSING', value: trimmed, message: customText(field.verifyMessage) }
    return { code: 'ok', value: '' }
  }
  if (field.maxLength != null && isTextFieldType(field.dataType) && trimmed.length > field.maxLength) {
    return { code: 'VALUE_TOO_LONG', value: trimmed, messageArgs: { max: field.maxLength } }
  }
  if ((field.options?.length ?? 0) > 0 && !field.options.some(option => option.value === trimmed)) {
    return { code: 'INVALID_OPTION', value: trimmed }
  }
  const variant = fieldVariant(field)
  let value = trimmed
  if (variant === 'decimal') {
    value = canonicalizeDecimalValue(trimmed)
    if (!Number.isFinite(Number(value))) return { code: 'INVALID_VALUE', value: trimmed }
    // 整数字段：canonicalize 后必须仍是纯整数（服务端按物理整数类型域拒绝小数/超界）
    if (isIntegerFieldType(field.dataType)) {
      if (!/^-?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
        return { code: 'INVALID_VALUE', value: trimmed }
      }
    }
    // 精度/小数位按抽象类型决定是否启用、物理类型决定是否有精度语义（float/real 无精度）；
    // 业务精度优先（ADR-037）：金额按币别、数量按单位，拿不到业务精度时回落到存储 scale。
    const effectiveScale = limit?.decimals ?? field.scale
    const physical = field.physicalDataType ?? field.dataType
    const scaled = isDecimalFamilyFieldType(field.dataType) && effectiveScale != null && !isPhysicalFloatType(physical)
    if (scaled) {
      const [, fraction = ''] = value.split('.')
      if (fraction.length > effectiveScale) return { code: 'SCALE_EXCEEDED', value: trimmed, messageArgs: { scale: effectiveScale } }
      if (field.precision != null) {
        const integerLimit = Math.pow(10, field.precision - effectiveScale)
        if (Math.abs(Number(value)) >= integerLimit) {
          return { code: 'PRECISION_EXCEEDED', value: trimmed, messageArgs: { integerDigits: Math.max(0, field.precision - effectiveScale) } }
        }
      }
    }
  } else if (variant === 'date' || variant === 'datetime') {
    if (!isParseableDateText(trimmed)) return { code: 'INVALID_VALUE', value: trimmed }
  } else if (isGuidFieldType(field.dataType)) {
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(trimmed)) {
      return { code: 'INVALID_VALUE', value: trimmed }
    }
  }
  const rangeMessage = rangeViolation(field, variant, value)
  if (rangeMessage) return { code: 'RANGE_VIOLATION', value: trimmed, message: rangeMessage }
  if (field.regex) {
    try {
      if (!new RegExp(field.regex).test(value)) return { code: 'REGEX_MISMATCH', value, message: customText(field.regexMessage) }
    } catch {
      // 忽略非法正则（服务端仍会校验），避免前端崩溃
    }
  }
  return { code: 'ok', value }
}

/** 自定义提示文案：空串/纯空白视为未配置，回落到默认文案。 */
function customText(text?: string | null): string | undefined {
  const trimmed = (text ?? '').trim()
  return trimmed ? trimmed : undefined
}

/**
 * 区间校验（FIELDS.MIN_VALUE / MAX_VALUE）：数值按规范化十进制比较，日期按共享解析器比较；
 * 解析不了的边界视为未配置（由字段维护保存阶段拦下），提示语引用配置原文。
 */
function rangeViolation(field: FormFieldDefinition, variant: ReturnType<typeof fieldVariant>, value: string): string | null {
  if (!field.minValue && !field.maxValue) return null
  if (variant === 'decimal') {
    const numeric = Number(canonicalizeDecimalValue(value))
    if (!Number.isFinite(numeric)) return null
    const min = numericBound(field.minValue)
    if (min != null && numeric < min) return `不得小于 ${field.minValue!.trim()}。`
    const max = numericBound(field.maxValue)
    if (max != null && numeric > max) return `不得大于 ${field.maxValue!.trim()}。`
    return null
  }
  if (variant === 'date' || variant === 'datetime') {
    const moment = dateTextTimestamp(value)
    if (moment == null) return null
    const min = field.minValue ? dateTextTimestamp(field.minValue) : null
    if (min != null && moment < min) return `不得早于 ${field.minValue!.trim()}。`
    const max = field.maxValue ? dateTextTimestamp(field.maxValue) : null
    if (max != null && moment > max) return `不得晚于 ${field.maxValue!.trim()}。`
  }
  return null
}

function numericBound(raw?: string | null): number | null {
  const text = (raw ?? '').trim()
  if (!text) return null
  const numeric = Number(canonicalizeDecimalValue(text))
  return Number.isFinite(numeric) ? numeric : null
}

function verdictMessage(verdict: FieldVerdict): string {
  if (verdict.code === 'ok') return ''
  if (verdict.message) return verdict.message
  const template = VERDICT_MESSAGES[verdict.code]
  if (verdict.code === 'VALUE_TOO_LONG') return template.replace('{max}', String(verdict.messageArgs?.max ?? ''))
  if (verdict.code === 'SCALE_EXCEEDED') return template.replace('{scale}', String(verdict.messageArgs?.scale ?? ''))
  if (verdict.code === 'PRECISION_EXCEEDED') return template.replace('{integerDigits}', String(verdict.messageArgs?.integerDigits ?? ''))
  return template
}

/** 判定结果 → 展示文案（页面与一致性比对共用；自定义提示与区间越界走 verdict.message）。 */
export function describeVerdict(verdict: FieldVerdict): string {
  return verdictMessage(verdict)
}

/** 校验作用域：数值精度上下文 + 本单金额精度（按单据币别解出）。 */
export interface ValidationScope {
  context?: NumericContext
  amountDecimals?: number
}

function validateFields(
  fields: FormFieldDefinition[],
  values: Record<string, string>,
  scope?: ValidationScope,
  quantityDecimals?: number,
): FieldErrors {
  const errors: FieldErrors = {}
  for (const field of fields) {
    if (!field.isVisible || field.isReadonly || field.serverFilled) continue
    const limit = resolveLimit(field, scope?.context, scope?.amountDecimals, quantityDecimals)
    const verdict = evaluateField(field, values[field.key], limit)
    if (verdict.code !== 'ok') errors[field.key] = verdictMessage(verdict)
  }
  return errors
}

export function validateField(
  field: FormFieldDefinition,
  value: string,
  scope?: ValidationScope,
  quantityDecimals?: number,
): string | null {
  if (field.isReadonly || field.serverFilled) return null
  return validateFields([field], { [field.key]: value }, scope, quantityDecimals)[field.key] ?? null
}

export function validateMasterFields(
  fields: FormFieldDefinition[],
  values: Record<string, string>,
  scope?: ValidationScope,
): FieldErrors {
  return validateFields(fields, values, scope)
}

/**
 * 明细行校验：数量精度逐行按 `UNIT_ID` 取——同一张单里"个"和"千克"可以并存，
 * 用同一个常数会把其中一种判错。
 *
 * 重复行口径：同一明细表内**全部可见且用户可写**的字段值相同即重复
 * （虚拟/只读/服务端填充/隐藏列不参与；完全空白或仅含默认值的新行不参与；
 * 数值按规范化值比较、布尔假值等于空值）；错误定位到后一行首个可写字段。
 * 完全空白的新行既不校验也不参与重复判断（与保存提交时过滤空白新行的口径一致）。
 */
function isWritableDetailField(field: FormFieldDefinition): boolean {
  return field.isVisible && !field.isReadonly && !field.serverFilled && !field.displayOnly && !field.isVirtual
}

function normalizeDetailDupValue(field: FormFieldDefinition, raw: string | undefined): string {
  const text = (raw ?? '').trim()
  if (isBooleanFieldType(field.dataType) || (field.dataType ?? '').toLowerCase().includes('bit')) {
    return text === '1' || text.toLowerCase() === 'true' || text === '是' ? '1' : ''
  }
  if (fieldVariant(field) === 'decimal') {
    if (text === '') return ''
    const canonical = canonicalizeDecimalValue(text)
    return Number.isFinite(Number(canonical)) ? canonical : text
  }
  if (fieldVariant(field) === 'date' || fieldVariant(field) === 'datetime') return text
  return text
}

function isDefaultOnlyDetailRow(fields: FormFieldDefinition[], row: Record<string, string>): boolean {
  for (const field of fields) {
    const value = normalizeDetailDupValue(field, row[field.key])
    if (value === '') continue
    const defaultValue = normalizeDetailDupValue(field, field.defaultValue ?? undefined)
    if (defaultValue !== '' && value === defaultValue) continue
    // 布尔假值等于空值；数值 0 是有效值不是空值
    return false
  }
  return true
}

export function validateDetailRows(
  fields: FormFieldDefinition[],
  rows: Record<string, string>[],
  _dfVerify = '',
  scope?: ValidationScope,
): FieldErrors[] {
  const writable = fields.filter(isWritableDetailField)
  const skipRow = rows.map(row => isDefaultOnlyDetailRow(writable, row))
  const result = rows.map((row, index) => {
    if (skipRow[index]) return {}
    const unitId = (row.UNIT_ID ?? row.unit_id ?? '').trim().toUpperCase()
    const quantityDecimals = scope?.context && unitId ? scope.context.unitDecimals[unitId] : undefined
    return validateFields(fields, row, scope, quantityDecimals)
  })
  if (writable.length === 0) return result
  const seen = new Map<string, number>()
  rows.forEach((row, index) => {
    if (skipRow[index]) return
    const key = writable.map(field => normalizeDetailDupValue(field, row[field.key])).join('\u0001')
    const first = seen.get(key)
    if (first === undefined) seen.set(key, index)
    else if (!result[index][writable[0].key]) result[index][writable[0].key] = '明细表资料重复。'
  })
  return result
}
