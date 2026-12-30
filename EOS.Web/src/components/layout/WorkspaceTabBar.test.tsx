import { fireEvent, render, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { WorkspaceTabBar } from './WorkspaceTabBar'
import type { WorkspaceTab } from './workspaceTabTypes'

function makeTab(id: string, url: string, label: string, kind: WorkspaceTab['kind'] = 'page'): WorkspaceTab {
  return {
    id,
    url,
    label,
    kind,
    key: kind === 'home' ? 'home' : `p:${url}`,
    mounted: true,
  }
}

function renderBar(options: { activeId?: string } = {}) {
  const tabs: WorkspaceTab[] = [
    makeTab('home', '/dashboard', '工作台', 'home'),
    makeTab('t1', '/p1', '页 1'),
    makeTab('t2', '/p2', '页 2'),
    makeTab('t3', '/p3', '页 3'),
  ]
  const handlers = {
    onActivate: vi.fn(),
    onPreload: vi.fn(),
    onClose: vi.fn(),
    onCloseOthers: vi.fn(),
    onCloseAll: vi.fn(),
    onReorder: vi.fn(),
  }
  render(
    <WorkspaceTabBar
      tabs={tabs}
      activeId={options.activeId ?? 't2'}
      dirtyIds={new Set(['t3'])}
      {...handlers}
    />,
  )
  return { tabs, ...handlers }
}

describe('WorkspaceTabBar', () => {
  it('全部标签总览：列出全部标签，搜索过滤后点击切换并收起', () => {
    const { onActivate } = renderBar()
    fireEvent.click(screen.getByRole('button', { name: '全部标签（4 个）' }))

    const dialog = screen.getByRole('dialog', { name: '全部标签' })
    expect(within(dialog).getAllByRole('listitem')).toHaveLength(4)

    fireEvent.change(within(dialog).getByRole('searchbox', { name: '搜索标签' }), { target: { value: '页 3' } })
    expect(within(dialog).getByText('页 3')).toBeInTheDocument()
    expect(within(dialog).queryByText('页 1')).not.toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: /^页 3/ }))
    expect(onActivate).toHaveBeenCalledWith('t3')
    expect(screen.queryByRole('dialog', { name: '全部标签' })).not.toBeInTheDocument()
  })

  it('全部标签总览：上下键移动高亮，回车切换', () => {
    const { onActivate } = renderBar()
    fireEvent.click(screen.getByRole('button', { name: '全部标签（4 个）' }))

    const search = screen.getByRole('searchbox', { name: '搜索标签' })
    // 打开时高亮当前活动标签（t2），向下移动到 t3
    fireEvent.keyDown(search, { key: 'ArrowDown' })
    fireEvent.keyDown(search, { key: 'Enter' })
    expect(onActivate).toHaveBeenCalledWith('t3')
  })

  it('全部标签总览：Esc 收起并把焦点还给入口按钮', () => {
    renderBar()
    const trigger = screen.getByRole('button', { name: '全部标签（4 个）' })
    fireEvent.click(trigger)
    fireEvent.keyDown(screen.getByRole('searchbox', { name: '搜索标签' }), { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: '全部标签' })).not.toBeInTheDocument()
    expect(trigger).toHaveFocus()
  })

  it('全部标签总览：底部批量关闭按当前活动标签执行', () => {
    const { onCloseOthers, onCloseAll } = renderBar()
    fireEvent.click(screen.getByRole('button', { name: '全部标签（4 个）' }))
    const dialog = screen.getByRole('dialog', { name: '全部标签' })

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭其它' }))
    expect(onCloseOthers).toHaveBeenCalledWith('t2')
    expect(screen.queryByRole('dialog', { name: '全部标签' })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '全部标签（4 个）' }))
    fireEvent.click(within(screen.getByRole('dialog', { name: '全部标签' })).getByRole('button', { name: '关闭全部' }))
    expect(onCloseAll).toHaveBeenCalled()
  })

  it('右键菜单提供左移/右移，键盘用户也能排序', () => {
    const { onReorder } = renderBar()
    fireEvent.contextMenu(screen.getByRole('tab', { name: /页 2/ }))
    const menu = screen.getByRole('menu', { name: '标签操作' })
    fireEvent.click(within(menu).getByRole('menuitem', { name: '右移' }))
    expect(onReorder).toHaveBeenCalledWith('t2', 't3')
  })

  it('首页固定首位：右键菜单里的左移/右移都不可用', () => {
    renderBar()
    fireEvent.contextMenu(screen.getByRole('tab', { name: /工作台/ }))
    const menu = screen.getByRole('menu', { name: '标签操作' })
    expect(within(menu).getByRole('menuitem', { name: '左移' })).toBeDisabled()
    expect(within(menu).getByRole('menuitem', { name: '右移' })).toBeDisabled()
  })

  it('右键菜单每一项都带图标，文字标签保持可读', () => {
    renderBar()
    fireEvent.contextMenu(screen.getByRole('tab', { name: /页 2/ }))
    const menu = screen.getByRole('menu', { name: '标签操作' })
    for (const item of within(menu).getAllByRole('menuitem')) {
      expect(item.querySelector('svg')).not.toBeNull()
    }
  })

  it('拖拽标签落到其它标签上时触发排序', () => {
    const { onReorder } = renderBar()
    const dataTransfer = {
      effectAllowed: '',
      dropEffect: '',
      setData: vi.fn(),
      getData: vi.fn(() => 't1'),
    }
    fireEvent.dragStart(screen.getByRole('tab', { name: /页 1/ }), { dataTransfer })
    fireEvent.dragOver(screen.getByRole('tab', { name: /页 3/ }), { dataTransfer })
    fireEvent.drop(screen.getByRole('tab', { name: /页 3/ }), { dataTransfer })
    expect(onReorder).toHaveBeenCalledWith('t1', 't3')
  })

  it('标签两段式：模块锚点在前、当前位置在后；无锚点回退完整标题', () => {
    const tabs: WorkspaceTab[] = [
      makeTab('home', '/dashboard', '工作台', 'home'),
      { ...makeTab('t1', '/workbench/1003', '员工档案'), anchor: '员工档案' },
      { ...makeTab('t2', '/workbench/1003/view/E1', '查看员工档案：E1'), anchor: '员工档案', detail: 'E1' },
      { ...makeTab('t3', '/p3', '无锚点标题') },
    ]
    render(
      <WorkspaceTabBar
        tabs={tabs}
        activeId="t2"
        dirtyIds={new Set()}
        onActivate={vi.fn()}
        onClose={vi.fn()}
        onCloseOthers={vi.fn()}
        onCloseAll={vi.fn()}
      />,
    )

    const record = screen.getByRole('tab', { name: '查看员工档案：E1' })
    // 锚点与位置各自成段：窄标签截断时被裁掉的是位置，不是模块归属
    expect(record.querySelector('.erp-tab-anchor')).toHaveTextContent('员工档案')
    expect(record.querySelector('.erp-tab-detail')).toHaveTextContent('E1')
    // 旧数据/未解析出锚点时仍显示完整标题
    expect(screen.getByRole('tab', { name: /无锚点标题/ })).toBeInTheDocument()
  })
})
