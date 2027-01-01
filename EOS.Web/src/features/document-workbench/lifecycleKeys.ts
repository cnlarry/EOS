/**
 * 单据生命周期列的字段代号（前端唯一集中处）。
 *
 * 与服务端 `EOS.API/Data/WorkflowStates.cs` 的 `LifecycleColumns` 同源——那边是唯一真源，
 * 这里只是把这些代号集中放一处，避免各页面散写字面量后又各自漂移。
 * 四组语义：建立 / 修改 / 批核 / 结案，每组「经办人 + 时间」，批核与结案另有状态位。
 */
export const LIFECYCLE_KEYS = {
  createdBy: 'CREATED_BY',
  createdTime: 'CREATED_TIME',
  modifiedBy: 'MODIFIED_BY',
  modifiedTime: 'MODIFIED_TIME',
  approved: 'APPROVED',
  approvedBy: 'APPROVED_BY',
  approvedTime: 'APPROVED_TIME',
  finished: 'FINISHED',
  finishedBy: 'FINISHED_BY',
  finishedTime: 'FINISHED_TIME',
} as const

/** 四组的字段代号前缀（分组按前缀识别，不硬编码完整清单）。 */
export const LIFECYCLE_PREFIXES = {
  created: 'CREATED_',
  modified: 'MODIFIED_',
  approved: 'APPROVED_',
  finished: 'FINISHED_',
} as const

export interface LifecycleStatusDisplay {
  text: string
  on: boolean
}

/** 状态位取值判定：记录接口回传 boolean，兼容 0/1 与字符串形式。 */
function bitIsOn(value: unknown): boolean {
  return value === true || value === 1 || value === '1' || value === 'true'
}

/**
 * 生命周期状态位（APPROVED / FINISHED）的语义文案。
 *
 * 列表等「按值显示」的地方用它，而不是把布尔值泛化成「是 / 否」：
 * 批核状态读作「已批核 / 未批核」、结案状态读作「已结案 / 未结案」。
 * 非状态位字段返回 null，调用方回落到通用字段格式化。
 */
export function lifecycleStatusDisplay(fieldKey: string, value: unknown): LifecycleStatusDisplay | null {
  const key = (fieldKey ?? '').trim().toUpperCase()
  const on = bitIsOn(value)
  if (key === LIFECYCLE_KEYS.approved) return { text: on ? '已批核' : '未批核', on }
  if (key === LIFECYCLE_KEYS.finished) return { text: on ? '已结案' : '未结案', on }
  return null
}
