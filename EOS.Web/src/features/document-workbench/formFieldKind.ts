import type { FormFieldDefinition } from './formDefinition'
import {
  isBooleanFieldType,
  isDateLikeFieldType,
  isLongTextFieldType,
  isNumericFieldType,
  normalizeFieldType,
} from '../../lib/fieldTypes'

/** 控件变体 */
export type FieldVariant = 'checkbox' | 'select' | 'date' | 'datetime' | 'decimal' | 'textarea' | 'text'

/**
 * 变体判定（按抽象类型 dataType + 版式行高，ADR-049）：
 * - BOOLEAN → checkbox；FORM_OPTIONS 非空 → select；
 * - DATE → date；DATETIME/TIME → datetime；
 * - INTEGER 与五个数值族/DECIMAL → decimal（文本框 + inputmode，失焦按 DISPLAY_FORMAT 格式化）；
 * - LONG_TEXT（或 REMARK 类）→ textarea；版式把行高定成 1 行时改用单行文本框；其余 → text。
 */
export function fieldVariant(field: FormFieldDefinition): FieldVariant {
  if (isBooleanFieldType(field.dataType)) return 'checkbox'
  if ((field.options?.length ?? 0) > 0) return 'select'
  if (isDateLikeFieldType(field.dataType)) {
    return normalizeFieldType(field.dataType) === 'DATE' ? 'date' : 'datetime'
  }
  if (isNumericFieldType(field.dataType)) return 'decimal'
  if (isLongTextField(field)) return field.rowSpan === 1 ? 'text' : 'textarea'
  return 'text'
}

/**
 * 长文本字段：抽象类型 LONG_TEXT（迁移已把 nvarchar(max)/text/ntext 归入此型），
 * 以及字段名以 REMARK 结尾的历史备注列。
 */
export function isLongTextField(field: Pick<FormFieldDefinition, 'key' | 'dataType'>): boolean {
  if (isLongTextFieldType(field.dataType)) return true
  const raw = (field.dataType ?? '').trim()
  // 历史物理类型小写 text（抽象代码固定大写 TEXT，借此区分）
  if (raw === 'text' || raw.toLowerCase() === 'ntext') return true
  return /REMARK$/i.test(field.key)
}

/**
 * 长文本字段整行独占并渲染为多行文本框（系统编辑页 REMARK 控件的整行布局）。
 *
 * **只在版式没说话时兜底**：`rowSpan` 有值说明版式里显式排过这个字段（定制过的表），
 * 那时列宽与行高以版式为准——否则设计者在画板上把备注摆成 1 段宽、1 行高，
 * 运行态却被"整行独占 + 多行文本"顶掉，画板上的调整等于没生效。
 */
export function isFullWidthField(field: FormFieldDefinition): boolean {
  if (field.rowSpan != null) return false
  return isLongTextField(field)
}
