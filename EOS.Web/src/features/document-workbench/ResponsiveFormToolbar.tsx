import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { IconDots } from '@tabler/icons-react'
import { Button } from '../../components/ui/Button'
import { ErpCommandBar, type ErpCommandItem } from '../../components/common/ErpCommandBar'
import { COMMAND_ACTIONS } from '../../components/common/commandActions'
import { useMenuPlacement } from '../../components/common/useMenuPlacement'

/** ErpCommandBar 内部的按钮间距（Bootstrap gap-2 = 8px）。 */
const ITEM_GAP = 8
/** 命令条与「更多」按钮之间的间距（.erp-form-dialog-actions 的 gap）。 */
const MORE_GAP = 12
/** 「更多」菜单的宽度（与 .erp-form-more-menu 同口径，用于右对齐锚点）。 */
const MORE_MENU_WIDTH = 168

interface ResponsiveFormToolbarProps {
  items: ErpCommandItem[]
  /** 右侧状态徽标 + 轻提示视口；由本组件统一包进 .erp-form-status-stack */
  status: ReactNode
  /**
   * 布局不可用时（SSR / 单测）的保守可见集：返回「返回 + 主干动作」，
   * 与真实浏览器首帧测量前的默认口径一致。真实浏览器以实际宽度计算为准。
   */
  fallbackVisibleActions?: ReadonlySet<string>
  /** 弹窗方式：附加 .erp-form-toolbar-dialog-view，工具条固定单行、状态徽标不换行。 */
  dialog?: boolean
}

/** 同一集合判断：避免测量后无变化仍触发重渲染。 */
function sameKeys(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  if (previous.size !== next.size) return false
  for (const key of next) if (!previous.has(key)) return false
  return true
}

/**
 * 按实际可用宽度计算能放下多少个动作。
 * 先尝试全部放下；放不下时给「更多」按钮留出宽度和间距，再取能放下的前缀。
 * 极端窄窗体可以返回 0：此时只显示「更多」，返回等动作全部进菜单。
 */
export function fitToolbarItemCount(
  widths: readonly number[],
  available: number,
  moreWidth: number,
  itemGap = ITEM_GAP,
  moreGap = MORE_GAP,
): number {
  if (widths.length === 0) return 0
  const prefixCount = (limit: number) => {
    let count = 0
    let used = 0
    for (const width of widths) {
      const next = used + width + (count > 0 ? itemGap : 0)
      if (next > limit) break
      used = next
      count += 1
    }
    return count
  }
  const all = prefixCount(available)
  if (all >= widths.length) return all
  return prefixCount(Math.max(0, available - moreWidth - moreGap))
}

/**
 * 按优先级挑选能放下的动作：
 * 「返回」最高，其次主干动作（新增/编辑/删除/批核/解批），最后是低频动作。
 * 选择按优先级进行，显示仍保持原动作顺序——窄窗体优先保住主干动作，
 * 宽窗体再逐步把上一条/下一条/附件/打印等放出来。
 */
export function selectToolbarActions(
  actions: readonly string[],
  widths: readonly number[],
  available: number,
  moreWidth: number,
  primaryActions?: ReadonlySet<string>,
): Set<string> {
  const ordered = actions
    .map((action, index) => ({
      action,
      width: widths[index] ?? 0,
      priority: action === 'back' ? 0 : primaryActions?.has(action) ? 1 : 2,
      index,
    }))
    .sort((left, right) => left.priority - right.priority || left.index - right.index)
  const count = fitToolbarItemCount(ordered.map(entry => entry.width), available, moreWidth)
  return new Set(ordered.slice(0, count).map(entry => entry.action))
}

/**
 * 统一表单浏览态工具条的响应式折叠（整页与弹窗两种打开方式共用）。
 *
 * 不按固定动作清单裁剪：先渲染一条不可见的测量条拿到每个按钮的真实宽度，
 * 再按当前窗体宽度决定「显示哪些」，其余动作进「更多」。
 * 窗体拖动改宽时由 ResizeObserver 重新测量，按钮自动进出「更多」。
 */
export function ResponsiveFormToolbar({ items, status, fallbackVisibleActions, dialog = false }: ResponsiveFormToolbarProps) {
  const candidates = items.filter(item => item.visible !== false)
  const candidatesRef = useRef(candidates)
  candidatesRef.current = candidates
  const fallbackRef = useRef(fallbackVisibleActions)
  fallbackRef.current = fallbackVisibleActions
  const actionsRef = useRef<HTMLDivElement | null>(null)
  const measureRef = useRef<HTMLDivElement | null>(null)
  const [visibleKeys, setVisibleKeys] = useState<Set<string>>(() => new Set(candidates.map(item => item.action)))
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null)
  const placement = useMenuPlacement(menu?.x ?? 0, menu?.y ?? 0, menu !== null)

  const applyVisibleKeys = useCallback((next: Set<string>) => {
    setVisibleKeys(previous => (sameKeys(previous, next) ? previous : next))
  }, [])

  const measure = useCallback(() => {
    const actions = actionsRef.current
    const strip = measureRef.current
    const current = candidatesRef.current
    if (!actions || !strip) return
    const buttons = Array.from(strip.querySelectorAll<HTMLButtonElement>('button'))
    if (buttons.length !== current.length + 1) return
    const widths = buttons.slice(0, current.length).map(button => button.getBoundingClientRect().width)
    const moreWidth = buttons[current.length]?.getBoundingClientRect().width ?? 0
    const available = actions.clientWidth
    const measured = available > 0 && moreWidth > 0 && widths.some(width => width > 0)
    if (!measured) {
      // 无布局环境（单测/SSR）或样式尚未加载：退回保守集，不把全部动作硬塞一行
      const fallback = current.filter(item => item.action === 'back' || fallbackRef.current?.has(item.action))
      applyVisibleKeys(new Set((fallback.length > 0 ? fallback : current).map(item => item.action)))
      return
    }
    applyVisibleKeys(selectToolbarActions(
      current.map(item => item.action),
      widths,
      available,
      moreWidth,
      fallbackRef.current,
    ))
  }, [applyVisibleKeys])

  // 每次渲染都可能改变按钮文字/加载态/禁用态，量一次；无变化时 sameKeys 会保住引用
  useLayoutEffect(() => {
    measure()
  })

  // 窗体拖拽/状态区宽度变化都会改变 actions 的可用宽度，重新决定折叠数量
  useEffect(() => {
    const actions = actionsRef.current
    if (!actions || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => measure())
    observer.observe(actions)
    return () => observer.disconnect()
  }, [measure])

  // 折叠集变化时菜单可能已经失去锚点（被折叠的项也可能已展开），直接收起
  useEffect(() => {
    setMenu(null)
  }, [visibleKeys])

  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onScroll = (event: Event) => {
      // 菜单自身滚动不收起；窗体/页面滚动会让固定定位的菜单脱离锚点，收起
      if (placement.ref.current?.contains(event.target as Node)) return
      setMenu(null)
    }
    window.addEventListener('resize', close)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu, placement.ref])

  const visibleItems = candidates.filter(item => visibleKeys.has(item.action))
  const hiddenItems = candidates.filter(item => !visibleKeys.has(item.action))

  return (
    <div className={`erp-form-toolbar${dialog ? ' erp-form-toolbar-dialog-view' : ''}`}>
      <div className="erp-form-dialog-actions" ref={actionsRef}>
        {visibleItems.length > 0 ? <ErpCommandBar items={visibleItems} /> : null}
        {hiddenItems.length > 0 ? (
          <Button
            size="sm"
            icon={<IconDots size={16} />}
            title="更多"
            aria-label="更多"
            aria-expanded={menu !== null}
            onClick={event => {
              if (menu) {
                setMenu(null)
                return
              }
              const rect = event.currentTarget.getBoundingClientRect()
              setMenu({ x: rect.right - MORE_MENU_WIDTH, y: rect.bottom + 4 })
            }}
          >
            更多
          </Button>
        ) : null}
        {/* 真实宽度测量条：绝对定位、不可见、不可交互；按钮样式与可见条完全一致 */}
        <div className="erp-form-toolbar-measure" ref={measureRef} aria-hidden="true" inert>
          {candidates.length > 0 ? <ErpCommandBar items={candidates} /> : null}
          <Button size="sm" icon={<IconDots size={16} />} title="更多" aria-label="更多">
            更多
          </Button>
        </div>
      </div>
      <div className="erp-form-status-stack">{status}</div>
      {menu && createPortal(
        <div
          className="erp-field-setup-overlay"
          onClick={() => setMenu(null)}
          onContextMenu={event => { event.preventDefault(); setMenu(null) }}
        >
          <div
            ref={placement.ref}
            className="erp-field-setup-menu erp-form-more-menu"
            role="menu"
            aria-label="更多动作"
            style={{ left: placement.left, top: placement.top }}
            onClick={event => event.stopPropagation()}
          >
            {hiddenItems.map(item => {
              const action = COMMAND_ACTIONS[item.action]
              return (
                <button
                  key={item.action}
                  type="button"
                  role="menuitem"
                  className="erp-field-setup-item"
                  disabled={item.disabled}
                  title={item.title ?? action?.title}
                  onClick={() => { setMenu(null); item.onClick?.() }}
                >
                  <span className="d-flex align-items-center gap-2">
                    {item.icon ?? action?.icon}
                    {item.label ?? action?.title ?? item.action}
                  </span>
                </button>
              )
            })}
          </div>
        </div>,
        document.body,
      )}
    </div>
  )
}
