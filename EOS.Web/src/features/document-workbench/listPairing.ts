import { isBooleanFieldType } from '../../lib/fieldTypes'

/**
 * 列表复合格合并（CELL_GROUP / CELL_ROLE）：
 * - 同组主字段（role=1）与从字段（role=2）在列表里合成一列，从字段不再单独成列；
 * - 只有主从都在当前可见字段集里才合并（任一侧被隐藏/无权时降级为独立列，不丢字段）；
 * - 没有主字段的孤儿从字段保持独立列。
 * 排序/筛选/导出/列偏好仍按主字段键（导出走 master 字段清单，各自一列）。
 */
export interface PairFieldShape {
  key: string
  label: string
  cellGroup?: string | null
  cellRole?: number
  cellTitle?: string | null
  dataType?: string
}

export interface FieldPair<T> {
  main: T
  companion: T | null
}

const groupKey = (field: PairFieldShape): string | null => {
  const group = field.cellGroup?.trim()
  return group ? group.toLowerCase() : null
}

export function pairFields<T extends PairFieldShape>(fields: T[]): FieldPair<T>[] {
  const mainByGroup = new Map<string, T>()
  const companionByGroup = new Map<string, T>()
  for (const field of fields) {
    const group = groupKey(field)
    if (!group) continue
    if (isBooleanFieldType(field.dataType)) continue
    if (field.cellRole === 1 && !mainByGroup.has(group)) mainByGroup.set(group, field)
    if (field.cellRole === 2 && !companionByGroup.has(group)) companionByGroup.set(group, field)
  }
  const result: FieldPair<T>[] = []
  const emitted = new Set<string>()
  for (const field of fields) {
    const group = groupKey(field)
    const role = field.cellRole ?? 0
    if (group && role === 2 && mainByGroup.has(group)) continue
    if (group && role === 1 && !emitted.has(group)) {
      emitted.add(group)
      const companion = companionByGroup.get(group) ?? null
      result.push(companion ? { main: field, companion } : { main: field, companion: null })
      continue
    }
    result.push({ main: field, companion: null })
  }
  return result
}

/** 合并列表头：主字段标签去掉末尾「编号/编码/代码/ID」后缀；去掉后为空则保留原标签。 */
export function pairHeaderLabel(mainLabel: string, companion: PairFieldShape | null, cellTitle?: string | null): string {
  if (cellTitle?.trim()) return cellTitle.trim()
  if (!companion) return mainLabel
  const stripped = mainLabel.replace(/\s*(编号|编码|代码|ID)\s*$/i, '').trim()
  return stripped || mainLabel
}

/** 合并列的两行文本：名称在上（主色）、编号在下（次要色）；同文本只留一行。 */
export function pairDisplayLines(nameText: string, codeText: string): { primary: string; secondary: string | null } {
  if (nameText && codeText && nameText !== codeText) return { primary: nameText, secondary: codeText }
  const single = nameText || codeText
  return { primary: single, secondary: null }
}
