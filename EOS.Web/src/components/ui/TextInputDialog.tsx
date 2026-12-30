import { useId, useState } from 'react'
import { Button } from './Button'
import { Modal } from './Modal'

export interface TextInputDialogProps {
  title: string
  /** 输入框上方的字段名；不给则只靠标题说明 */
  label?: string
  initialValue?: string
  placeholder?: string
  /** 输入框下方的说明（如「留空 = 无分节」） */
  hint?: string
  confirmLabel?: string
  cancelLabel?: string
  maxLength?: number
  /** 是否允许提交空值；默认不允许（空值时确认按钮禁用） */
  allowEmpty?: boolean
  onSubmit: (value: string) => void
  onCancel: () => void
}

/**
 * 单行文本输入弹窗：`window.prompt` 的统一替代。
 *
 * 视觉与键盘行为跟随 Modal 基座（Esc 取消、焦点陷阱、打开即聚焦），
 * Enter 提交；提交值统一 trim，空值是否放行由 `allowEmpty` 决定。
 * 调用方按需条件渲染即可，每次打开都是新实例（初始值不会被上一次输入污染）。
 */
export function TextInputDialog({
  title,
  label,
  initialValue = '',
  placeholder,
  hint,
  confirmLabel = '确定',
  cancelLabel = '取消',
  maxLength,
  allowEmpty = false,
  onSubmit,
  onCancel,
}: TextInputDialogProps) {
  const [value, setValue] = useState(initialValue)
  const inputId = useId()
  const trimmed = value.trim()
  const canSubmit = allowEmpty || trimmed.length > 0

  const submit = () => {
    if (canSubmit) onSubmit(trimmed)
  }

  return (
    <Modal
      title={title}
      onClose={onCancel}
      dialogClassName="erp-input-dialog"
      footer={(
        <>
          <Button variant="secondary" onClick={onCancel}>{cancelLabel}</Button>
          <Button variant="primary" onClick={submit} disabled={!canSubmit}>{confirmLabel}</Button>
        </>
      )}
    >
      <form onSubmit={(event) => { event.preventDefault(); submit() }}>
        {label ? <label className="form-label" htmlFor={inputId}>{label}</label> : null}
        <input
          id={inputId}
          className="form-control"
          value={value}
          autoFocus
          placeholder={placeholder}
          maxLength={maxLength}
          onChange={(event) => setValue(event.target.value)}
        />
        {hint ? <div className="form-hint">{hint}</div> : null}
      </form>
    </Modal>
  )
}
