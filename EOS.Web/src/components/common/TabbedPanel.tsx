import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react'

export interface TabbedPanelTab<T extends string = string> {
  key: T
  label: string
  /** 禁用页签：仍显示在标签行上但不可选中（用于"该模块没有可配置的对象"这类场景），原因写 disabledReason。 */
  disabled?: boolean
  /** 禁用原因，作为标签的 title 提示。 */
  disabledReason?: string
  /** 悬停标题（如周页签的日期范围）；禁用时未提供则回退 disabledReason。 */
  title?: string
  /** 可关闭：在页签右侧显示关闭按钮，配合 onTabClose 使用。 */
  closable?: boolean
  /** 页签文字后的附加内容（如未保存标记），不参与页签选中逻辑。 */
  suffix?: ReactNode
}

/**
 * 系统级页签面板（设计语言）：
 * - 标签行 + 带边框圆角内容面板，激活标签与面板融为一体（页签 -1px 覆盖面板上边框）；
 * - 完整 ARIA tabs 模式（tablist/tab/tabpanel、roving tabindex）；
 * - 支持方向键切换（←/→、Home/End），与 Tabler 页签交互一致，禁用的页签会被跳过；
 * - 可选尾部动作（如“+”新增页签、单据状态），固定在页签行右侧；可关闭页签在标签右侧显示关闭按钮。
 *
 * 内容面板由调用方根据 activeKey 自行渲染（children 即当前页签内容）。
 */
export function TabbedPanel<T extends string>({
  tabs,
  activeKey,
  onActiveKeyChange,
  children,
  className = '',
  label,
  trailing,
  onTabClose,
}: {
  tabs: TabbedPanelTab<T>[]
  activeKey: T
  onActiveKeyChange: (key: T) => void
  children?: ReactNode
  /** 附加到根容器的样式类。 */
  className?: string
  /** tablist 的无障碍名称（默认「页签」）。 */
  label?: string
  /** 页签行尾部的附加动作（如“+”按钮），不参与页签选中逻辑。 */
  trailing?: ReactNode
  /** 关闭页签回调；与 tab.closable 配合。 */
  onTabClose?: (key: T) => void
}) {
  const baseId = useId()
  const tabRefs = useRef(new Map<string, HTMLElement>())
  const resolved = tabs.find((tab) => tab.key === activeKey) ?? tabs[0]
  const activeIndex = resolved ? tabs.indexOf(resolved) : -1
  // 键盘导航只在可选页签之间移动。
  const enabledIndexes = tabs
    .map((tab, index) => (tab.disabled ? -1 : index))
    .filter((index) => index >= 0)

  const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (enabledIndexes.length === 0) return
    const position = enabledIndexes.indexOf(activeIndex)
    let next: number
    if (event.key === 'Home') {
      next = enabledIndexes[0]
    } else if (event.key === 'End') {
      next = enabledIndexes[enabledIndexes.length - 1]
    } else if (event.key === 'ArrowRight') {
      next = position < 0 ? enabledIndexes[0] : enabledIndexes[(position + 1) % enabledIndexes.length]
    } else if (event.key === 'ArrowLeft') {
      next = position < 0
        ? enabledIndexes[enabledIndexes.length - 1]
        : enabledIndexes[(position - 1 + enabledIndexes.length) % enabledIndexes.length]
    } else {
      return
    }
    event.preventDefault()
    const tab = tabs[next]
    if (!tab) return
    onActiveKeyChange(tab.key)
    tabRefs.current.get(tab.key)?.focus()
  }

  return (
    <div className={className}>
      <ul
        className="nav nav-tabs erp-tabbed-panel-tabs"
        role="tablist"
        aria-label={label ?? '页签'}
        onKeyDown={handleKeyDown}
      >
        {tabs.map((tab) => {
          const selected = tab.key === resolved?.key
          return (
            <li
              className={`nav-item${tab.closable ? ' erp-tabbed-panel-closable' : ''}`}
              role="presentation"
              key={tab.key}
            >
              <button
                type="button"
                role="tab"
                id={`${baseId}-tab-${tab.key}`}
                className={`nav-link${selected ? ' active' : ''}`}
                aria-selected={selected}
                aria-controls={`${baseId}-panel`}
                aria-disabled={tab.disabled === true}
                disabled={tab.disabled === true}
                title={tab.title ?? (tab.disabled ? tab.disabledReason : undefined)}
                tabIndex={selected && !tab.disabled ? 0 : -1}
                ref={(node) => {
                  if (node) tabRefs.current.set(tab.key, node)
                  else tabRefs.current.delete(tab.key)
                }}
                onClick={() => {
                  if (tab.disabled) return
                  onActiveKeyChange(tab.key)
                }}
              >
                {tab.label}
                {tab.suffix}
              </button>
              {tab.closable && onTabClose ? (
                <button
                  type="button"
                  className="btn-close erp-tabbed-panel-close"
                  aria-label={`关闭 ${tab.label}`}
                  title={`关闭 ${tab.label}`}
                  onClick={() => onTabClose(tab.key)}
                />
              ) : null}
            </li>
          )
        })}
        {trailing ? <li className="nav-item erp-tabbed-panel-trailing" role="presentation">{trailing}</li> : null}
      </ul>
      {resolved && (
        <div
          className="erp-tabbed-panel-body"
          role="tabpanel"
          id={`${baseId}-panel`}
          aria-labelledby={`${baseId}-tab-${resolved.key}`}
        >
          {children}
        </div>
      )}
    </div>
  )
}
