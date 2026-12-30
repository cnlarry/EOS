import { createContext, useContext, type ReactNode } from 'react'

export type ConfirmVariant = 'primary' | 'warning' | 'danger'

export interface ConfirmOptions {
  /** 弹窗标题，必填：确认框要让人一眼看出在确认哪件事。 */
  title: string
  /** 补充说明；不可逆后果写在这里，不要只放在标题里。 */
  message?: ReactNode
  /** 确认按钮文字，默认「确定」；破坏性操作建议写成「删除」「停用」等具体动作。 */
  confirmLabel?: string
  /** 取消按钮文字，默认「取消」。 */
  cancelLabel?: string
  /** primary 用于普通确认，warning 用于会改变状态但可恢复的操作，danger 用于删除/停用/覆盖等不可逆操作。 */
  variant?: ConfirmVariant
}

/** 返回 true 表示用户确认；取消、Esc、关闭均返回 false。 */
export type ConfirmFn = (options: ConfirmOptions) => Promise<boolean>

export const ConfirmContext = createContext<ConfirmFn | null>(null)

export function useConfirm() {
  const context = useContext(ConfirmContext)
  if (!context) throw new Error('useConfirm must be used within ConfirmProvider')
  return context
}
