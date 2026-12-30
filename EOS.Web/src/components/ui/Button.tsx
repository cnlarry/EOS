import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react'

/**
 * 按钮变体（语义，不是颜色自由取值）：
 * - primary：页面/弹窗主操作（保存、确认、查询）
 * - secondary：默认次操作（取消、工具按钮）
 * - danger：危险操作（删除、停用确认）
 * - warning：需要警示的待处理动作
 * - ghost：轻量工具/行内图标动作（工具栏、表格行操作）
 * - ghostDanger：轻量危险动作（清除、移除条件、行内删除）
 * - link：行内文字动作（全选/取消全选、添加条件）
 */
export type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'warning' | 'ghost' | 'ghostDanger' | 'link'

/**
 * 按钮尺寸（密度，不是随意高度）：
 * - xs：24px，明细卡标题栏、表格行内紧凑动作
 * - sm：30px，命令栏/表单工具栏（默认紧凑档）
 * - md：32px，页面级工具栏、弹窗底部主次操作（默认档）
 */
export type ButtonSize = 'xs' | 'sm' | 'md'

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  icon?: ReactNode
  /** 纯图标方形按钮（宽=高、无内边距）；必须同时提供 aria-label 或 title。 */
  iconOnly?: boolean
  loading?: boolean
}

export interface ButtonClassNameOptions {
  variant?: ButtonVariant
  size?: ButtonSize
  iconOnly?: boolean
}

/**
 * 统一按钮类名。供 Link / label 等不能渲染 `<button>` 的场景复用，
 * 禁止在页面里手写 `btn btn-*` 或自造按钮尺寸类。
 */
export function buttonClassName({
  variant = 'secondary',
  size = 'md',
  iconOnly = false,
}: ButtonClassNameOptions = {}): string {
  return [
    'btn',
    'erp-btn',
    `erp-btn-${variant}`,
    `erp-btn-${size}`,
    iconOnly ? 'erp-btn-icon' : '',
  ].filter(Boolean).join(' ')
}

/** 统一动作按钮；转发 ref 供 Tooltip 等需要测量触发元素的组件使用。 */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({
  children,
  className = '',
  variant = 'secondary',
  size = 'md',
  icon,
  iconOnly = false,
  loading = false,
  disabled,
  type = 'button',
  ...props
}, ref) {
  return (
    <button
      ref={ref}
      type={type}
      className={`${buttonClassName({ variant, size, iconOnly })} ${className}`.trim()}
      disabled={disabled || loading}
      {...props}
    >
      {loading ? <span className="spinner-border spinner-border-sm" aria-hidden="true" /> : icon}
      {children}
    </button>
  )
})
