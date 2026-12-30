import type { ChangeEvent } from 'react'

export interface ErpBooleanSwitchProps {
  checked: boolean
  label: string
  disabled?: boolean
  invalid?: boolean
  /** 是否显示“是/否”状态文字；电子表格单元格使用纯开关时传 false。 */
  showState?: boolean
  /** 是否在开关旁显示可见的选项文案（复合格选项组使用；普通字段只在 aria-label 里带）。 */
  showLabel?: boolean
  /** 紧凑模式：按开关轨道高度收窄，不撑高表格行。 */
  compact?: boolean
  onChange?: (checked: boolean) => void
  className?: string
}

/**
 * 统一布尔控件：Tabler form-switch。
 *
 * 表单主字段带“是/否”状态文字；电子表格/明细格使用 compact + showState=false，
 * 只保留开关本身，行高跟随父级控件行或表格单元格。切换仍提交 1/0，由调用方映射。
 */
export function ErpBooleanSwitch({
  checked,
  label,
  disabled = false,
  invalid = false,
  showState = true,
  showLabel = false,
  compact = false,
  onChange,
  className = '',
}: ErpBooleanSwitchProps) {
  const classes = [
    'form-check',
    'form-switch',
    'erp-boolean-switch',
    disabled ? 'is-disabled' : '',
    compact ? 'is-compact' : '',
    showLabel ? 'has-label' : '',
    className,
  ].filter(Boolean).join(' ')

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange?.(event.target.checked)
  }

  return (
    <label className={classes}>
      <input
        type="checkbox"
        role="switch"
        className={`form-check-input erp-boolean-switch-input${invalid ? ' is-invalid' : ''}`}
        checked={checked}
        disabled={disabled}
        aria-label={label}
        onChange={handleChange}
      />
      {showState ? (
        <span
          className={`form-check-label erp-boolean-state${checked ? ' is-on' : ' is-off'}`}
          aria-hidden="true"
        >
          {checked ? '是' : '否'}
        </span>
      ) : null}
      {showLabel ? <span className="erp-boolean-label">{label}</span> : null}
    </label>
  )
}
