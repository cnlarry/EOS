import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { IconArrowLeft, IconArrowRight, IconCircleMinus, IconCircleX, IconLayoutGrid, IconSearch, IconX } from '@tabler/icons-react'
import { useNavActiveHighlight } from '../../hooks/useNavActiveHighlight'
import type { WorkspaceTab } from './workspaceTabTypes'

const IconClose = IconX
const IconCloseAll = IconCircleX
const IconCloseOthers = IconCircleMinus
const IconMoveLeft = IconArrowLeft
const IconMoveRight = IconArrowRight
const IconTabs = IconLayoutGrid

interface WorkspaceTabBarProps {
  tabs: WorkspaceTab[]
  activeId: string
  /** 存在未保存改动的标签 */
  dirtyIds: ReadonlySet<string>
  onActivate: (id: string) => void
  /** 悬停/聚焦时预挂载恢复标签，避免首次切换才现加载 */
  onPreload?: (id: string) => void
  onClose: (id: string) => void
  /** 关闭除指定标签外的其它标签（脏标签不在此列） */
  onCloseOthers: (id: string) => void
  onCloseAll: () => void
  /** 拖拽/菜单排序：把 fromId 移到 toId 的位置 */
  onReorder?: (fromId: string, toId: string) => void
}

interface TabMenu {
  x: number
  y: number
  tabId: string
}

interface SwitcherMenu {
  left: number
  top: number
  width: number
}

const MENU_WIDTH = 160
const MENU_HEIGHT = 168
const SWITCHER_WIDTH = 340
const SWITCHER_GAP = 6

/**
 * 标签文字：模块锚点 + 当前位置两段式。
 *
 * 锚点（如「员工档案」）永不随页面变化，窄标签被截断时也只截当前位置（单号/页面名）；
 * 没有锚点的旧数据回退为完整标题，行为与改造前一致。
 */
function TabTitle({ tab }: { tab: WorkspaceTab }) {
  if (!tab.anchor) return <>{tab.label}</>
  return (
    <>
      <span className="erp-tab-anchor">{tab.anchor}</span>
      {tab.detail ? (
        <>
          <span className="erp-tab-sep" aria-hidden="true">›</span>
          <span className="erp-tab-detail">{tab.detail}</span>
        </>
      ) : null}
    </>
  )
}

/**
 * 工作区标签栏。键盘可达：Tab 进入、左右方向键切换、Delete/中键关闭、
 * ContextMenu 键（或 Shift+F10）打开标签操作菜单。
 * 标签数量不设上限：溢出交给横向滚动，右端固定的「全部标签」入口提供可搜索的总览列表；
 * 标签可拖拽排序，右键菜单也提供左移/右移，键盘用户不必依赖鼠标拖拽。
 */
export function WorkspaceTabBar({ tabs, activeId, dirtyIds, onActivate, onPreload, onClose, onCloseOthers, onCloseAll, onReorder }: WorkspaceTabBarProps) {
  const [menu, setMenu] = useState<TabMenu | null>(null)
  const [switcher, setSwitcher] = useState<SwitcherMenu | null>(null)
  const [query, setQuery] = useState('')
  const [highlightId, setHighlightId] = useState<string | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropId, setDropId] = useState<string | null>(null)
  const [dropSide, setDropSide] = useState<'before' | 'after' | null>(null)
  const tabBarRef = useRef<HTMLDivElement | null>(null)
  const activeRef = useRef<HTMLDivElement | null>(null)
  const switcherButtonRef = useRef<HTMLButtonElement | null>(null)
  const switcherRef = useRef<HTMLDivElement | null>(null)
  const searchRef = useRef<HTMLInputElement | null>(null)
  const dragIdRef = useRef<string | null>(null)
  const suppressClickRef = useRef(0)
  // 横向标签用同一套"活动块"思路，但只做水平滑动：纵向菜单的上下滑动搬过来会违和。
  const highlightLayoutKey = `${activeId}|${tabs.map((tab) => `${tab.id}:${tab.label}`).join('|')}`
  const tabHighlightRef = useNavActiveHighlight(tabBarRef, highlightLayoutKey, {
    activeSelector: '.nav-link.active',
    groupAttribute: null,
    activeKeyAttribute: 'data-tab-id',
  })

  // 标签栏只横向滚动（不折行）：新开或切到的标签要滚进可视区，否则会被挤出视野。
  // 已完整可见时不动，避免每次切换都横向位移；需要滚动时居中，两侧都能看到相邻标签。
  // 系统要求减少动效时退回瞬时定位。
  useEffect(() => {
    const node = activeRef.current
    const bar = tabBarRef.current
    if (!node || !bar) return
    const nodeRect = node.getBoundingClientRect()
    const barRect = bar.getBoundingClientRect()
    if (nodeRect.left >= barRect.left && nodeRect.right <= barRect.right) return
    const reduce = typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    node.scrollIntoView?.({ block: 'nearest', inline: 'center', behavior: reduce ? 'auto' : 'smooth' })
  }, [activeId, tabs.length])

  // 菜单打开期间：点击别处 / Esc / 滚动 / 尺寸变化都收起
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null)
    }
    window.addEventListener('pointerdown', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', close, true)
      window.removeEventListener('resize', close)
    }
  }, [menu])

  // 总览打开期间：点击外部 / Esc / 尺寸变化收起；焦点先落在搜索框
  useEffect(() => {
    if (!switcher) return
    searchRef.current?.focus()
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (switcherRef.current?.contains(target) || switcherButtonRef.current?.contains(target)) return
      setSwitcher(null)
    }
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setSwitcher(null)
      switcherButtonRef.current?.focus()
    }
    const onResize = () => setSwitcher(null)
    // 页面级滚动（移动端）会让固定定位的浮层脱离锚点；列表自身的滚动不会冒泡到 window
    const onScroll = () => setSwitcher(null)
    window.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('resize', onResize)
    window.addEventListener('scroll', onScroll)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('scroll', onScroll)
    }
  }, [switcher])

  const normalizedQuery = query.trim().toLowerCase()
  const visibleTabs = useMemo(() => {
    if (!normalizedQuery) return tabs
    return tabs.filter((tab) => (
      tab.label.toLowerCase().includes(normalizedQuery)
      || tab.url.toLowerCase().includes(normalizedQuery)
    ))
  }, [tabs, normalizedQuery])

  // 过滤/关闭标签后，高亮项可能已经不在列表里：回落到活动标签或第一项
  useEffect(() => {
    if (!switcher) return
    setHighlightId((current) => {
      if (current && visibleTabs.some((tab) => tab.id === current)) return current
      return visibleTabs.find((tab) => tab.id === activeId)?.id ?? visibleTabs[0]?.id ?? null
    })
  }, [activeId, switcher, visibleTabs])

  // 键盘上下移动时把高亮行带进可视区（列表自身滚动，不动页面）
  useEffect(() => {
    if (!switcher || !highlightId) return
    const list = switcherRef.current?.querySelector<HTMLElement>('.erp-tab-switcher-list')
    if (!list) return
    const row = [...list.querySelectorAll<HTMLElement>('[data-tab-row]')]
      .find((element) => element.dataset.tabRow === highlightId)
    row?.scrollIntoView?.({ block: 'nearest' })
  }, [switcher, highlightId])

  const openMenuAt = (clientX: number, clientY: number, tabId: string) => {
    // 靠右/靠下时向内翻转，避免菜单出界
    const x = clientX + MENU_WIDTH > window.innerWidth ? Math.max(0, clientX - MENU_WIDTH) : clientX
    const y = clientY + MENU_HEIGHT > window.innerHeight ? Math.max(0, clientY - MENU_HEIGHT) : clientY
    setSwitcher(null)
    setMenu({ x, y, tabId })
  }

  const openSwitcher = () => {
    const rect = switcherButtonRef.current?.getBoundingClientRect()
    const width = Math.max(200, Math.min(SWITCHER_WIDTH, window.innerWidth - 16))
    setMenu(null)
    setQuery('')
    setHighlightId(activeId)
    setSwitcher({
      left: rect ? Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8)) : 8,
      top: rect ? rect.bottom + SWITCHER_GAP : 40,
      width,
    })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    const tab = tabs[index]
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      onActivate(tab.id)
    } else if (event.key === 'Delete') {
      event.preventDefault()
      onClose(tab.id)
    } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      openMenuAt(rect.left, rect.bottom, tab.id)
    } else if (event.key === 'ArrowLeft' && index > 0) {
      event.preventDefault()
      onActivate(tabs[index - 1].id)
    } else if (event.key === 'ArrowRight' && index < tabs.length - 1) {
      event.preventDefault()
      onActivate(tabs[index + 1].id)
    }
  }
  const handleAuxClick = (event: MouseEvent<HTMLDivElement>, id: string) => {
    if (event.button === 1) {
      event.preventDefault()
      onClose(id)
    }
  }

  const activateFromSwitcher = (id: string) => {
    onActivate(id)
    setSwitcher(null)
  }

  const handleSwitcherKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      setSwitcher(null)
      switcherButtonRef.current?.focus()
      return
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (visibleTabs.length === 0) return
      const currentIndex = visibleTabs.findIndex((tab) => tab.id === highlightId)
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const nextIndex = currentIndex < 0
        ? (delta > 0 ? 0 : visibleTabs.length - 1)
        : (currentIndex + delta + visibleTabs.length) % visibleTabs.length
      setHighlightId(visibleTabs[nextIndex].id)
      return
    }
    if (event.key === 'Enter') {
      const tab = visibleTabs.find((item) => item.id === highlightId)
      if (!tab) return
      event.preventDefault()
      activateFromSwitcher(tab.id)
      return
    }
    if (event.key === 'Delete') {
      const tab = visibleTabs.find((item) => item.id === highlightId)
      if (!tab || tab.kind === 'home') return
      event.preventDefault()
      onClose(tab.id)
    }
  }

  const resetDrag = () => {
    dragIdRef.current = null
    setDragId(null)
    setDropId(null)
    setDropSide(null)
  }

  const startDrag = (event: DragEvent<HTMLDivElement>, tab: WorkspaceTab) => {
    // 首页固定在首位，不参与排序
    if (!onReorder || tab.kind === 'home') {
      event.preventDefault()
      return
    }
    dragIdRef.current = tab.id
    setDragId(tab.id)
    event.dataTransfer.effectAllowed = 'move'
    try {
      event.dataTransfer.setData('text/plain', tab.id)
    } catch {
      // 少数环境不允许在 dragstart 写数据；排序仍以 dragIdRef 为准
    }
  }
  const dragOverTab = (event: DragEvent<HTMLDivElement>, tab: WorkspaceTab) => {
    if (!onReorder || !dragIdRef.current || dragIdRef.current === tab.id) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    const fromIndex = tabs.findIndex((item) => item.id === dragIdRef.current)
    const targetIndex = tabs.findIndex((item) => item.id === tab.id)
    // 首页固定首位：落到它上面一律插到它右侧；其余按拖动方向决定落在目标前还是后
    const after = tab.kind === 'home' || (fromIndex >= 0 && targetIndex >= 0 && fromIndex < targetIndex)
    setDropId((current) => (current === tab.id ? current : tab.id))
    setDropSide(after ? 'after' : 'before')
  }
  const dragLeaveTab = (event: DragEvent<HTMLDivElement>, tab: WorkspaceTab) => {
    const next = event.relatedTarget as Node | null
    if (next && event.currentTarget.contains(next)) return
    setDropId((current) => (current === tab.id ? null : current))
    setDropSide(null)
  }
  const dropOnTab = (event: DragEvent<HTMLDivElement>, tab: WorkspaceTab) => {
    event.preventDefault()
    const fromId = dragIdRef.current ?? event.dataTransfer.getData('text/plain')
    if (fromId && fromId !== tab.id) onReorder?.(fromId, tab.id)
    // 拖拽结束后浏览器仍可能补发一次 click：短暂屏蔽，避免顺手把标签切走
    suppressClickRef.current = Date.now() + 100
    resetDrag()
  }

  const tabCountLabel = tabs.length > 99 ? '99+' : String(tabs.length)
  const visibleCount = visibleTabs.length

  return (
    <div className="erp-workspace-tabbar">
      <div
        ref={tabBarRef}
        className="erp-tabbar nav nav-tabs erp-tabbed-panel-tabs erp-workspace-tabs"
        role="tablist"
        aria-label="工作区标签"
        // 单行标签栏靠横向滚动承载溢出，而鼠标滚轮只产生纵向增量：转一层，鼠标用户才能摸到被挤出去的标签。
        // 触控板横向滑动与 Shift+滚轮本来就走 deltaX，这里不介入（deltaY 为 0 直接返回）。
        onWheel={(event) => {
          if (event.deltaY !== 0) event.currentTarget.scrollLeft += event.deltaY
        }}
      >
        <span className="erp-tab-active-highlight" aria-hidden="true" ref={tabHighlightRef} />
        {tabs.map((tab, index) => {
          const active = tab.id === activeId
          const closable = tab.kind !== 'home'
          return (
            <div className="nav-item" role="presentation" key={tab.id} ref={active ? activeRef : undefined}>
              <div
                className={`nav-link${closable ? '' : ' erp-tab-home'}${active ? ' active' : ''}${dragId === tab.id ? ' erp-tab-dragging' : ''}${dropId === tab.id ? (dropSide === 'after' ? ' erp-tab-drop-after' : ' erp-tab-drop-target') : ''}`}
                role="tab"
                aria-selected={active}
                aria-label={tab.label}
                tabIndex={active ? 0 : -1}
                data-tab-id={tab.id}
                title={tab.label}
                draggable={closable && Boolean(onReorder)}
                onClick={() => {
                  if (Date.now() < suppressClickRef.current) return
                  onActivate(tab.id)
                }}
                onPointerEnter={() => onPreload?.(tab.id)}
                onPointerDown={(event) => { if (event.button === 0) onPreload?.(tab.id) }}
                onFocus={() => onPreload?.(tab.id)}
                onAuxClick={(event) => handleAuxClick(event, tab.id)}
                onKeyDown={(event) => handleKeyDown(event, index)}
                onDragStart={(event) => startDrag(event, tab)}
                onDragOver={(event) => dragOverTab(event, tab)}
                onDragLeave={(event) => dragLeaveTab(event, tab)}
                onDrop={(event) => dropOnTab(event, tab)}
                onDragEnd={resetDrag}
                onContextMenu={(event) => {
                  event.preventDefault()
                  openMenuAt(event.clientX, event.clientY, tab.id)
                }}
              >
                <span className="erp-tab-label"><TabTitle tab={tab} /></span>
                {dirtyIds.has(tab.id) && <span className="erp-tab-dirty" role="img" aria-label="有未保存的改动" />}
                {closable && (
                  <button
                    type="button"
                    className="erp-tab-close"
                    aria-label={`关闭标签 ${tab.label}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      onClose(tab.id)
                    }}
                  >
                    <IconClose size={13} />
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
      <div className="erp-tabbar-tail">
        <button
          ref={switcherButtonRef}
          type="button"
          className="erp-tab-switcher"
          aria-label={`全部标签（${tabs.length} 个）`}
          aria-haspopup="dialog"
          aria-expanded={Boolean(switcher)}
          aria-controls={switcher ? 'erp-tab-switcher' : undefined}
          title={`全部标签（${tabs.length} 个）· Alt+1..9 直达`}
          onClick={() => {
            if (switcher) setSwitcher(null)
            else openSwitcher()
          }}
        >
          <IconTabs size={16} stroke={1.8} aria-hidden="true" />
          <span className="erp-tab-switcher-count">{tabCountLabel}</span>
        </button>
      </div>
      {menu && (() => {
        const menuTab = tabs.find((tab) => tab.id === menu.tabId)
        const menuIndex = menuTab ? tabs.findIndex((tab) => tab.id === menuTab.id) : -1
        const homePinned = tabs.some((tab) => tab.kind === 'home')
        // 首页不可关闭，也不计入"可关闭的其它标签"；排序同样绕开首页
        const closableOthers = tabs.filter((tab) => tab.id !== menu.tabId && tab.kind !== 'home').length
        const closableAny = tabs.filter((tab) => tab.kind !== 'home').length
        const canMoveLeft = Boolean(onReorder && menuTab && menuTab.kind !== 'home'
          && menuIndex > (homePinned ? 1 : 0))
        const canMoveRight = Boolean(onReorder && menuTab && menuTab.kind !== 'home'
          && menuIndex >= 0 && menuIndex < tabs.length - 1)
        return (
          <div
            className="erp-menu-context-menu"
            role="menu"
            aria-label="标签操作"
            style={{ left: menu.x, top: menu.y }}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              role="menuitem"
              disabled={!canMoveLeft}
              onClick={() => {
                if (!menuTab || !onReorder) return
                setMenu(null)
                onReorder(menuTab.id, tabs[menuIndex - 1].id)
              }}
            >
              <IconMoveLeft size={14} stroke={1.8} aria-hidden="true" />
              <span>左移</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!canMoveRight}
              onClick={() => {
                if (!menuTab || !onReorder) return
                setMenu(null)
                onReorder(menuTab.id, tabs[menuIndex + 1].id)
              }}
            >
              <IconMoveRight size={14} stroke={1.8} aria-hidden="true" />
              <span>右移</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={!menuTab || menuTab.kind === 'home'}
              onClick={() => { setMenu(null); onClose(menu.tabId) }}
            >
              <IconClose size={14} stroke={1.8} aria-hidden="true" />
              <span>关闭当前</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={closableOthers === 0}
              onClick={() => { setMenu(null); onCloseOthers(menu.tabId) }}
            >
              <IconCloseOthers size={14} stroke={1.8} aria-hidden="true" />
              <span>关闭其它</span>
            </button>
            <button
              type="button"
              role="menuitem"
              disabled={closableAny === 0}
              onClick={() => { setMenu(null); onCloseAll() }}
            >
              <IconCloseAll size={14} stroke={1.8} aria-hidden="true" />
              <span>关闭全部</span>
            </button>
          </div>
        )
      })()}
      {switcher && (
        <div
          ref={switcherRef}
          id="erp-tab-switcher"
          className="erp-tab-switcher-menu"
          role="dialog"
          aria-label="全部标签"
          style={{ left: switcher.left, top: switcher.top, width: switcher.width }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="erp-tab-switcher-search">
            <IconSearch size={14} stroke={1.8} aria-hidden="true" />
            <input
              ref={searchRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleSwitcherKeyDown}
              placeholder="搜索标签…"
              aria-label="搜索标签"
            />
            <span className="erp-tab-switcher-total">{visibleCount === tabs.length ? `${tabs.length} 个` : `${visibleCount}/${tabs.length}`}</span>
          </div>
          <div className="erp-tab-switcher-list" role="list" aria-label="已打开标签">
            {visibleTabs.length === 0 ? (
              <div className="erp-tab-switcher-empty">没有匹配的标签</div>
            ) : visibleTabs.map((tab) => (
              // 总览列表可能很长：只在按下时预热，避免鼠标扫过整列时把几十个页面一起挂起来
              <div
                key={tab.id}
                className={`erp-tab-switcher-item${tab.id === activeId ? ' active' : ''}${tab.id === highlightId ? ' focus' : ''}`}
                data-tab-row={tab.id}
                role="listitem"
                onPointerDown={() => onPreload?.(tab.id)}
              >
                <button
                  type="button"
                  className="erp-tab-switcher-open"
                  aria-current={tab.id === activeId ? 'page' : undefined}
                  aria-label={tab.label}
                  title={tab.label}
                  onClick={() => activateFromSwitcher(tab.id)}
                >
                  <span className="erp-tab-switcher-label">
                    <span className="erp-tab-label"><TabTitle tab={tab} /></span>
                  </span>
                  {dirtyIds.has(tab.id) && <span className="erp-tab-dirty" role="img" aria-label="有未保存的改动" />}
                </button>
                {tab.kind !== 'home' && (
                  <button
                    type="button"
                    className="erp-tab-switcher-close"
                    aria-label={`关闭标签 ${tab.label}`}
                    onClick={() => onClose(tab.id)}
                  >
                    <IconClose size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
          <div className="erp-tab-switcher-footer">
            <span>共 {tabs.length} 个标签</span>
            <div className="erp-tab-switcher-actions">
              <button
                type="button"
                disabled={tabs.filter((tab) => tab.id !== activeId && tab.kind !== 'home').length === 0}
                onClick={() => { setSwitcher(null); onCloseOthers(activeId) }}
              >
                关闭其它
              </button>
              <button
                type="button"
                disabled={tabs.filter((tab) => tab.kind !== 'home').length === 0}
                onClick={() => { setSwitcher(null); onCloseAll() }}
              >
                关闭全部
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
