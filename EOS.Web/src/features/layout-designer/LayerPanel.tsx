import { useState } from 'react'
import { useMenuPlacement } from '../../components/common/useMenuPlacement'
import { Button } from '../../components/ui/Button'
import type { LayoutDocument } from './types'

interface LayerPanelProps {
  doc: LayoutDocument
  selectedIds: Set<string>
  canEdit: boolean
  onSelect: (id: string, additive: boolean) => void
  onToggleVisible: (id: string) => void
  onReorder: (id: string, direction: -1 | 1) => void
  onRename: (id: string, newId: string) => void
  onRemove: (id: string) => void
}

const TYPE_LABELS: Record<string, string> = {
  text: '文本', field: '字段', image: '图片', line: '分隔线', rect: '矩形', table: '表格',
}

const SECTION_LABELS: Record<string, string> = { header: '页头', content: '正文', footer: '页脚' }

export function LayerPanel({
  doc, selectedIds, canEdit, onSelect, onToggleVisible, onReorder, onRename, onRemove,
}: LayerPanelProps) {
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  // 右键菜单视口定位：图层列表贴近屏幕下缘时翻到落点上方，不被窗口裁掉
  const menuPlacement = useMenuPlacement(menu?.x ?? 0, menu?.y ?? 0, menu !== null)
  const sections = (['header', 'content', 'footer'] as const).map((key) => ({
    key,
    label: SECTION_LABELS[key],
    elements: doc.sections[key].elements,
  }))

  return (
    <div className="d-flex flex-column">
      <div className="px-3 pt-2 pb-1 text-secondary small">图层</div>
      <div className="flex-grow-1 overflow-auto">
        {sections.map(({ key, label, elements }) => (
          <div key={key}>
            <div className="px-3 py-1 bg-secondary-subtle text-secondary small">{label}</div>
            {elements.length === 0
              ? <div className="px-3 py-1 text-secondary small">（空）</div>
              : elements.map((el, index) => {
                const selected = selectedIds.has(el.id)
                return (
                  <div
                    key={el.id}
                    className={`d-flex align-items-center gap-1 px-3 py-1 small ${selected ? 'bg-primary-subtle' : ''}`}
                    style={{ cursor: 'pointer' }}
                    onClick={(e) => onSelect(el.id, e.shiftKey)}
                    onDoubleClick={() => {
                      if (!canEdit) return
                      setRenamingId(el.id)
                      setRenameValue(el.id)
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      if (!canEdit) return
                      setMenu({ id: el.id, x: e.clientX, y: e.clientY })
                    }}
                  >
                    {renamingId === el.id ? (
                      <input
                        autoFocus
                        className="form-control form-control-sm flex-grow-1"
                        value={renameValue}
                        onChange={(e) => setRenameValue(e.target.value)}
                        onClick={(e) => e.stopPropagation()}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            onRename(el.id, renameValue.trim() || el.id)
                            setRenamingId(null)
                          }
                          if (e.key === 'Escape') setRenamingId(null)
                        }}
                        onBlur={() => {
                          onRename(el.id, renameValue.trim() || el.id)
                          setRenamingId(null)
                        }}
                      />
                    ) : (
                      <span className="flex-grow-1 text-truncate">{el.id}</span>
                    )}
                    <span className="badge bg-secondary text-nowrap">{TYPE_LABELS[el.type] ?? el.type}</span>
                    <input
                      type="checkbox"
                      className="form-check-input"
                      title="可见"
                      checked={el.visible !== false}
                      disabled={!canEdit}
                      onClick={(e) => e.stopPropagation()}
                      onChange={() => onToggleVisible(el.id)}
                    />
                    {canEdit && (
                      <span className="d-inline-flex gap-1">
                        <Button
                          size="xs"
                          variant="ghost"
                          title="上移一层"
                          disabled={index === 0}
                          onClick={(e) => { e.stopPropagation(); onReorder(el.id, -1) }}
                        >↑</Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          title="下移一层"
                          disabled={index === elements.length - 1}
                          onClick={(e) => { e.stopPropagation(); onReorder(el.id, 1) }}
                        >↓</Button>
                      </span>
                    )}
                  </div>
                )
              })}
          </div>
        ))}
      </div>
      {menu && (
        <div ref={menuPlacement.ref} className="position-fixed bg-white shadow border rounded py-1"
          style={{ left: menuPlacement.left, top: menuPlacement.top, zIndex: 1300, minWidth: 130 }}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <button type="button" className="d-block w-100 text-start px-3 py-1 small border-0 bg-transparent"
            style={{ cursor: 'pointer' }}
            onClick={() => {
              setRenamingId(menu.id)
              setRenameValue(menu.id)
              setMenu(null)
            }}>
            重命名
          </button>
          <button type="button" className="d-block w-100 text-start px-3 py-1 small border-0 bg-transparent text-danger"
            style={{ cursor: 'pointer' }}
            onClick={() => { onRemove(menu.id); setMenu(null) }}>
            删除
          </button>
        </div>
      )}
    </div>
  )
}
