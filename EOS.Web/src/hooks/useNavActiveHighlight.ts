import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'

export interface NavActiveHighlightOptions {
  /** 菜单当前是否显示（搜索态、浮层态可关掉高亮块） */
  enabled?: boolean
  /** 侧栏拖拽等连续改宽期间关掉位移过渡，避免高亮块追着鼠标飘 */
  animate?: boolean
  /** 活动项选择器；默认侧栏菜单的 `.nav-link.active` */
  activeSelector?: string
  /** 分组属性名；同一分组内滑动、跨分组淡入；传 null 表示不分段、始终滑动 */
  groupAttribute?: string | null
  /** 活动项身份属性名；缺省依次回退 href、textContent */
  activeKeyAttribute?: string
}

/**
 * "当前项"高亮块：在滚动容器内绝对定位，跟随活动项。
 *
 * 默认用于纵向菜单：同一个顶层分组内切换时高亮块快速滑到新位置；跨顶层分组时
 * 不做滑动，直接在新位置淡入——层级变化较大时滑动会显得乱。
 * 横向标签栏可传 `groupAttribute: null`，让它始终横向滑动；活动项与容器由
 * `activeSelector` / `activeKeyAttribute` 指定。
 *
 * 高亮块放在滚动容器里，所以内容自身滚动时它会跟着走，不需要额外同步。
 * 布局变化（展开分组、折叠侧栏、标签增删改名）由 `layoutKey` 驱动重新测量；
 * 尺寸过渡另用 ResizeObserver 原位跟手，避免高亮块停在旧尺寸。
 */
export function useNavActiveHighlight(
  navRef: RefObject<HTMLElement | null>,
  layoutKey: string,
  {
    enabled = true,
    animate = true,
    activeSelector = '.nav-link.active',
    groupAttribute = 'data-menu-group',
    activeKeyAttribute,
  }: NavActiveHighlightOptions = {},
) {
  const markerRef = useRef<HTMLSpanElement | null>(null)
  /** 上一次活动项所属的顶层分组；undefined 表示还没定位过（首帧不做动画） */
  const previousGroupRef = useRef<string | null | undefined>(undefined)
  /** 上一次活动项本身；仅展开/收起分组导致的单纯位移不播放滑动 */
  const previousActiveKeyRef = useRef<string | null | undefined>(undefined)
  /** 只跟随尺寸变化重新定位，不参与分组过渡判定 */
  const repositionRef = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const nav = navRef.current
    const marker = markerRef.current
    if (!nav || !marker) return

    /** 按活动项当前位置落点；fadeIn 时先收掉再淡入，避免同帧透明度变化被合并 */
    const position = (motion: 'initial' | 'slide' | 'fade', fadeIn = false) => {
      const active = nav.querySelector<HTMLElement>(activeSelector)
      if (!active) return false
      const navRect = nav.getBoundingClientRect()
      const activeRect = active.getBoundingClientRect()
      marker.dataset.motion = motion
      if (fadeIn) marker.style.opacity = '0'
      marker.style.top = `${activeRect.top - navRect.top + nav.scrollTop}px`
      marker.style.left = `${activeRect.left - navRect.left + nav.scrollLeft}px`
      marker.style.width = `${activeRect.width}px`
      marker.style.height = `${activeRect.height}px`
      if (fadeIn) {
        // 强制读一次布局，否则同一帧内 opacity 0→1 会被浏览器合并成"没有动画"
        void marker.offsetWidth
      }
      marker.style.opacity = '1'
      return true
    }

    const hide = () => {
      marker.style.opacity = '0'
      marker.dataset.motion = 'none'
      previousGroupRef.current = null
      previousActiveKeyRef.current = null
    }

    if (!enabled) {
      hide()
      repositionRef.current = hide
      return
    }

    const active = nav.querySelector<HTMLElement>(activeSelector)
    if (!active) {
      hide()
      repositionRef.current = hide
      return
    }

    const groupId = groupAttribute
      ? active.closest<HTMLElement>(`[${groupAttribute}]`)?.getAttribute(groupAttribute) ?? null
      : null
    const activeKey = (activeKeyAttribute ? active.getAttribute(activeKeyAttribute) : null)
      ?? active.getAttribute('href')
      ?? active.textContent
      ?? ''
    const first = previousActiveKeyRef.current === undefined
    const activeChanged = !first && previousActiveKeyRef.current !== activeKey
    const sameGroup = !first && previousGroupRef.current === groupId

    if (first || !activeChanged || !animate) position('initial')
    else if (sameGroup) position('slide')
    else position('fade', true)

    previousGroupRef.current = groupId
    previousActiveKeyRef.current = activeKey
    repositionRef.current = () => {
      if (!position('initial')) hide()
    }
  }, [activeKeyAttribute, activeSelector, animate, enabled, groupAttribute, layoutKey, navRef])

  // 侧栏宽度是 200ms 过渡，布局 key 只变一次；这里持续跟着尺寸重新落点。
  useEffect(() => {
    const nav = navRef.current
    if (!nav || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => repositionRef.current())
    observer.observe(nav)
    return () => observer.disconnect()
  }, [navRef])

  return markerRef
}
