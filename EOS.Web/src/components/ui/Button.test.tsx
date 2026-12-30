import { createRef } from 'react'
import { describe, expect, it } from 'vitest'
import { render, screen } from '@testing-library/react'
import { Button, buttonClassName } from './Button'

describe('Button', () => {
  it('默认渲染为次要中号按钮并带 children', () => {
    render(<Button>确定</Button>)
    const button = screen.getByRole('button', { name: '确定' })
    expect(button).toHaveClass('btn', 'erp-btn', 'erp-btn-secondary', 'erp-btn-md')
    expect(button).toHaveAttribute('type', 'button')
    expect(button).toBeEnabled()
  })

  it('应用 primary 变体与 sm 尺寸', () => {
    render(<Button variant="primary" size="sm">保存</Button>)
    const button = screen.getByRole('button', { name: '保存' })
    expect(button).toHaveClass('erp-btn-primary', 'erp-btn-sm')
    expect(button).not.toHaveClass('erp-btn-md')
  })

  it('iconOnly 渲染方形图标按钮类', () => {
    render(<Button iconOnly aria-label="刷新" icon={<span data-testid="icon">i</span>} />)
    const button = screen.getByRole('button', { name: '刷新' })
    expect(button).toHaveClass('erp-btn-icon')
    expect(button.querySelector('[data-testid="icon"]')).toBeInTheDocument()
  })

  it('loading 时禁用并显示 spinner，不显示 icon', () => {
    render(
      <Button loading icon={<span data-testid="icon">i</span>}>提交</Button>,
    )
    const button = screen.getByRole('button', { name: '提交' })
    expect(button).toBeDisabled()
    expect(button.querySelector('.spinner-border')).toBeInTheDocument()
    expect(screen.queryByTestId('icon')).not.toBeInTheDocument()
  })

  it('合并传入的 className，并允许覆盖 type', () => {
    render(<Button className="w-100" type="submit">导出</Button>)
    const button = screen.getByRole('button', { name: '导出' })
    expect(button).toHaveClass('w-100')
    expect(button).toHaveAttribute('type', 'submit')
  })

  it('把 ref 转发到原生 button，供 Tooltip 测量触发元素', () => {
    const ref = createRef<HTMLButtonElement>()
    render(<Button ref={ref}>确定</Button>)
    expect(ref.current).toBe(screen.getByRole('button', { name: '确定' }))
  })

  it('buttonClassName 与组件输出一致，供 Link/label 复用', () => {
    expect(buttonClassName()).toBe('btn erp-btn erp-btn-secondary erp-btn-md')
    expect(buttonClassName({ variant: 'ghostDanger', size: 'xs', iconOnly: true }))
      .toBe('btn erp-btn erp-btn-ghostDanger erp-btn-xs erp-btn-icon')
  })
})
