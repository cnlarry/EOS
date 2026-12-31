import { useContext, useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from 'react'
import { Button } from '../ui/Button'
import { InlineAlert } from '../ui/InlineAlert'
import { Modal } from '../ui/Modal'
import { ToastContext } from '../ui/toastContext'
import { LoadingState } from './AsyncState'
import { TabbedPanel } from './TabbedPanel'

export interface ColumnSelectorGroup {
  id: string
  /** 组标题，如「主表字段」「子表字段」 */
  label: string
  /** 全量字段（有序，含隐藏字段），用于左侧「可选字段」列表 */
  fields: { key: string; label: string }[]
  /** 当前已选列键（有序） */
  visibleKeys: string[]
  /** 系统默认列键（有序），用于「取默认字段」/「恢复默认」 */
  defaultKeys: string[]
}

interface ErpColumnSelectorProps {
  open: boolean
  title?: string
  groups: ColumnSelectorGroup[]
  loading?: boolean
  /** 加载失败提示；非空时显示错误与「重新加载」 */
  loadError?: string | null
  onRetry?: () => void
  saving?: boolean
  onClose: () => void
  onSave: (selection: Record<string, string[]>) => Promise<void> | void
  /** 保存按钮可用性（默认始终可用） */
  canSave?: (selection: Record<string, string[]>) => boolean
}

/**
 * 通用「选择列」弹窗：
 * - 多张表（主表 + 明细表）以页签切换，页签沿用 TabbedPanel（与 Admin 模块管理右侧页签一致）；
 * - 左栏 = 该表未选字段，双击或聚焦后按 → 键加入右侧（已选字段不再出现在左栏）；
 * - 右栏 = 已选字段（纵向列表），双击或聚焦后按 ← 键移除，拖动整行排序，选中后按 ↑/↓ 键排序；
 * - 「取默认字段」恢复该组默认配置，底部「恢复默认」恢复所有组。
 *
 * 只负责字段选择交互，不感知 API/权限：调用方传入全量字段、当前已选与默认配置，
 * 保存时通过 onSave 把「组 id → 列键数组」交回页面处理（写库、失效缓存等）。
 */
export function ErpColumnSelector({
  open,
  title = '选择列',
  groups,
  loading = false,
  loadError = null,
  onRetry,
  saving = false,
  onClose,
  onSave,
  canSave,
}: ErpColumnSelectorProps) {
  const toast = useContext(ToastContext)
  const [draft, setDraft] = useState<Record<string, string[]>>({})
  const [activeByGroup, setActiveByGroup] = useState<Record<string, string | null>>({})
  const [activeAvailableByGroup, setActiveAvailableByGroup] = useState<Record<string, string | null>>({})
  const [activeGroupId, setActiveGroupId] = useState<string | null>(null)
  const [dragging, setDragging] = useState<{ groupId: string; key: string } | null>(null)
  const [dropTarget, setDropTarget] = useState<{ groupId: string; key: string } | null>(null)
  const initialized = useRef(false)

  useEffect(() => {
    if (!open) {
      setDraft({})
      setActiveByGroup({})
      setActiveAvailableByGroup({})
      setActiveGroupId(null)
      setDragging(null)
      setDropTarget(null)
      initialized.current = false
      return
    }
    if (initialized.current || groups.length === 0) return
    setDraft(Object.fromEntries(groups.map((group) => [group.id, [...group.visibleKeys]])))
    setActiveByGroup(Object.fromEntries(groups.map((group) => [group.id, null])))
    setActiveAvailableByGroup(Object.fromEntries(groups.map((group) => [group.id, null])))
    setActiveGroupId(groups[0]?.id ?? null)
    initialized.current = true
  }, [open, groups])

  const addField = (groupId: string, key: string) => {
    setDraft((current) => {
      const list = current[groupId] ?? []
      if (list.includes(key)) return current
      return { ...current, [groupId]: [...list, key] }
    })
    setActiveAvailableByGroup((current) => {
      const active = current[groupId]
      if (active !== key) return current
      return { ...current, [groupId]: null }
    })
  }

  const removeField = (groupId: string, key: string) => {
    setDraft((current) => {
      const list = current[groupId] ?? []
      if (!list.includes(key)) return current
      return { ...current, [groupId]: list.filter((item) => item !== key) }
    })
    setActiveByGroup((current) => {
      const active = current[groupId]
      if (active !== key) return current
      return { ...current, [groupId]: null }
    })
  }

  const setActive = (groupId: string, key: string) => {
    setActiveByGroup((current) => ({ ...current, [groupId]: key }))
  }

  const setActiveAvailable = (groupId: string, key: string) => {
    setActiveAvailableByGroup((current) => ({ ...current, [groupId]: key }))
  }

  const moveByOffset = (groupId: string, key: string, direction: -1 | 1) => {
    setDraft((current) => {
      const list = [...(current[groupId] ?? [])]
      const index = list.indexOf(key)
      const target = index + direction
      if (index < 0 || target < 0 || target >= list.length) return current
      ;[list[index], list[target]] = [list[target], list[index]]
      return { ...current, [groupId]: list }
    })
  }

  const moveToKey = (groupId: string, key: string, targetKey: string) => {
    if (key === targetKey) return
    setDraft((current) => {
      const list = [...(current[groupId] ?? [])]
      const from = list.indexOf(key)
      const to = list.indexOf(targetKey)
      if (from < 0 || to < 0) return current
      list.splice(from, 1)
      list.splice(to, 0, key)
      return { ...current, [groupId]: list }
    })
    setActive(groupId, key)
  }

  const handleRowKeyDown = (event: KeyboardEvent<HTMLLIElement>, groupId: string, key: string) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    event.stopPropagation()
    setActive(groupId, key)
    moveByOffset(groupId, key, event.key === 'ArrowUp' ? -1 : 1)
  }

  const handleDragStart = (event: DragEvent<HTMLLIElement>, groupId: string, key: string) => {
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', key)
    }
    setDragging({ groupId, key })
    setActive(groupId, key)
  }

  const handleDragOver = (event: DragEvent<HTMLLIElement>, groupId: string, key: string) => {
    if (!dragging || dragging.groupId !== groupId || dragging.key === key) return
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
    // 同一行上浏览器会连续派发 dragover：落点没变就不重渲染整块弹窗
    setDropTarget(current => current?.groupId === groupId && current.key === key ? current : { groupId, key })
  }

  const handleDrop = (event: DragEvent<HTMLLIElement>, groupId: string, key: string) => {
    event.preventDefault()
    if (dragging && dragging.groupId === groupId) {
      moveToKey(groupId, dragging.key, key)
    }
    setDragging(null)
    setDropTarget(null)
  }

  const applyDefault = (groupId: string) => {
    const group = groups.find((item) => item.id === groupId)
    if (!group) return
    setDraft((current) => ({ ...current, [groupId]: [...group.defaultKeys] }))
    setActiveByGroup((current) => ({ ...current, [groupId]: null }))
    setActiveAvailableByGroup((current) => ({ ...current, [groupId]: null }))
  }

  const restoreDefaults = () => {
    setDraft(Object.fromEntries(groups.map((group) => [group.id, [...group.defaultKeys]])))
    setActiveByGroup(Object.fromEntries(groups.map((group) => [group.id, null])))
    setActiveAvailableByGroup(Object.fromEntries(groups.map((group) => [group.id, null])))
  }

  const [saveError, setSaveError] = useState<string | null>(null)
  const handleSave = async () => {
    setSaveError(null)
    try {
      await onSave(draft)
    } catch (error) {
      const message = error instanceof Error ? error.message : '保存列配置失败。'
      if (toast) toast.notify({ message, variant: 'danger' })
      else setSaveError(message)
    }
  }

  if (!open) return null

  const tabLabelOf = (group: ColumnSelectorGroup) =>
    group.id === 'master' || group.label === '主表字段' ? '主表' : (group.label || group.id)

  const renderGroup = (group: ColumnSelectorGroup, showHeading: boolean) => {
    const visible = draft[group.id] ?? []
    const active = activeByGroup[group.id] ?? null
    const activeAvailable = activeAvailableByGroup[group.id] ?? null
    const visibleKeys = new Set(visible)
    const availableFields = group.fields.filter((field) => !visibleKeys.has(field.key))
    const fieldByKey = new Map(group.fields.map((field) => [field.key, field]))
    const fieldByUpper = new Map(group.fields.map((field) => [field.key.toUpperCase(), field]))
    return (
      <div className="erp-columns-group" key={group.id}>
        {showHeading && group.label.trim() ? <h3 className="mb-2">{group.label}</h3> : null}
        <div className="erp-columns-transfer">
          <div className="form-label erp-column-pane-label">{group.label}可选字段</div>
          <div className="form-label erp-column-pane-label">
            {group.label}已选字段（
            <button type="button" className="erp-column-default-link" aria-label="取默认字段" onClick={() => applyDefault(group.id)}>
              取默认字段
            </button>
            ）
          </div>
          <ul className="erp-column-available-list" aria-label={`${group.label}可选字段`}>
            {availableFields.length === 0 ? (
              <li className="erp-column-available-empty">暂无待选字段</li>
            ) : availableFields.map((field) => {
              const isActive = activeAvailable === field.key
              return (
                <li
                  key={field.key}
                  className={`erp-column-available-row${isActive ? ' is-active' : ''}`}
                  data-column-key={field.key}
                  tabIndex={0}
                  title="双击加入右侧已选字段；聚焦后按 → 键添加"
                  onClick={(event) => {
                    setActiveAvailable(group.id, field.key)
                    event.currentTarget.focus({ preventScroll: true })
                  }}
                  onFocus={() => setActiveAvailable(group.id, field.key)}
                  onDoubleClick={() => addField(group.id, field.key)}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowRight') return
                    event.preventDefault()
                    event.stopPropagation()
                    addField(group.id, field.key)
                  }}
                >
                  <span className="erp-column-available-option">
                    <span className="erp-column-drag-grip" aria-hidden="true" />
                    <span className="erp-column-available-label">{field.label}</span>
                    <code className="erp-column-available-key">{field.key}</code>
                  </span>
                </li>
              )
            })}
          </ul>
          <ul
            className="erp-column-selected-list"
            role="listbox"
            aria-label={`${group.label}已选字段`}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') {
                if (!active) return
                event.preventDefault()
                event.stopPropagation()
                removeField(group.id, active)
                return
              }
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
              if (!active) return
              event.preventDefault()
              moveByOffset(group.id, active, event.key === 'ArrowUp' ? -1 : 1)
            }}
          >
            {visible.length === 0 ? (
              <li className="erp-column-selected-empty">暂无已选字段</li>
            ) : visible.map((key) => {
              const field = fieldByKey.get(key) ?? fieldByUpper.get(key.toUpperCase())
              const selected = active === key
              const draggingThis = dragging?.groupId === group.id && dragging.key === key
              const droppingHere = dropTarget?.groupId === group.id && dropTarget.key === key
              const classes = ['erp-column-selected-row']
              if (selected) classes.push('is-active')
              if (draggingThis) classes.push('is-dragging')
              if (droppingHere) classes.push('is-drop-target')
              return (
                <li
                  key={key}
                  role="option"
                  aria-selected={selected}
                  tabIndex={0}
                  data-column-key={key}
                  className={classes.join(' ')}
                  draggable
                  onClick={(event) => {
                    setActive(group.id, key)
                    event.currentTarget.focus({ preventScroll: true })
                  }}
                  onDoubleClick={() => removeField(group.id, key)}
                  onFocus={() => setActive(group.id, key)}
                  onKeyDown={(event) => handleRowKeyDown(event, group.id, key)}
                  onDragStart={(event) => handleDragStart(event, group.id, key)}
                  onDragOver={(event) => handleDragOver(event, group.id, key)}
                  onDrop={(event) => handleDrop(event, group.id, key)}
                  onDragEnd={() => {
                    setDragging(null)
                    setDropTarget(null)
                  }}
                  title="双击或按 ← 键移除；拖动调整顺序，选中后按 ↑/↓ 键排序"
                >
                  <span className="erp-column-drag-grip" aria-hidden="true" />
                  <span className="erp-column-selected-label">{field?.label ?? key}</span>
                  <code className="erp-column-selected-key">{key}</code>
                </li>
              )
            })}
          </ul>
          <div className="small text-secondary erp-column-pane-hint">双击或按 → 键加入右侧已选字段</div>
          <div className="small text-secondary erp-column-pane-hint">双击或按 ← 键移除；拖动排序，选中后可按 ↑/↓ 键调整顺序</div>
        </div>
      </div>
    )
  }

  const activeGroup = groups.find((group) => group.id === activeGroupId) ?? groups[0]

  return (
    <Modal
      title={title}
      onClose={onClose}
      dialogClassName="erp-columns-dialog erp-dialog-660"
      footer={<>
        <Button onClick={restoreDefaults} disabled={!groups.some((group) => group.defaultKeys.length > 0)}>
          恢复默认
        </Button>
        <div className="d-flex gap-2">
          <Button onClick={onClose}>取消</Button>
          <Button variant="primary" onClick={() => void handleSave()} loading={saving} disabled={Boolean(canSave && !canSave(draft))}>
            保存
          </Button>
        </div>
      </>}
    >
      {loading ? (
        <LoadingState label="正在加载完整字段配置…" />
      ) : loadError ? (
        <InlineAlert variant="danger">
          <div className="d-flex align-items-center justify-content-between gap-2">
            <span>{loadError}</span>
            {onRetry && (
              <Button variant="danger" size="sm" onClick={onRetry}>
                重新加载
              </Button>
            )}
          </div>
        </InlineAlert>
      ) : groups.length > 1 && activeGroup ? (
        <TabbedPanel
          className="erp-columns-tabs"
          tabs={groups.map((group) => ({ key: group.id, label: tabLabelOf(group) }))}
          activeKey={activeGroup.id}
          onActiveKeyChange={setActiveGroupId}
          label="列所在表"
        >
          {renderGroup(activeGroup, false)}
        </TabbedPanel>
      ) : (
        <div className="erp-columns-layout">
          {activeGroup ? renderGroup(activeGroup, true) : null}
        </div>
      )}
      {saveError && <div className="alert alert-danger m-3 mb-0">{saveError}</div>}
    </Modal>
  )
}
