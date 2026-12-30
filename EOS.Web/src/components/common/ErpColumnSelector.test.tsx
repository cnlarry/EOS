import { fireEvent, render as rtlRender, screen, within } from '@testing-library/react'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { ToastProvider } from '../ui/Toast'
import { ErpColumnSelector, type ColumnSelectorGroup } from './ErpColumnSelector'

function render(ui: ReactElement) {
  return rtlRender(<ToastProvider>{ui}</ToastProvider>)
}

const groups: ColumnSelectorGroup[] = [
  {
    id: 'master',
    label: '主表字段',
    fields: [
      { key: 'A', label: '字段A' },
      { key: 'B', label: '字段B' },
      { key: 'C', label: '字段C' },
    ],
    visibleKeys: ['A', 'B'],
    defaultKeys: ['A', 'C'],
  },
]

function selectedKeys(listName = '主表字段已选字段'): string[] {
  return within(screen.getByRole('listbox', { name: listName }))
    .queryAllByRole('option')
    .map((option) => option.getAttribute('data-column-key') ?? '')
}

function availableRow(label: string, groupLabel = '主表字段'): HTMLElement {
  const list = screen.getByLabelText(`${groupLabel}可选字段`)
  return within(list).getByText(label).closest('li') as HTMLElement
}

function rightRow(label: string, listName = '主表字段已选字段'): HTMLElement {
  const list = screen.getByRole('listbox', { name: listName })
  return within(list).getByText(label).closest('li') as HTMLElement
}

describe('ErpColumnSelector', () => {
  it('左侧只列出未加入右侧的字段（无复选框），右侧只列已选字段', () => {
    render(<ErpColumnSelector open groups={groups} onClose={vi.fn()} onSave={vi.fn()} />)
    expect(screen.getByText('主表字段可选字段')).toBeInTheDocument()
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0)
    const list = screen.getByLabelText('主表字段可选字段')
    expect(within(list).queryByText('字段A')).toBeNull()
    expect(within(list).queryByText('字段B')).toBeNull()
    const rowC = availableRow('字段C')
    expect(rowC).toBeInTheDocument()
    expect(rowC.querySelector('.erp-column-drag-grip')).not.toBeNull()
    expect(selectedKeys()).toEqual(['A', 'B'])
  })

  it('双击左侧字段加入右侧并从左侧消失，双击右侧已选字段移除后回到左侧', () => {
    render(<ErpColumnSelector open groups={groups} onClose={vi.fn()} onSave={vi.fn()} />)
    fireEvent.doubleClick(availableRow('字段C'))
    expect(selectedKeys()).toEqual(['A', 'B', 'C'])
    expect(within(screen.getByLabelText('主表字段可选字段')).queryByText('字段C')).toBeNull()
    expect(screen.getByText('暂无待选字段')).toBeInTheDocument()

    fireEvent.doubleClick(rightRow('字段B'))
    expect(selectedKeys()).toEqual(['A', 'C'])
    expect(availableRow('字段B')).toBeInTheDocument()
  })

  it('左侧字段可选中高亮，按 → 键加入右侧；右侧按 ← 键移除后回到左侧', () => {
    render(<ErpColumnSelector open groups={groups} onClose={vi.fn()} onSave={vi.fn()} />)
    fireEvent.click(availableRow('字段C'))
    expect(availableRow('字段C')).toHaveClass('is-active')
    fireEvent.keyDown(availableRow('字段C'), { key: 'ArrowRight' })
    expect(selectedKeys()).toEqual(['A', 'B', 'C'])
    expect(within(screen.getByLabelText('主表字段可选字段')).queryByText('字段C')).toBeNull()

    const selectedC = rightRow('字段C')
    fireEvent.click(selectedC)
    fireEvent.keyDown(selectedC, { key: 'ArrowLeft' })
    expect(selectedKeys()).toEqual(['A', 'B'])
    expect(availableRow('字段C')).not.toHaveClass('is-active')
  })

  it('选中已选字段后按 ↑/↓ 调整顺序，边界不越界', () => {
    render(<ErpColumnSelector open groups={groups} onClose={vi.fn()} onSave={vi.fn()} />)
    const rowB = screen.getByRole('option', { name: /字段B/ })
    fireEvent.click(rowB)
    expect(rowB).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(rowB, { key: 'ArrowUp' })
    expect(selectedKeys()).toEqual(['B', 'A'])

    const rowBAfter = screen.getByRole('option', { name: /字段B/ })
    fireEvent.keyDown(rowBAfter, { key: 'ArrowDown' })
    expect(selectedKeys()).toEqual(['A', 'B'])

    const rowA = screen.getByRole('option', { name: /字段A/ })
    fireEvent.keyDown(rowA, { key: 'ArrowUp' })
    expect(selectedKeys()).toEqual(['A', 'B'])
  })

  it('拖拽已选行调整顺序', () => {
    render(<ErpColumnSelector open groups={groups} onClose={vi.fn()} onSave={vi.fn()} />)
    fireEvent.doubleClick(availableRow('字段C'))
    expect(selectedKeys()).toEqual(['A', 'B', 'C'])
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn(), getData: vi.fn() }
    const rowA = screen.getByRole('option', { name: /字段A/ })
    const rowC = screen.getByRole('option', { name: /字段C/ })
    fireEvent.dragStart(rowA, { dataTransfer })
    fireEvent.dragOver(rowC, { dataTransfer })
    fireEvent.drop(rowC, { dataTransfer })
    expect(selectedKeys()).toEqual(['B', 'C', 'A'])
  })

  it('取默认字段恢复该组默认配置', () => {
    render(<ErpColumnSelector open groups={groups} onClose={vi.fn()} onSave={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '取默认字段' }))
    expect(selectedKeys()).toEqual(['A', 'C'])
    expect(availableRow('字段B')).toBeInTheDocument()
    expect(within(screen.getByLabelText('主表字段可选字段')).queryByText('字段A')).toBeNull()
  })

  it('保存时把组配置交给 onSave', () => {
    const onSave = vi.fn()
    render(<ErpColumnSelector open groups={groups} onClose={vi.fn()} onSave={onSave} />)
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onSave).toHaveBeenCalledWith({ master: ['A', 'B'] })
  })


  it('多组按页签切换（主表 + 子表），各页签独立保留选择', () => {
    const multi: ColumnSelectorGroup[] = [
      { ...groups[0] },
      {
        id: 'detail',
        label: '子表字段',
        fields: [{ key: 'D1', label: '明细字段1' }, { key: 'D2', label: '明细字段2' }],
        visibleKeys: ['D1'],
        defaultKeys: ['D1'],
      },
    ]
    const onSave = vi.fn()
    render(<ErpColumnSelector open groups={multi} onClose={vi.fn()} onSave={onSave} />)
    expect(screen.getByRole('tab', { name: '主表' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: '子表字段' })).toBeInTheDocument()
    expect(selectedKeys()).toEqual(['A', 'B'])

    fireEvent.click(screen.getByRole('tab', { name: '子表字段' }))
    expect(selectedKeys('子表字段已选字段')).toEqual(['D1'])
    fireEvent.doubleClick(availableRow('明细字段2', '子表字段'))
    expect(selectedKeys('子表字段已选字段')).toEqual(['D1', 'D2'])

    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(onSave).toHaveBeenCalledWith({ master: ['A', 'B'], detail: ['D1', 'D2'] })
  })

  it('canSave 为空时禁用保存', () => {
    const emptyGroups = [{ ...groups[0], visibleKeys: [] }]
    render(
      <ErpColumnSelector
        open
        groups={emptyGroups}
        onClose={vi.fn()}
        onSave={vi.fn()}
        canSave={(selection) => Boolean(selection.master?.length)}
      />,
    )
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('取消触发 onClose', () => {
    const onClose = vi.fn()
    render(<ErpColumnSelector open groups={groups} onClose={onClose} onSave={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('加载失败显示错误与重新加载', () => {
    const onRetry = vi.fn()
    render(<ErpColumnSelector open groups={[]} loadError="加载失败" onRetry={onRetry} onClose={vi.fn()} onSave={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })
})
