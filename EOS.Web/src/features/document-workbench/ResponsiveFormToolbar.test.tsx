import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ErpCommandItem } from '../../components/common/ErpCommandBar'
import { ResponsiveFormToolbar, fitToolbarItemCount, selectToolbarActions } from './ResponsiveFormToolbar'

function items(onCopy = vi.fn()): ErpCommandItem[] {
  return [
    { action: 'back', label: '返回', onClick: vi.fn() },
    { action: 'new', label: '新增', onClick: vi.fn() },
    { action: 'copy', label: '复制', onClick: onCopy },
    { action: 'edit', label: '编辑', onClick: vi.fn() },
    { action: 'delete', label: '删除', onClick: vi.fn() },
  ]
}

describe('ResponsiveFormToolbar', () => {
  it('按可用宽度计算能放下的动作数；放不下时为「更多」预留宽度', () => {
    expect(fitToolbarItemCount([70, 70, 70], 300, 80)).toBe(3)
    expect(fitToolbarItemCount([70, 70, 70], 200, 80)).toBe(1)
    expect(fitToolbarItemCount([70], 0, 80)).toBe(0)
    expect(fitToolbarItemCount([], 200, 80)).toBe(0)
    // 连「返回 + 更多」都放不下时返回 0：只显示更多，返回进菜单
    expect(selectToolbarActions(['back', 'new'], [66, 66], 100, 66, new Set(['new']))).toEqual(new Set())
  })

  it('窄窗体优先保住返回与主干动作，低频动作按剩余宽度逐步放出', () => {
    const primary = new Set(['new', 'edit', 'delete', 'approve', 'deapprove'])
    const selected = selectToolbarActions(
      ['back', 'prior', 'next', 'new', 'edit', 'delete'],
      [60, 80, 80, 70, 70, 70],
      300,
      70,
      primary,
    )
    // 300 - 70(更多) - 12(间距) = 218：back 60 + new 70 + edit 70 = 216 放得下，delete 放不下
    expect(selected).toEqual(new Set(['back', 'new', 'edit']))
  })

  it('布局不可用时退回保守集：主干动作常显，其余进「更多」且可执行', () => {
    const onCopy = vi.fn()
    const { container } = render(
      <ResponsiveFormToolbar
        items={items(onCopy)}
        status={<span>已批核</span>}
        fallbackVisibleActions={new Set(['back', 'new', 'edit'])}
      />,
    )
    const visibleBar = container.querySelector('.erp-form-dialog-actions > [role="toolbar"]') as HTMLElement
    expect(within(visibleBar).getByRole('button', { name: '返回' })).toBeInTheDocument()
    expect(within(visibleBar).getByRole('button', { name: '新增' })).toBeInTheDocument()
    expect(within(visibleBar).getByRole('button', { name: '编辑' })).toBeInTheDocument()
    expect(within(visibleBar).queryByRole('button', { name: '复制' })).toBeNull()
    expect(screen.getByText('已批核')).toBeInTheDocument()

    const more = container.querySelector<HTMLButtonElement>('.erp-form-dialog-actions > button')
    expect(more).not.toBeNull()
    fireEvent.click(more!)
    const menu = screen.getByRole('menu', { name: '更多动作' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: /复制/ }))
    expect(onCopy).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('menu', { name: '更多动作' })).not.toBeInTheDocument()
  })

  it('弹窗方式挂 dialog 变体类名，整页方式不挂', () => {
    const page = render(<ResponsiveFormToolbar items={items()} status={null} fallbackVisibleActions={new Set(['back'])} />)
    expect(page.container.querySelector('.erp-form-toolbar-dialog-view')).toBeNull()
    page.unmount()
    const dialog = render(<ResponsiveFormToolbar items={items()} status={null} fallbackVisibleActions={new Set(['back'])} dialog />)
    expect(dialog.container.querySelector('.erp-form-toolbar-dialog-view')).not.toBeNull()
  })
})
