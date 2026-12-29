import { useState, type CSSProperties } from 'react'
import type { FormDefinition } from './formDefinition'
import { formatFieldValue } from './fieldFormat'
import { buildLifecycleGroups, type LifecycleFieldLike, type LifecycleGroup } from './lifecycleGroups'
import { LIFECYCLE_KEYS, LIFECYCLE_PREFIXES } from './lifecycleKeys'

/**
 * 单据生命周期信息在浏览态的两种呈现：
 *
 * - `LifecycleStatusBar`：工具栏右侧的状态徽标（批核 / 结案），始终可见；
 * - `LifecycleInfoBlock`：主表单卡底部的固定信息区，按 建立 / 修改 / 批核 / 结案 等分排列。
 *
 * 两者都只消费 `FormDefinition.lifecycleFields`（浏览态才有值），不读版式行；
 * 没有结案能力的模块（`hasFinishCapability = false`）只出批核状态、底部三组。
 */
export interface LifecycleHistoryEntry {
  kind: string
  occurredAt: string | null
  action: string | null
  actor: string | null
  summary: string | null
  success: boolean
  errorCode: string | null
}

export interface LifecycleDisplayProps {
  form: FormDefinition
  master?: Record<string, unknown> | null
  flowInProgress?: boolean
  /** 状态徽标悬停历史：由页面在首次悬停时按需拉取 */
  history?: LifecycleHistoryEntry[] | null
  historyLoading?: boolean
  onHistoryOpen?: () => void
}

const HISTORY_ACTION_LABELS: Record<string, string> = {
  INSERT: '新增',
  UPDATE: '修改',
  DELETE: '删除',
  APPROVE: '批核',
  DEAPPROVE: '解批',
  ENDCASE: '结案',
  UNENDCASE: '取消结案',
  ACTION_CONFIRM: '确认操作',
  CREATE: '新增',
  SAVE: '保存',
}

function historyActionLabel(entry: LifecycleHistoryEntry): string {
  const action = (entry.action ?? '').trim()
  if (!action) return entry.kind === 'approval' ? '审批' : '操作'
  return HISTORY_ACTION_LABELS[action.toUpperCase()] ?? action
}

/** 能力判定与 `formToolbar` 的结案按钮显隐同源；`hasFinishCapability` 缺省时向字段/记录值回退。 */
export function lifecycleCapabilities(
  form: FormDefinition,
  master?: Record<string, unknown> | null,
): { hasApprove: boolean; hasFinish: boolean } {
  const fields = form.lifecycleFields ?? []
  const hasApprove = form.hasApproveCapability === false
    ? false
    : (form.hasApproveCapability ?? (form.hasWorkflow || form.hasStatelessApprove))
      || fields.some(field => field.key.toUpperCase().startsWith(LIFECYCLE_PREFIXES.approved))
  const hasFinish = form.hasFinishCapability === false
    ? false
    : form.hasFinishCapability
      ?? (fields.some(field => field.key.toUpperCase().startsWith(LIFECYCLE_PREFIXES.finished))
        || master?.[LIFECYCLE_KEYS.finished] !== undefined)
  return { hasApprove, hasFinish }
}

function textOf(value: unknown): string {
  return value === null || value === undefined ? '' : String(value)
}

function formatLifecycleDate(
  field: LifecycleFieldLike,
  value: unknown,
): { text: string; full: string; raw: string } {
  const full = formatFieldValue(value, field.dataType, field.displayFormat ?? null)
  // 固定区显示到分钟（秒只在 title 里保留）：生命周期时间是追溯信息，秒级噪声没有阅读价值。
  const text = full.replace(/(\d{1,2}:\d{2}):\d{2}$/, '$1')
  return { text, full, raw: typeof value === 'string' ? value : '' }
}

function personOf(group: LifecycleGroup<LifecycleFieldLike> | undefined, master: Record<string, unknown>): string {
  return group?.person ? textOf(master[group.person.key]) : ''
}

function dateOf(group: LifecycleGroup<LifecycleFieldLike> | undefined, master: Record<string, unknown>): string {
  return group?.date ? formatLifecycleDate(group.date, master[group.date.key]).text : ''
}

function statusTitle(text: string, person: string, date: string): string {
  return [text, person, date].filter(value => value.length > 0).join(' · ')
}

/**
 * 工具栏右侧状态：批核 / 结案各一枚徽标。
 * 无结案能力时只渲染批核；记录尚未到达时不猜状态（避免先显示"未批核"再翻成"已批核"）。
 */
export function LifecycleStatusBar({ form, master, flowInProgress = false, history = null, historyLoading = false, onHistoryOpen }: LifecycleDisplayProps) {
  const [historyOpen, setHistoryOpen] = useState(false)
  if (!master) return null
  const { hasApprove, hasFinish } = lifecycleCapabilities(form, master)
  const showApprove = hasApprove && master[LIFECYCLE_KEYS.approved] !== undefined
  const showFinish = hasFinish && master[LIFECYCLE_KEYS.finished] !== undefined
  if (!showApprove && !showFinish) return null

  const groups = buildLifecycleGroups(form.lifecycleFields ?? [])
  const approveGroup = groups.find(group => group.key === 'approve')
  const closeGroup = groups.find(group => group.key === 'close')
  const confirmed = master[LIFECYCLE_KEYS.approved] === true
  const finished = master[LIFECYCLE_KEYS.finished] === true

  const approveText = flowInProgress ? '审批中' : confirmed ? '已批核' : '未批核'
  const approveClass = flowInProgress
    ? 'bg-warning-lt text-warning'
    : confirmed ? 'bg-success-lt text-success' : 'bg-secondary-lt text-secondary'
  const approveTitle = statusTitle(
    approveText,
    personOf(approveGroup, master),
    dateOf(approveGroup, master),
  )

  const finishText = finished ? '已结案' : '未结案'
  const finishClass = finished ? 'bg-azure-lt text-azure' : 'bg-secondary-lt text-secondary'
  const finishTitle = statusTitle(
    finishText,
    personOf(closeGroup, master),
    dateOf(closeGroup, master),
  )

  const openHistory = () => {
    setHistoryOpen(true)
    onHistoryOpen?.()
  }

  return (
    <div
      className="erp-doc-status"
      role="status"
      aria-label="单据状态"
      tabIndex={0}
      onMouseEnter={openHistory}
      onMouseLeave={() => setHistoryOpen(false)}
      onFocus={openHistory}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHistoryOpen(false)
      }}
    >
      {showApprove ? (
        <span className={`badge erp-doc-status-badge ${approveClass}`} title={approveTitle}>
          <span className="erp-doc-status-dot" aria-hidden="true" />
          {approveText}
        </span>
      ) : null}
      {showFinish ? (
        <span className={`badge erp-doc-status-badge ${finishClass}`} title={finishTitle}>
          <span className="erp-doc-status-dot" aria-hidden="true" />
          {finishText}
        </span>
      ) : null}
      {historyOpen ? (
        <div className="erp-doc-history-popover" role="note" aria-label="单据历史" onClick={event => event.stopPropagation()}>
          <div className="erp-doc-history-title">单据历史</div>
          {historyLoading && !history?.length ? <div className="erp-doc-history-empty">正在加载…</div> : null}
          {!historyLoading && history && history.length === 0 ? <div className="erp-doc-history-empty">暂无历史记录。</div> : null}
          {history && history.length > 0 ? (
            <ol className="erp-doc-history-list">
              {history.map((entry, index) => (
                <li key={`${entry.occurredAt ?? ''}-${entry.action ?? ''}-${index}`} className={`erp-doc-history-item${entry.success ? '' : ' is-failed'}`}>
                  <div className="erp-doc-history-head">
                    <span className="erp-doc-history-action">{historyActionLabel(entry)}</span>
                    <span className="erp-doc-history-time">{entry.occurredAt ?? ''}</span>
                  </div>
                  <div className="erp-doc-history-meta">
                    {entry.actor ? <span>{entry.actor}</span> : null}
                    {!entry.success ? <span className="text-danger">{entry.errorCode ? `失败（${entry.errorCode}）` : '失败'}</span> : null}
                  </div>
                  {entry.summary ? <div className="erp-doc-history-summary">{entry.summary}</div> : null}
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

/**
 * 主表单卡底部的固定信息区：等分组宽（组数由“有没有结案能力”决定 3 或 4），
 * 无可见标题（不要把“单据信息”当标题写进界面），语义由 aria-label 承担。
 */
export function LifecycleInfoBlock({ form, master }: LifecycleDisplayProps) {
  if (!master) return null
  const { hasApprove, hasFinish } = lifecycleCapabilities(form, master)
  const groups = buildLifecycleGroups(form.lifecycleFields ?? [], {
    includeApprove: hasApprove,
    includeClose: hasFinish,
  })
  if (groups.length === 0) return null

  return (
    <section
      className="erp-form-lifecycle"
      aria-label="单据与经办信息"
      style={{ '--erp-lifecycle-groups': groups.length } as CSSProperties}
    >
      {groups.map(group => {
        const person = group.person ? textOf(master[group.person.key]) : ''
        const date = group.date ? formatLifecycleDate(group.date, master[group.date.key]) : null
        return (
          <div className="erp-form-lifecycle-group" key={group.key}>
            <span className="erp-form-lifecycle-label">{group.label}</span>
            <span className="erp-form-lifecycle-person" title={person || undefined}>
              {person || '—'}
            </span>
            {group.date ? (
              <time
                className="erp-form-lifecycle-date"
                dateTime={date?.raw || undefined}
                title={date?.full || undefined}
              >
                {date?.text || '—'}
              </time>
            ) : (
              <span className="erp-form-lifecycle-date">—</span>
            )}
          </div>
        )
      })}
    </section>
  )
}
