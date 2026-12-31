import type { CSSProperties, KeyboardEvent, ReactNode } from 'react'
import { Button } from '../ui/Button'

export interface ErpPickerInputProps {
  /** 输入框 id：与外部 `<label htmlFor>` 对应 */
  id?: string
  value: string
  placeholder?: string
  /** 无外部 label 时的可访问名 */
  ariaLabel?: string
  /**
   * 选入型默认只读：值只能由右侧动作按钮选入，键盘 Backspace / Delete 整值清空。
   * 仅当字段确需手工编辑（如可手动改写的过滤条件）时才传 false，此时按键恢复普通编辑语义。
   */
  readOnly?: boolean
  onChange?: (value: string) => void
  /**
   * 只读态按 Backspace / Delete 的删除粒度：
   * - `whole`（默认）：整值清空（单选选择器）；
   * - `token`：按 `tokenSeparator` 逐项删除末位一个字段（多选字段列表，不逐字母）。
   */
  deleteMode?: 'whole' | 'token'
  /** `token` 模式的字段分隔符（默认 `;`） */
  tokenSeparator?: string
  /** 只读态整值清空 / 逐项删除回调，参数为删除后的值（`whole` 恒为空串）；替代独立「清除」按钮 */
  onClear?: (nextValue: string) => void
  /** 点击贴合在右侧的图标动作按钮（打开选择器 / 构建器） */
  onPick: () => void
  /** 动作按钮图标（建议 16px） */
  actionIcon: ReactNode
  /** 动作按钮的可访问名，同时作为默认 title */
  actionLabel: string
  actionTitle?: string
  /** 仅禁用动作按钮（输入框仍可查看/聚焦） */
  actionDisabled?: boolean
  /** 整控件禁用（输入框 + 动作按钮） */
  disabled?: boolean
  /** sm=32px（对齐 form-control-sm，默认）；md=40px（对齐默认档 form-control 的弹窗表单） */
  size?: 'sm' | 'md'
  className?: string
  inputClassName?: string
  style?: CSSProperties
}

/**
 * 选入型输入（选择器 / 构建器统一契约）：文本控件 + 紧贴右侧的图标动作按钮，不单列「选择…」文字按钮与「清除」按钮。
 *
 * 几何与圆角复用统一表单选择器的贴合规则（`.erp-control-row:has(> .erp-chooser-btn)`）：
 * 控件右侧两角与按钮左侧两角为直角，按钮保留右侧圆角，边框重叠 1px。输入框与按钮强制同高
 * （sm=32 / md=40，对齐原生输入框高度），按钮为同高同宽的正方形，二者边框同色无投影。
 * 只读选入型在控件内按 Backspace / Delete 删值（`deleteMode='whole'` 整值清空，
 * `deleteMode='token'` 按分隔符逐字段删除），替代独立「清除」按钮；动作按钮为纯图标，
 * 悬停 `title` 与 `aria-label` 承担完整动作名。
 */
export function ErpPickerInput({
  id,
  value,
  placeholder,
  ariaLabel,
  readOnly = true,
  onChange,
  onClear,
  deleteMode = 'whole',
  tokenSeparator = ';',
  onPick,
  actionIcon,
  actionLabel,
  actionTitle,
  actionDisabled = false,
  disabled = false,
  size = 'sm',
  className,
  inputClassName,
  style,
}: ErpPickerInputProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!readOnly || disabled || !onClear) return
    if (event.key !== 'Backspace' && event.key !== 'Delete') return
    event.preventDefault()
    event.stopPropagation()
    if (value === '') return
    if (deleteMode === 'token') {
      const tokens = value.split(tokenSeparator).map(part => part.trim()).filter(Boolean)
      if (tokens.length === 0) return
      tokens.pop()
      onClear(tokens.join(tokenSeparator))
      return
    }
    onClear('')
  }
  const inputClass = [
    'form-control',
    size === 'md' ? '' : 'form-control-sm',
    inputClassName ?? '',
  ].filter(Boolean).join(' ')
  return (
    <div
      className={`d-flex erp-control-row erp-picker-input${size === 'md' ? ' is-md' : ''}${className ? ` ${className}` : ''}`}
      style={style}
    >
      <input
        id={id}
        className={inputClass}
        value={value}
        placeholder={placeholder}
        readOnly={readOnly}
        disabled={disabled}
        aria-label={ariaLabel}
        onKeyDown={handleKeyDown}
        onChange={readOnly || !onChange ? undefined : event => onChange(event.target.value)}
      />
      <Button
        size={size}
        variant="secondary"
        iconOnly
        className="erp-chooser-btn"
        icon={actionIcon}
        aria-label={actionLabel}
        title={actionTitle ?? actionLabel}
        disabled={disabled || actionDisabled}
        onClick={onPick}
      />
    </div>
  )
}
