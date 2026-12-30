import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref } from 'react'

/**
 * 统一弹窗基础组件：
 * 原 22 文件各自手写 `modal modal-blur show d-block` 壳（header/btn-close/aria 重复），
 * 收敛到本组件；支持标准三段（header/body/footer）、尺寸与滚动。
 *
 * 无障碍行为在基座统一给：Esc 关闭、Tab/Shift+Tab 焦点循环、打开期间锁页面滚动、
 * 关闭后把焦点还给打开它的元素。选择器弹窗叠加高级查询/选择列时只有最上层响应键盘。
 */
export interface ModalProps {
  title: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  size?: 'sm' | 'lg' | 'xl'
  scrollable?: boolean
  ariaLabel?: string
  /** 自定义 dialog 类（存量弹窗如 erp-dialog-md/lg、erp-chooser-dialog 等，C6 迁移期兼容）。 */
  dialogClassName?: string
  /** dialog 内联样式：按配置给固定宽高（如统一表单的弹窗打开方式）。 */
  dialogStyle?: CSSProperties
  /** body 内联样式（存量弹窗如审批历史 maxHeight 滚动）。 */
  bodyStyle?: CSSProperties
  /** 语义：普通弹窗为 dialog；破坏性确认用 alertdialog。 */
  role?: 'dialog' | 'alertdialog'
  /** 正文说明元素 id，供 aria-describedby 关联。 */
  ariaDescribedBy?: string
  /** 内容区引用：确认框等需要把焦点限制在弹窗内。 */
  contentRef?: Ref<HTMLDivElement>
  /** 允许拖动右下角调整窗口大小；尺寸仍由 dialogStyle 控制，拖拽中只在本组件内实时预览。 */
  resizable?: boolean
  /** 拖拽结束（pointerup）时回传最终尺寸，由调用方持久化。 */
  onResizeEnd?: (size: { width: number; height: number }) => void
  /** 双击标题栏恢复初始尺寸；由调用方把 dialogStyle 改回初始值。 */
  onResetSize?: () => void
}

/** 可调整大小弹窗的兜底下限（与统一表单服务端的 240×200 口径一致）。 */
const RESIZE_MIN_WIDTH = 240
const RESIZE_MIN_HEIGHT = 200
/** 窗体与视口的最小留白（左右/上下合计 32px）。 */
const RESIZE_VIEWPORT_MARGIN = 32

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',')

/** 已打开的弹窗内容区，后进先出：只有最上层响应 Esc / Tab。 */
const openStack: HTMLElement[] = []
/** 页面滚动锁：嵌套弹窗共用一把锁，内层关闭不能把外层的锁一起解掉。 */
let scrollLockCount = 0
let bodyOverflowBeforeLock = ''
let bodyPaddingRightBeforeLock = ''

function focusableIn(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    .filter((element) => element.getAttribute('aria-hidden') !== 'true')
}

function topmostModal(): HTMLElement | null {
  return openStack.length > 0 ? openStack[openStack.length - 1] : null
}

function lockPageScroll(): void {
  if (scrollLockCount === 0) {
    bodyOverflowBeforeLock = document.body.style.overflow
    bodyPaddingRightBeforeLock = document.body.style.paddingRight
    // 滚动条消失会让固定外壳横向跳一下，用等宽内边距补回来（异常大的差值不补）
    const scrollbarGap = window.innerWidth - document.documentElement.clientWidth
    document.body.style.overflow = 'hidden'
    if (scrollbarGap > 0 && scrollbarGap < 64) {
      document.body.style.paddingRight = `${scrollbarGap}px`
    }
  }
  scrollLockCount += 1
}

function unlockPageScroll(): void {
  scrollLockCount = Math.max(0, scrollLockCount - 1)
  if (scrollLockCount > 0) return
  document.body.style.overflow = bodyOverflowBeforeLock
  document.body.style.paddingRight = bodyPaddingRightBeforeLock
}

export function Modal({
  title,
  onClose,
  children,
  footer,
  size,
  scrollable,
  ariaLabel,
  dialogClassName,
  dialogStyle,
  bodyStyle,
  role = 'dialog',
  ariaDescribedBy,
  contentRef,
  resizable = false,
  onResizeEnd,
  onResetSize,
}: ModalProps) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const resizeCleanupRef = useRef<(() => void) | null>(null)
  /** 手柄上的双击检测：pointerdown 被 preventDefault 后兼容 dblclick 可能不触发，自己记时间兜底。 */
  const resizeDownAtRef = useRef<number | null>(null)
  // 拖拽期间只在本组件内实时预览尺寸：父级表单页很大，逐帧 setState 会把整页重渲染；
  // 松手后才回传最终尺寸，父级更新 dialogStyle 后这里的 liveSize 自动让位。
  const [liveSize, setLiveSize] = useState<{ width: number; height: number } | null>(null)
  useEffect(() => {
    setLiveSize(null)
  }, [dialogStyle?.width, dialogStyle?.height])
  useEffect(() => () => {
    resizeCleanupRef.current?.()
  }, [])
  // 打开它的元素必须在**首次渲染**时记下：React 的 autoFocus 在 commit 阶段就会抢走焦点，
  // 等到 effect 里再读 activeElement 已经变成弹窗内的控件，关闭时就还不回去了。
  const previousFocusRef = useRef<HTMLElement | null | undefined>(undefined)
  if (previousFocusRef.current === undefined) {
    previousFocusRef.current = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
  }
  // 调用方常直接传内联箭头函数；事件监听只注册一次，用 ref 取最新回调
  const onCloseRef = useRef(onClose)
  useEffect(() => {
    onCloseRef.current = onClose
  }, [onClose])

  const setContentRef = useCallback((node: HTMLDivElement | null) => {
    containerRef.current = node
    if (typeof contentRef === 'function') contentRef(node)
    else if (contentRef) (contentRef as { current: HTMLDivElement | null }).current = node
  }, [contentRef])

  useEffect(() => {
    const container = containerRef.current
    if (!container) return undefined
    openStack.push(container)
    lockPageScroll()
    const previous = previousFocusRef.current

    // 初始焦点：显式 data-autofocus > 正文首个可聚焦控件 > 关闭按钮 > 容器本身。
    // 调用方已经自动聚焦（React autoFocus / 弹窗内部控件）时不抢焦点。
    if (!container.contains(document.activeElement)) {
      const body = container.querySelector<HTMLElement>('.modal-body')
      const preferred = container.querySelector<HTMLElement>('[data-autofocus]')
        ?? (body ? focusableIn(body)[0] : null)
        ?? focusableIn(container)[0]
        ?? container
      preferred.focus()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (topmostModal() !== container) return
      if (event.key === 'Escape') {
        event.preventDefault()
        onCloseRef.current()
        return
      }
      if (event.key !== 'Tab') return
      const items = focusableIn(container)
      if (items.length === 0) {
        event.preventDefault()
        container.focus()
        return
      }
      const first = items[0]
      const last = items[items.length - 1]
      const focused = document.activeElement
      if (event.shiftKey) {
        if (focused === first || !container.contains(focused)) {
          event.preventDefault()
          last.focus()
        }
      } else if (focused === last || !container.contains(focused)) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      const index = openStack.lastIndexOf(container)
      if (index >= 0) openStack.splice(index, 1)
      unlockPageScroll()
      // 打开它的元素还在页面上才还焦点；已被卸载时交给浏览器处理
      if (previous?.isConnected) previous.focus()
    }
  }, [])

  /** 右下角拖拽：只改本组件的 liveSize，松手时把最终尺寸交给调用方持久化。 */
  const startResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!resizable || (event.button != null && event.button !== 0)) return
    // 手柄上的双击恢复初始尺寸。pointerdown 的 preventDefault 会吞掉兼容 dblclick，
    // 所以这里按两次 pointerdown 的间隔自行判定，不依赖浏览器是否补发 dblclick。
    const now = Date.now()
    const lastDownAt = resizeDownAtRef.current
    resizeDownAtRef.current = now
    if (onResetSize && lastDownAt != null && now - lastDownAt <= 350) {
      resizeDownAtRef.current = null
      onResetSize()
      return
    }
    const dialog = dialogRef.current
    if (!dialog) return
    event.preventDefault()
    event.stopPropagation()
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId)
    } catch {
      // 无活动指针/环境不支持时仍靠 window 监听完成拖拽
    }
    const rect = dialog.getBoundingClientRect()
    const startX = event.clientX
    const startY = event.clientY
    const startWidth = rect.width
    const startHeight = rect.height
    let moved = false
    let last = { width: Math.round(startWidth), height: Math.round(startHeight) }
    const onMove = (moveEvent: PointerEvent) => {
      const maxWidth = Math.max(RESIZE_MIN_WIDTH, window.innerWidth - RESIZE_VIEWPORT_MARGIN)
      const maxHeight = Math.max(RESIZE_MIN_HEIGHT, window.innerHeight - RESIZE_VIEWPORT_MARGIN)
      const width = Math.min(Math.max(RESIZE_MIN_WIDTH, startWidth + moveEvent.clientX - startX), maxWidth)
      const height = Math.min(Math.max(RESIZE_MIN_HEIGHT, startHeight + moveEvent.clientY - startY), maxHeight)
      // 真正拖动过就不再算“双击的第一下”，避免拖完马上点一下手柄被误判成双击复位
      if (!moved) resizeDownAtRef.current = null
      moved = true
      last = { width: Math.round(width), height: Math.round(height) }
      setLiveSize(last)
    }
    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onCancel)
      document.body.style.userSelect = ''
      resizeCleanupRef.current = null
    }
    const onUp = () => {
      cleanup()
      // 单纯点一下手柄不应产生一条尺寸偏好；只有真的拖动过才回传
      if (moved) onResizeEnd?.(last)
    }
    const onCancel = () => { cleanup(); setLiveSize(null) }
    document.body.style.userSelect = 'none'
    resizeCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onCancel)
  }

  const dialogClass = [
    'modal-dialog',
    'modal-dialog-centered',
    size ? `modal-${size}` : '',
    scrollable ? 'modal-dialog-scrollable' : '',
    dialogClassName,
  ].filter(Boolean).join(' ')
  const style = liveSize ? { ...dialogStyle, width: liveSize.width, height: liveSize.height } : dialogStyle
  return (
    <div className="modal modal-blur show d-block" role={role} aria-modal="true" aria-label={ariaLabel ?? title} aria-describedby={ariaDescribedBy}>
      <div ref={dialogRef} className={dialogClass} style={style}>
        <div className="modal-content" ref={setContentRef} tabIndex={-1}>
          <div
            className="modal-header"
            onDoubleClick={onResetSize ? event => { event.preventDefault(); onResetSize() } : undefined}
          >
            <h2 className="modal-title" title={onResetSize ? '双击标题栏或右下角手柄恢复初始大小' : undefined}>{title}</h2>
            <button
              type="button"
              className="btn-close"
              aria-label="关闭"
              onClick={onClose}
              onDoubleClick={event => event.stopPropagation()}
            />
          </div>
          <div className="modal-body erp-modal-body" style={bodyStyle}>{children}</div>
          {footer ? <div className="modal-footer">{footer}</div> : null}
          {resizable ? (
            <div
              className="erp-dialog-resize-handle"
              role="separator"
              aria-label="拖动调整窗口大小；双击恢复初始大小"
              title="拖动调整窗口大小；双击恢复初始大小"
              onPointerDown={startResize}
              onDoubleClick={onResetSize ? event => { event.stopPropagation(); onResetSize() } : undefined}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}
