import { IconAlertCircle, IconAlertTriangle, IconCircleCheck, IconInfoCircle, IconX } from '@tabler/icons-react'
import type { ReactNode } from 'react'

export type InlineAlertVariant = 'info' | 'success' | 'warning' | 'danger'

const VARIANT_ICONS: Record<InlineAlertVariant, ReactNode> = {
  info: <IconInfoCircle size={16} />,
  success: <IconCircleCheck size={16} />,
  warning: <IconAlertTriangle size={16} />,
  danger: <IconAlertCircle size={16} />,
}

export interface InlineAlertProps {
  /** 语义类型，对应 Tabler 的 alert 颜色。 */
  variant?: InlineAlertVariant
  /** 可选的加粗标题；正文放 children。 */
  title?: ReactNode
  children?: ReactNode
  /** 覆盖默认图标；传 false 不显示图标。 */
  icon?: ReactNode | false
  /** 是否显示右上角关闭按钮；需要同时传 onDismiss。 */
  dismissible?: boolean
  onDismiss?: () => void
  /** 紧凑模式：用于表单内、表格旁等空间有限的位置。 */
  compact?: boolean
  /** 默认 warning / danger 用 alert 播报，其余用 status；可显式覆盖。 */
  role?: 'alert' | 'status'
  className?: string
}

/**
 * 页内持续提示：与页面内容相关、需要一直看到的信息走这里。
 * 瞬时反馈用 Toast；需要用户决策的用 ConfirmDialog / Modal。
 */
export function InlineAlert({
  variant = 'info',
  title,
  children,
  icon,
  dismissible = false,
  onDismiss,
  compact = false,
  role,
  className = '',
}: InlineAlertProps) {
  const resolvedRole = role ?? (variant === 'warning' || variant === 'danger' ? 'alert' : 'status')
  const classes = [
    'alert',
    `alert-${variant}`,
    'erp-inline-alert',
    compact ? 'erp-inline-alert-compact' : '',
    className,
  ].filter(Boolean).join(' ')

  return (
    <div className={classes} role={resolvedRole}>
      {icon !== false && (
        <span className="erp-inline-alert-icon" aria-hidden="true">{icon ?? VARIANT_ICONS[variant]}</span>
      )}
      <div className="erp-inline-alert-content">
        {title != null && <div className="erp-inline-alert-title">{title}</div>}
        {children != null && <div className="erp-inline-alert-message">{children}</div>}
      </div>
      {dismissible && (
        <button type="button" className="erp-inline-alert-close" aria-label="关闭提示" onClick={onDismiss}>
          <IconX size={14} />
        </button>
      )}
    </div>
  )
}
