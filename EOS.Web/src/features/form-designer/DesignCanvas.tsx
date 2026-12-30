import { useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { useDraggable, useDroppable } from '@dnd-kit/core'
import { IconListDetails, IconPlus } from '@tabler/icons-react'
import { ErpCommandBar } from '../../components/common/ErpCommandBar'
import { packFormSections, resolveTabColumns } from '../document-workbench/formLayout'
import {
  DIALOG_MIN_HEIGHT,
  DIALOG_MIN_WIDTH,
  DIALOG_VIEWPORT_MARGIN,
  normalizeFormOpenMode,
  resolveDialogSize,
  type DialogSize,
} from '../document-workbench/formOpenMode'
import { buildLifecycleGroups, type LifecycleGroup } from '../document-workbench/lifecycleGroups'
import { RESIDENT_TAB_NO, isBooleanRow, tabTitle } from './formDesignerDraft'
import { dragId, type DropTarget } from './formDesignerDrag'
import type { DesignDraft, DesignRow, SystemField as LifecycleField } from './types'

interface DesignCanvasProps {
  draft: DesignDraft
  activeTabNo: number
  onActiveTabChange: (no: number) => void
  selectedKey: string | null
  onSelect: (key: string | null) => void
  /** 紧凑排列：开启时允许后续字段回填空洞（关闭则空洞保留）。 */
  compact: boolean
  /** 正在拖的字段（画布内），用于淡化原位置 */
  draggingKey: string | null
  /** 拖拽预览中已被搬动的字段：在落点处画"待放置"占位，让后方字段让位的关系一眼可见 */
  ghostKey: string | null
  /** 当前落点，用于显示落点指示 */
  dropTarget: DropTarget
  /** 固定区预览用的生命周期列（服务端已按批核/结案能力过滤） */
  lifecycleFields: LifecycleField[]
  /** 末尾「+」：打开统一选择器补字段 */
  onAddField: () => void
  onRenameTab: (no: number, title: string) => void
  onAddTab: () => void
  onDeleteTab: (no: number) => void
  /** 弹窗方式：拖动右下角改窗体尺寸（与「表单呈现」共用同一份草稿数据） */
  onResizeDialog?: (size: DialogSize) => void
  /** 右键精修菜单（位置用视口坐标，菜单自己定位） */
  onRowContextMenu?: (key: string, x: number, y: number) => void
  onSectionContextMenu?: (sectionId: string, x: number, y: number) => void
  onTabContextMenu?: (no: number, x: number, y: number) => void
}

/**
 * 设计态画布：与运行态**同一套装箱规则**（共用 `packFormSections`），
 * 但**不载入真实单据**——值用字段代号占位。版式（排布 / 占位 / 复合格 / 分节）是真实的，
 * 只有值是占位，这正是"所见即所得"要保证的部分，同时避开数据权限（设计者无需浏览权）。
 *
 * 页签沿用运行态统一表单的页签样式（同一套 `erp-form-tabs`），
 * 弹窗方式还把运行态的卡内工具条一起摆出来（见 `MockDialogToolbar`），
 * 让"设计出来的表单长什么样"与运行态观感一致。
 *
 * 一格的取舍：**标签与控件同属一个可拖拽、可右键、可点选的单元**，格内不再挂动作按钮——
 * 前移/后移/占位/复合格/分节/移出表单全部走右键精修，画布因此干净到只剩排布本身。
 */
export default function DesignCanvas({
  draft,
  activeTabNo,
  onActiveTabChange,
  selectedKey,
  onSelect,
  compact,
  draggingKey,
  ghostKey,
  dropTarget,
  lifecycleFields,
  onAddField,
  onRenameTab,
  onAddTab,
  onDeleteTab,
  onResizeDialog,
  onRowContextMenu,
  onSectionContextMenu,
  onTabContextMenu,
}: DesignCanvasProps) {
  const [renaming, setRenaming] = useState<number | null>(null)
  const [renameValue, setRenameValue] = useState('')

  // 栅格列数是**页签级事实**：画板按当前页签的列数排（页签 1 两列、页签 2 一列时各排各的），
  // 与运行态同一处解析（resolveTabColumns）——画板折行位置必须与运行态一致
  const columns = resolveTabColumns(draft.tabs, activeTabNo)
  // 空页签（没有任何显示中的行）运行态不渲染：设计器保留页签供编辑，但标出来，
  // 免得设计者以为"排了页签、运行态却看不到"是 bug。隐藏行不算，因为运行态也不显示它们。
  const emptyTabNos = new Set(
    draft.tabs
      .filter(tab => !draft.master.some(row => row.tabNo === tab.no && !row.hidden))
      .map(tab => tab.no),
  )
  const tabRows = draft.master.filter(row => row.tabNo === activeTabNo)
  const sections = packFormSections(tabRows, columns, { fillHoles: compact })
  const dropKey = dropTarget?.kind === 'insert' || dropTarget?.kind === 'merge' ? dropTarget.key : null
  const dropClass = dropTarget?.kind === 'merge' ? 'is-drop-merge' : ''
  // 画板尺寸 = 运行态窗体尺寸：弹窗方式下是模块声明的宽高（固定值 + 内部滚动，见 ResizableDialogCanvas），
  // 本页签/新页签方式表单占满可用区域，画板照旧铺满。
  const dialogSize = normalizeFormOpenMode(draft.openMode) === 'DIALOG'
    ? resolveDialogSize(draft.dialogWidth, draft.dialogHeight)
    : null
  // 固定区预览：服务端已按模块能力过滤，这里只按前缀分组（与运行态同一套规则）
  const lifecycleGroups = buildLifecycleGroups(lifecycleFields)

  const canvasContent = (
    <>
      {/* 弹窗方式才摆工具条：运行态的窗体高度由「工具条 + 页签 + 字段区」共同占用，
          少了这一条，"弹窗够不够高"就无从判断 */}
      {dialogSize ? <MockDialogToolbar /> : null}
      <ul className="nav nav-tabs erp-form-tabs erp-designer-tabs" role="tablist">
        {draft.tabs.map(tab => (
          <DroppableTab
            key={tab.no}
            tabNo={tab.no}
            active={dropTarget?.kind === 'tab' && dropTarget.tabNo === tab.no}
            closable={tab.no !== RESIDENT_TAB_NO}
            onDelete={() => onDeleteTab(tab.no)}
          >
            {renaming === tab.no ? (
              <input
                className="erp-designer-tab-input"
                value={renameValue}
                autoFocus
                onChange={event => setRenameValue(event.target.value)}
                onBlur={() => {
                  onRenameTab(tab.no, renameValue)
                  setRenaming(null)
                }}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    onRenameTab(tab.no, renameValue)
                    setRenaming(null)
                  }
                  if (event.key === 'Escape') setRenaming(null)
                }}
              />
            ) : (
              <button
                type="button"
                role="tab"
                aria-selected={tab.no === activeTabNo}
                className={tab.no === activeTabNo ? 'nav-link active' : 'nav-link'}
                onClick={() => onActiveTabChange(tab.no)}
                onDoubleClick={() => {
                  setRenaming(tab.no)
                  setRenameValue(tab.title)
                }}
                onContextMenu={event => {
                  event.preventDefault()
                  onTabContextMenu?.(tab.no, event.clientX, event.clientY)
                }}
                title={`${tabTitle(tab)}（一行 ${resolveTabColumns(draft.tabs, tab.no)} 列）：单击切换，双击改名，右键改布局列数/删除页签；字段可拖到标签上移动到该页签${emptyTabNos.has(tab.no) ? '；空页签运行态不显示' : ''}`}
              >
                {tabTitle(tab)}
                {emptyTabNos.has(tab.no) ? (
                  <span className="erp-designer-tab-empty" aria-hidden="true">空</span>
                ) : null}
              </button>
            )}
          </DroppableTab>
        ))}
        <li className="nav-item">
          <button type="button" className="nav-link erp-designer-tab-add" title="新增页签" onClick={onAddTab}>
            +
          </button>
        </li>
      </ul>

      <div
        className="erp-form-grid erp-designer-sections"
        style={{ '--erp-form-cols': columns } as CSSProperties}
      >
        {tabRows.length === 0 ? (
          <p className="erp-designer-empty">本页签还没有字段，点下方的「+」从字段池选择。</p>
        ) : null}
        {sections.map((section, sectionIndex) => (
          <section className="erp-form-group" key={section.title ?? `default-${sectionIndex}`}>
            {section.title ? (
              <DroppableSection
                sectionId={section.title}
                active={dropTarget?.kind === 'section' && dropTarget.sectionId === section.title}
                onContextMenu={(x, y) => onSectionContextMenu?.(section.title as string, x, y)}
              >
                {section.title}
              </DroppableSection>
            ) : null}
            <div
              className="erp-designer-grid"
              style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` } as CSSProperties}
            >
              {section.cells.map(({ cell, placement }) => {
                const booleanGroup = cell.length > 1 && cell.every(field => isBooleanRow(field))
                const cellTitle = booleanGroup ? (cell[0].cellTitle?.trim() || cell[0].label) : cell[0].label
                return (
                  <DesignerCell
                    key={cell[0].key}
                    cellKey={cell[0].key}
                    multi={cell.length > 1}
                    selected={cell.some(field => field.key === selectedKey)}
                    placement={placement}
                    ghost={ghostKey !== null && cell.some(field => field.key === ghostKey)}
                    activeClass={dropTarget?.kind === 'insert' && dropTarget.key === cell[0].key
                      ? (dropTarget.before ? 'is-drop-before' : 'is-drop-after')
                      : dropKey === cell[0].key ? dropClass : ''}
                    onSelect={onSelect}
                    onContextMenu={(x, y) => onRowContextMenu?.(cell[0].key, x, y)}
                  >
                    <label className="erp-form-label">
                      {cellTitle}
                      {!booleanGroup && cell[0].required ? ' *' : ''}
                      {!booleanGroup && cell[0].locked ? (
                        <span className="erp-designer-lock" title={cell[0].lockReason ?? ''}>
                          🔒
                        </span>
                      ) : null}
                    </label>
                    <div className={`erp-form-cell-controls${booleanGroup ? ' erp-designer-boolean-group' : ''}`}>
                      {cell.map(field => (
                        <DesignField
                          key={field.key}
                          field={field}
                          table={draft.masterTable}
                          dragging={draggingKey === field.key}
                          onSelect={onSelect}
                          showLabel={booleanGroup}
                        />
                      ))}
                    </div>
                  </DesignerCell>
                )
              })}
            </div>
          </section>
        ))}
        <div className="erp-designer-add-row">
          <button
            type="button"
            className="erp-designer-add-cell"
            title="添加字段（打开统一选择器）"
            onClick={onAddField}
          >
            <IconPlus size={16} />
            添加字段
          </button>
        </div>
      </div>
      {/* 浏览态固定区：生命周期列不参与版式，但它在卡底占一行高度，必须一起画出来 */}
      {lifecycleGroups.length > 0 ? <LifecycleInfoPreview groups={lifecycleGroups} /> : null}
    </>
  )

  // 弹窗方式另行套一层固定宽高的"窗体"（内部滚动 + 右下角手柄）；整页/新页签照旧铺满
  return dialogSize ? (
    <ResizableDialogCanvas size={dialogSize} onResize={onResizeDialog}>
      {canvasContent}
    </ResizableDialogCanvas>
  ) : (
    <div className="erp-designer-canvas">{canvasContent}</div>
  )
}

interface ResizableDialogCanvasProps {
  /** 草稿里的窗体宽高：非拖拽期间画板就用它 */
  size: DialogSize
  /** 松手时提交一次（与「表单呈现」写同一份草稿）；不传则不渲染手柄 */
  onResize?: (size: DialogSize) => void
  children: ReactNode
}

/**
 * 弹窗方式的画板外壳：**固定宽高 + 内容内部滚动**，机制与运行态弹窗（Modal resizable）一致——
 *  - 尺寸夹取同口径：下限 240×200（库内 CHECK），上限视口减 32px；
 *  - 高度不随内容撑开：窗体调矮时字段区出现滚动条，调窄时控件按列压缩；
 *  - 拖拽时只更新本层实时尺寸（children 引用不变，字段树不跟着重渲染），松手才提交草稿；
 *  - 居中显示，宽高变化以中心为轴收放。
 * 实时读数与画板用同一个 number，不会再出现"数字和框对不上"。
 */
function ResizableDialogCanvas({ size, onResize, children }: ResizableDialogCanvasProps) {
  const [liveSize, setLiveSize] = useState<DialogSize | null>(null)
  const dragging = useRef(false)
  const shown = liveSize ?? size

  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!onResize || dragging.current) return
    if (event.button != null && event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // 无活动指针/环境不支持时仍靠 window 监听完成拖拽
    }
    const startX = event.clientX
    const startY = event.clientY
    const startWidth = shown.width
    const startHeight = shown.height
    let moved = false
    let last: DialogSize = { width: startWidth, height: startHeight }
    const onMove = (moveEvent: PointerEvent) => {
      // 与运行态弹窗同一套夹取：视口留白 32px，避免窗体拖出屏幕
      const maxWidth = Math.max(DIALOG_MIN_WIDTH, window.innerWidth - DIALOG_VIEWPORT_MARGIN)
      const maxHeight = Math.max(DIALOG_MIN_HEIGHT, window.innerHeight - DIALOG_VIEWPORT_MARGIN)
      moved = true
      last = {
        width: Math.round(Math.min(Math.max(DIALOG_MIN_WIDTH, startWidth + moveEvent.clientX - startX), maxWidth)),
        height: Math.round(Math.min(Math.max(DIALOG_MIN_HEIGHT, startHeight + moveEvent.clientY - startY), maxHeight)),
      }
      setLiveSize(last)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      document.body.style.userSelect = ''
      dragging.current = false
    }
    const onUp = () => {
      cleanup()
      if (moved) onResize(last)
      setLiveSize(null)
    }
    const onCancel = () => {
      cleanup()
      setLiveSize(null)
    }
    dragging.current = true
    document.body.style.userSelect = 'none'
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  return (
    <div
      className="erp-designer-canvas is-dialog"
      style={{ width: shown.width, height: shown.height }}
    >
      {children}
      {/* 拖拽中的实时宽高：贴在右下角手柄旁，松手即消失（草稿值落在「表单呈现」的输入框里） */}
      {liveSize ? (
        <span className="erp-designer-size-hint">{`${liveSize.width} × ${liveSize.height}`}</span>
      ) : null}
      {/* 右下角手柄与运行态弹窗同形：拖动改宽高，画板居中、以中心为轴收放 */}
      {onResize ? (
        <div
          className="erp-dialog-resize-handle"
          role="separator"
          aria-label="拖动调整弹窗大小"
          title={`拖动调整弹窗大小（当前 ${shown.width}×${shown.height}）`}
          onPointerDown={startResize}
        />
      ) : null}
    </div>
  )
}

/**
 * 弹窗方式下的工具条示意。
 *
 * 运行态弹窗的表单卡顶部有一条工具条（返回 / 主干动作 / 右侧状态徽标），
 * 它与页签、字段区一起占用窗体高度。设计态把这一条也摆出来，"弹窗够不够高"
 * 才能直接看出来。动作集合取浏览态最常见的几个，右侧固定一枚「未批核」徽标；
 * 运行态会按模块能力与用户权限增删动作、窄窗体时把放不下的收进「更多」——
 * 这里只保证高度、留白与排布同形，所以按钮一律**禁用灰态**、整条 `inert`，
 * 既看得见工具条占位，又不会被误当成可点的设计器动作。
 */
function MockDialogToolbar() {
  return (
    <div
      className="erp-form-toolbar erp-designer-dialog-toolbar"
      title="工具条示意：运行态按模块能力与用户权限显示动作"
      aria-hidden="true"
      inert
    >
      <div className="erp-designer-dialog-toolbar-actions">
        <ErpCommandBar
          ariaLabel="工具条示意"
          items={[
            { action: 'back', disabled: true },
            { action: 'new', disabled: true },
            { action: 'edit', disabled: true },
            { action: 'delete', disabled: true },
            { action: 'approve', disabled: true },
            { action: 'attach', disabled: true },
          ]}
        />
      </div>
      <div className="erp-form-status-stack">
        <div className="erp-doc-status">
          <span className="badge erp-doc-status-badge bg-secondary-lt text-secondary">
            <span className="erp-doc-status-dot" aria-hidden="true" />
            未批核
          </span>
        </div>
      </div>
    </div>
  )
}

/**
 * 浏览态固定区预览：与运行态同一套 `erp-form-lifecycle` 结构，值用「—」占位。
 * 分组与组数由服务端按模块能力过滤后的生命周期列决定（三组 / 四组），
 * 因此"批核/结案两行占不占高度"在设计态就能看出来。
 */
function LifecycleInfoPreview({ groups }: { groups: LifecycleGroup<LifecycleField>[] }) {
  return (
    <section
      className="erp-form-lifecycle"
      aria-label="单据与经办信息（预览）"
      style={{ '--erp-lifecycle-groups': groups.length } as CSSProperties}
    >
      {groups.map(group => (
        <div className="erp-form-lifecycle-group" key={group.key}>
          <span className="erp-form-lifecycle-label">{group.label}</span>
          <span
            className="erp-form-lifecycle-person"
            title={group.person ? `${group.person.label}（占位）` : undefined}
          >
            —
          </span>
          <span
            className="erp-form-lifecycle-date"
            title={group.date ? `${group.date.label}（占位）` : undefined}
          >
            —
          </span>
        </div>
      ))}
    </section>
  )
}

function DroppableTab({
  tabNo,
  active,
  closable,
  onDelete,
  children,
}: {
  tabNo: number
  active: boolean
  closable: boolean
  onDelete: () => void
  children: ReactNode
}) {
  const { setNodeRef } = useDroppable({ id: `tab-drop:${tabNo}`, data: { kind: 'tab', tabNo } })
  const classes = ['nav-item', 'erp-designer-tab']
  if (active) classes.push('is-drop-target')
  if (closable) classes.push('is-closable')
  return (
    <li ref={setNodeRef} className={classes.join(' ')}>
      {children}
      {closable ? (
        <button
          type="button"
          className="erp-designer-tab-close"
          title="删除页签"
          onClick={onDelete}
        >
          ×
        </button>
      ) : null}
    </li>
  )
}

function DroppableSection({
  sectionId,
  active,
  children,
  onContextMenu,
}: {
  sectionId: string
  active: boolean
  children: ReactNode
  onContextMenu?: (x: number, y: number) => void
}) {
  const { setNodeRef } = useDroppable({ id: `section-drop:${sectionId}`, data: { kind: 'section', sectionId } })
  return (
    <div
      ref={setNodeRef}
      className={active ? 'erp-form-group-title is-drop-target' : 'erp-form-group-title'}
      onContextMenu={event => {
        if (!onContextMenu) return
        event.preventDefault()
        onContextMenu(event.clientX, event.clientY)
      }}
      title={onContextMenu ? '右键：分节改名 / 删除分节' : undefined}
    >
      {children}
    </div>
  )
}

interface DesignerCellProps {
  cellKey: string
  multi: boolean
  selected: boolean
  placement: { col: number; row: number; span: number; rowSpan: number }
  activeClass: string
  /** 拖拽预览中字段搬到了这一格：画待放置占位 */
  ghost: boolean
  children: ReactNode
  onSelect: (key: string) => void
  onContextMenu?: (x: number, y: number) => void
}

/**
 * 一格 = 一个整体单元：标签与控件同属一个可拖拽、可右键、可点选的载体。
 * 标签本身也是拖动/右键的把手——它只是字段的另一半，不是只能看的装饰。
 * 落点判定仍由 DndContext 负责（几何在页面里算）：左/右边缘插入、中心合并。
 */
function DesignerCell({
  cellKey,
  multi,
  selected,
  placement,
  activeClass,
  ghost,
  children,
  onSelect,
  onContextMenu,
}: DesignerCellProps) {
  const { setNodeRef: setDropRef } = useDroppable({ id: `cell-drop:${cellKey}`, data: { kind: 'cell', key: cellKey } })
  const { setNodeRef: setDragRef, attributes, listeners } = useDraggable({
    id: dragId({ from: 'canvas', table: 'master', key: cellKey }),
    data: { kind: 'field', key: cellKey },
  })
  const classes = [multi ? 'erp-form-cell erp-designer-cell' : 'erp-designer-cell']
  if (selected) classes.push('is-selected')
  if (ghost) classes.push('is-drop-ghost')
  if (activeClass) classes.push(activeClass)
  return (
    <div
      ref={node => {
        setDragRef(node)
        setDropRef(node)
      }}
      className={classes.join(' ')}
      data-designer-cell={cellKey}
      style={{ gridColumn: `${placement.col} / span ${placement.span}`, gridRow: `${placement.row} / span ${placement.rowSpan}` }}
      onClick={event => {
        event.stopPropagation()
        onSelect(cellKey)
      }}
      onContextMenu={event => {
        if (!onContextMenu) return
        event.preventDefault()
        event.stopPropagation()
        // 右键落在哪个字段上就选哪个：复合格里对从字段的操作（如移出复合格）不能误作用到主字段
        const node = (event.target as HTMLElement).closest('[data-designer-field]')
        onSelect(node?.getAttribute('data-designer-field') ?? cellKey)
        onContextMenu(event.clientX, event.clientY)
      }}
      title={onContextMenu ? '拖动调整位置；右键精修（前移后移/占位/复合格/分节/移出表单）' : undefined}
      {...attributes}
      {...listeners}
    >
      {children}
    </div>
  )
}

interface DesignFieldProps {
  field: DesignRow
  /** 字段所属表名：悬停提示按 表名.字段名 给出完整定位 */
  table: string
  dragging: boolean
  onSelect: (key: string | null) => void
  /** 布尔选项组内显示字段中文标签（而不是字段代号占位）。 */
  showLabel?: boolean
}

/** 格内的一个字段：值用字段代号占位。整格的拖动/右键由所在格承接，这里只做显示与单选。 */
function DesignField({ field, table, dragging, onSelect, showLabel = false }: DesignFieldProps) {
  const classes = ['erp-designer-field']
  if (field.hidden) classes.push('is-hidden')
  if (!field.userVisible) classes.push('is-denied')
  // 虚拟列没有物理列（选择器回写的伴生显示列）：靠占位框样式区分，不再挂文字角标
  if (field.isVirtual) classes.push('is-virtual')
  if (dragging) classes.push('is-dragging')
  if (showLabel) classes.push('is-boolean-option')
  const name = `${table}.${field.key}${field.isVirtual ? '（虚拟列）' : ''}`
  const hasBadges = field.span > 1 || field.rowSpan > 1 || !field.userVisible || field.hidden
  return (
    <div
      className={classes.join(' ')}
      data-designer-field={field.key}
      onClick={event => {
        event.stopPropagation()
        onSelect(field.key)
      }}
      title={field.userVisible ? (showLabel ? `${field.label}（${name}）` : name) : `${name}（当前用户不可见）`}
    >
      {/* 占位框 = 浏览态的只读盒面：盒子铺满控件列，选择器标记收在盒内右端
          （浏览态不渲染选择按钮，标记若单独占宽，控件就会比运行态窄一格）。
          标记仍要可见：否则排出来的表单看不出哪些字段是经选择器选入的 */}
      <span className="erp-designer-value">
        <span className="erp-designer-value-text">{showLabel ? field.label : field.key}</span>
        {field.hasChooser ? (
          <span className="erp-designer-chooser" title={`${field.key} 挂有数据源（运行态经选择器选入）`}>
            <IconListDetails size={14} />
          </span>
        ) : null}
      </span>
      {/* 角标只在有话说时才占位：空容器也会吃一份 flex gap，
          让"字段—角标—下一个字段"里最后一段距离比前一段多半格 */}
      {hasBadges ? (
        <span className="erp-designer-badges">
          {field.span > 1 || field.rowSpan > 1 ? <em>{`▦ ${field.span}×${field.rowSpan}`}</em> : null}
          {/* 排了也不会出现的字段先说清楚，免得排布白调 */}
          {!field.userVisible ? <em className="is-denied">运行态不显示</em> : null}
          {field.hidden ? <em className="is-hidden">已移出表单</em> : null}
        </span>
      ) : null}
    </div>
  )
}
