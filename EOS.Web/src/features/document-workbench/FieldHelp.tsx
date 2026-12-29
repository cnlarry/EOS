import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

/**
 * 字段帮助（FIELDS.F_HELP）：主表字段标签后的 "?"。
 * 点击开合、点外/Esc 收起（Esc 焦点归还按钮）；弹层挂 body 并按视口定位（下缘不够翻到上方）。
 * 文本按纯文本 pre-wrap 渲染，不解析 HTML。
 */
export function FieldHelp({ help, label }: { help: string; label: string }) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const popoverRef = useRef<HTMLDivElement | null>(null)
  const popoverId = useId()

  useLayoutEffect(() => {
    if (!open) return
    const trigger = triggerRef.current
    const popover = popoverRef.current
    if (!trigger || !popover) return
    const rect = trigger.getBoundingClientRect()
    const width = popover.offsetWidth
    const height = popover.offsetHeight
    const margin = 8
    const left = Math.max(margin, Math.min(rect.left, window.innerWidth - width - margin))
    const below = rect.bottom + 6
    const placement = below + height <= window.innerHeight - margin ? 'down' : 'up'
    const top = placement === 'down' ? below : Math.max(margin, rect.top - height - 6)
    popover.dataset.placement = placement
    popover.style.left = `${left}px`
    popover.style.top = `${top}px`
    popover.style.visibility = 'visible'
  }, [open, help])

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.stopPropagation()
      setOpen(false)
      triggerRef.current?.focus()
    }
    document.addEventListener('mousedown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [open])

  const text = help.trim()
  if (!text) return null

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="erp-field-help-trigger"
        aria-label={`查看「${label}」说明`}
        aria-expanded={open}
        aria-controls={open ? popoverId : undefined}
        title="查看字段说明"
        onClick={event => {
          event.preventDefault()
          event.stopPropagation()
          setOpen(value => !value)
        }}
      >
        ?
      </button>
      {open && createPortal(
        <div
          ref={popoverRef}
          id={popoverId}
          role="note"
          className="erp-field-help-popover"
          style={{ left: 0, top: 0, visibility: 'hidden' }}
        >
          {text}
        </div>,
        document.body,
      )}
    </>
  )
}
