import { IconAlertTriangle, IconInfoCircle } from '@tabler/icons-react'
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button } from './Button'
import { ConfirmContext, type ConfirmFn, type ConfirmOptions, type ConfirmVariant } from './confirmContext'
import { Modal } from './Modal'

export interface ConfirmDialogProps {
  /** 默认 true；由 ConfirmProvider 条件渲染时无需传。 */
  open?: boolean
  title: string
  message?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  variant?: ConfirmVariant
  /** 外部异步动作进行中：禁用两个按钮并让确认按钮显示 spinner。 */
  loading?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/** 受控确认框：需要自己管理状态时直接用；一般场景用 useConfirm 更省事。 */
export function ConfirmDialog({
  open = true,
  title,
  message,
  confirmLabel = '确定',
  cancelLabel = '取消',
  variant = 'primary',
  loading = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const messageId = useId()

  if (!open) return null

  return (
    <Modal
      title={title}
      onClose={onCancel}
      role="alertdialog"
      ariaLabel={title}
      ariaDescribedBy={message != null ? messageId : undefined}
      dialogClassName="erp-confirm-dialog"
      footer={(
        <>
          {/* 取消是安全默认：打开即聚焦，Esc 也走取消（焦点循环/Esc 由 Modal 基座统一提供） */}
          <Button variant="secondary" onClick={onCancel} disabled={loading} autoFocus>
            {cancelLabel}
          </Button>
          <Button
            variant={variant === 'danger' ? 'danger' : variant === 'warning' ? 'warning' : 'primary'}
            onClick={onConfirm}
            loading={loading}
          >
            {confirmLabel}
          </Button>
        </>
      )}
    >
      <div className="erp-confirm-body">
        <span className={`erp-confirm-icon is-${variant}`} aria-hidden="true">
          {variant === 'danger' || variant === 'warning' ? <IconAlertTriangle size={18} /> : <IconInfoCircle size={18} />}
        </span>
        {message != null ? <div id={messageId} className="erp-confirm-message">{message}</div> : null}
      </div>
    </Modal>
  )
}

interface PendingConfirm {
  id: number
  options: ConfirmOptions
  resolve: (confirmed: boolean) => void
}

let confirmSeq = 0

/**
 * 全局确认队列：同一时刻只显示一个确认框，后到的排队；
 * 每个 confirm() 返回 Promise<boolean>，确认 true、取消 / Esc / 关闭 false。
 */
export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [pending, setPending] = useState<PendingConfirm | null>(null)
  const pendingRef = useRef<PendingConfirm | null>(null)
  const queueRef = useRef<PendingConfirm[]>([])

  const show = useCallback((next: PendingConfirm | null) => {
    pendingRef.current = next
    setPending(next)
  }, [])

  const confirm = useCallback<ConfirmFn>((options) => new Promise<boolean>((resolve) => {
    confirmSeq += 1
    const item = { id: confirmSeq, options, resolve }
    if (pendingRef.current) queueRef.current.push(item)
    else show(item)
  }), [show])

  const settle = useCallback((confirmed: boolean) => {
    const current = pendingRef.current
    if (!current) return
    current.resolve(confirmed)
    show(queueRef.current.shift() ?? null)
  }, [show])

  useEffect(() => () => {
    pendingRef.current?.resolve(false)
    pendingRef.current = null
    for (const item of queueRef.current) item.resolve(false)
    queueRef.current = []
  }, [])

  return (
    <ConfirmContext.Provider value={confirm}>
      {children}
      <ConfirmDialog
        key={pending?.id ?? 'idle'}
        open={pending != null}
        title={pending?.options.title ?? ''}
        message={pending?.options.message}
        confirmLabel={pending?.options.confirmLabel}
        cancelLabel={pending?.options.cancelLabel}
        variant={pending?.options.variant ?? 'primary'}
        onCancel={() => settle(false)}
        onConfirm={() => settle(true)}
      />
    </ConfirmContext.Provider>
  )
}
