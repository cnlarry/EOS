import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ErpPickerInput } from './ErpPickerInput'

describe('ErpPickerInput', () => {
  it('默认只读选入：输入框只读、动作按钮为纯图标并触发 onPick', () => {
    const onPick = vi.fn()
    const { container } = render(
      <ErpPickerInput
        id="table"
        value="COMPANY"
        onPick={onPick}
        actionIcon={<span>表</span>}
        actionLabel="选择操作主表"
      />,
    )
    const input = container.querySelector('input') as HTMLInputElement
    expect(input).toHaveValue('COMPANY')
    expect(input).toHaveAttribute('readonly')
    const action = screen.getByRole('button', { name: '选择操作主表' })
    expect(action).toHaveAttribute('title', '选择操作主表')
    expect(action).toHaveClass('erp-chooser-btn')
    expect(action).toHaveTextContent('表')
    fireEvent.click(action)
    expect(onPick).toHaveBeenCalledTimes(1)
  })

  it('只读态 Backspace / Delete 整值清空，且阻断外层按键处理', () => {
    const onClear = vi.fn()
    const outerKeyDown = vi.fn()
    render(
      <div onKeyDown={outerKeyDown}>
        <ErpPickerInput
          value="COMPANY"
          onPick={vi.fn()}
          onClear={onClear}
          actionIcon={<span>表</span>}
          actionLabel="选择操作主表"
        />
      </div>,
    )
    const input = document.querySelector('input') as HTMLInputElement
    fireEvent.keyDown(input, { key: 'Backspace' })
    fireEvent.keyDown(input, { key: 'Delete' })
    expect(onClear).toHaveBeenCalledTimes(2)
    expect(outerKeyDown).not.toHaveBeenCalled()
    // 其他按键不触发清空
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onClear).toHaveBeenCalledTimes(2)
  })

  it('值为空时按退格不触发清空回调', () => {
    const onClear = vi.fn()
    render(
      <ErpPickerInput
        value=""
        onPick={vi.fn()}
        onClear={onClear}
        actionIcon={<span>表</span>}
        actionLabel="选择操作主表"
      />,
    )
    fireEvent.keyDown(document.querySelector('input')!, { key: 'Backspace' })
    expect(onClear).not.toHaveBeenCalled()
  })

  it('禁用或未提供 onClear 时不触发清空，按钮可单独禁用', () => {
    const onClear = vi.fn()
    const { rerender } = render(
      <ErpPickerInput
        value="COMPANY"
        onPick={vi.fn()}
        onClear={onClear}
        disabled
        actionIcon={<span>表</span>}
        actionLabel="选择操作主表"
      />,
    )
    fireEvent.keyDown(document.querySelector('input')!, { key: 'Backspace' })
    expect(onClear).not.toHaveBeenCalled()
    expect(document.querySelector('input')).toBeDisabled()
    expect(screen.getByRole('button', { name: '选择操作主表' })).toBeDisabled()
    rerender(
      <ErpPickerInput
        value="COMPANY"
        onPick={vi.fn()}
        actionIcon={<span>表</span>}
        actionLabel="选择操作主表"
      />,
    )
    fireEvent.keyDown(document.querySelector('input')!, { key: 'Delete' })
    expect(onClear).not.toHaveBeenCalled()
  })

  it('可编辑模式按普通输入语义：退格不清空、输入走 onChange', () => {
    const onChange = vi.fn()
    const onClear = vi.fn()
    render(
      <ErpPickerInput
        value="A=1"
        readOnly={false}
        onChange={onChange}
        onClear={onClear}
        onPick={vi.fn()}
        actionIcon={<span>滤</span>}
        actionLabel="构建过滤条件"
      />,
    )
    const input = document.querySelector('input') as HTMLInputElement
    expect(input).not.toHaveAttribute('readonly')
    fireEvent.keyDown(input, { key: 'Backspace' })
    expect(onClear).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'A=2' } })
    expect(onChange).toHaveBeenCalledWith('A=2')
  })

  it('token 模式按分隔符逐字段删除（不整值清空）', () => {
    const onClear = vi.fn()
    const { rerender } = render(
      <ErpPickerInput
        value="C_ID;C_NAME;C_CODE"
        deleteMode="token"
        onPick={vi.fn()}
        onClear={onClear}
        actionIcon={<span>列</span>}
        actionLabel="选择关联列"
      />,
    )
    const input = () => document.querySelector('input') as HTMLInputElement
    fireEvent.keyDown(input(), { key: 'Backspace' })
    expect(onClear).toHaveBeenLastCalledWith('C_ID;C_NAME')
    rerender(
      <ErpPickerInput
        value="C_ID;C_NAME"
        deleteMode="token"
        onPick={vi.fn()}
        onClear={onClear}
        actionIcon={<span>列</span>}
        actionLabel="选择关联列"
      />,
    )
    fireEvent.keyDown(input(), { key: 'Delete' })
    expect(onClear).toHaveBeenLastCalledWith('C_ID')
  })

  it('md 档对齐默认档 form-control 高度，按钮可单独禁用', () => {
    render(
      <ErpPickerInput
        value=""
        size="md"
        actionDisabled
        onPick={vi.fn()}
        actionIcon={<span>表</span>}
        actionLabel="选择操作主表"
      />,
    )
    const wrapper = document.querySelector('.erp-picker-input') as HTMLElement
    expect(wrapper).toHaveClass('is-md')
    expect(wrapper.querySelector('input')).not.toHaveClass('form-control-sm')
    expect(screen.getByRole('button', { name: '选择操作主表' })).toBeDisabled()
  })
})
