import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider } from './Toast'
import { useToast } from './toastContext'

function Trigger({ duration }: { duration?: number }) {
  const { notify } = useToast()
  return (
    <button type="button" onClick={() => notify({ message: '保存成功', variant: 'success', duration })}>
      成功
    </button>
  )
}

function WarningTrigger() {
  const { notify } = useToast()
  return (
    <button type="button" onClick={() => notify({ message: '标签已达上限', variant: 'warning' })}>
      警告
    </button>
  )
}

function KeyedTrigger() {
  const { notify, dismissKey } = useToast()
  return (
    <>
      <button type="button" onClick={() => notify({
        key: 'column-order',
        message: '列顺序已调整',
        action: { label: '撤销', onClick: () => undefined },
      })}>
        调整
      </button>
      <button type="button" onClick={() => notify({
        key: 'column-order',
        message: '列顺序未保存',
        variant: 'danger',
        action: { label: '重试', onClick: () => undefined },
      })}>
        失败
      </button>
      <button type="button" onClick={() => notify({
        key: 'column-order',
        message: '已撤销列顺序调整',
        variant: 'success',
        duration: 2000,
      })}>
        撤销提示
      </button>
      <button type="button" onClick={() => dismissKey('column-order')}>
        清掉
      </button>
    </>
  )
}

describe('ToastProvider', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('按语义渲染，到时先淡出再摘除', () => {
    render(<ToastProvider><Trigger /></ToastProvider>)
    expect(screen.queryByText('保存成功')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '成功' }))
    const toast = screen.getByRole('status')
    expect(toast).toHaveTextContent('保存成功')
    expect(toast).toHaveClass('alert-success')

    // 到点先进入淡出态（节点还在，动画看得见），动画结束才摘掉
    act(() => { vi.advanceTimersByTime(4000) })
    expect(screen.getByRole('status')).toHaveClass('erp-toast-leaving')
    act(() => { vi.advanceTimersByTime(220) })
    expect(screen.queryByText('保存成功')).not.toBeInTheDocument()
  })

  it('两行结构：未传标题按语义默认，正文可自定义标题', () => {
    function TitledTrigger() {
      const { notify } = useToast()
      return (
        <>
          <button type="button" onClick={() => notify({ message: '单据已被其他人修改，请刷新后重试' })}>
            失败
          </button>
          <button type="button" onClick={() => notify({ title: '保存失败', message: '编码重复', variant: 'danger' })}>
            自定义
          </button>
        </>
      )
    }
    render(<ToastProvider><TitledTrigger /></ToastProvider>)

    fireEvent.click(screen.getByRole('button', { name: '失败' }))
    const failed = screen.getByRole('status')
    expect(failed.querySelector('.erp-toast-title')).toHaveTextContent('提示')
    expect(failed.querySelector('.erp-toast-body')).toHaveTextContent('单据已被其他人修改，请刷新后重试')

    fireEvent.click(screen.getByRole('button', { name: '自定义' }))
    const custom = screen.getByRole('alert')
    expect(custom.querySelector('.erp-toast-title')).toHaveTextContent('保存失败')
    expect(custom.querySelector('.erp-toast-body')).toHaveTextContent('编码重复')
  })

  it('警告类用 alert 播报，手动关闭同样走淡出', () => {
    render(<ToastProvider><WarningTrigger /></ToastProvider>)
    fireEvent.click(screen.getByRole('button', { name: '警告' }))
    expect(screen.getByRole('alert')).toHaveTextContent('标签已达上限')

    fireEvent.click(screen.getByRole('button', { name: '关闭提示' }))
    expect(screen.getByRole('alert')).toHaveClass('erp-toast-leaving')
    act(() => { vi.advanceTimersByTime(220) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('同一条提示重复触发只保留一条，并重新计时', () => {
    render(<ToastProvider><WarningTrigger /></ToastProvider>)
    fireEvent.click(screen.getByRole('button', { name: '警告' }))
    act(() => { vi.advanceTimersByTime(3000) })
    fireEvent.click(screen.getByRole('button', { name: '警告' }))
    expect(screen.getAllByRole('alert')).toHaveLength(1)

    // 倒计时被重启：再过 3 秒仍在，满 4 秒才开始淡出
    act(() => { vi.advanceTimersByTime(3000) })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    act(() => { vi.advanceTimersByTime(1000) })
    expect(screen.getByRole('alert')).toHaveClass('erp-toast-leaving')
    act(() => { vi.advanceTimersByTime(220) })
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('正在淡出的提示不参与去重，重新触发会开一条新的', () => {
    render(<ToastProvider><WarningTrigger /></ToastProvider>)
    fireEvent.click(screen.getByRole('button', { name: '警告' }))
    act(() => { vi.advanceTimersByTime(4000) })
    fireEvent.click(screen.getByRole('button', { name: '警告' }))

    // 一条在淡出、一条新进来
    expect(screen.getAllByRole('alert')).toHaveLength(2)
    expect(screen.getAllByRole('alert')[0]).toHaveClass('erp-toast-leaving')
    expect(screen.getAllByRole('alert')[1]).not.toHaveClass('erp-toast-leaving')
  })

  it('duration 为 0 时只能手动关闭', () => {
    render(<ToastProvider><Trigger duration={0} /></ToastProvider>)
    fireEvent.click(screen.getByRole('button', { name: '成功' }))
    act(() => { vi.advanceTimersByTime(60_000) })
    expect(screen.getByRole('status')).toHaveTextContent('保存成功')
  })

  it('带业务键的提示原地更新：文案、语义、动作一起换，不叠新条', () => {
    render(<ToastProvider><KeyedTrigger /></ToastProvider>)
    fireEvent.click(screen.getByRole('button', { name: '调整' }))
    expect(screen.getAllByRole('status')).toHaveLength(1)
    expect(screen.getByRole('status')).toHaveTextContent('列顺序已调整')
    expect(screen.getByRole('button', { name: '撤销' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '失败' }))
    // 同 key 命中后改成 danger（role 从 status 变 alert），仍然只有一条
    expect(screen.queryAllByRole('status')).toHaveLength(0)
    const failed = screen.getByRole('alert')
    expect(failed).toHaveTextContent('列顺序未保存')
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '撤销提示' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('已撤销列顺序调整')
    expect(screen.queryByRole('button', { name: '重试' })).not.toBeInTheDocument()
  })

  it('dismissKey 按业务键立即清掉提示', () => {
    render(<ToastProvider><KeyedTrigger /></ToastProvider>)
    fireEvent.click(screen.getByRole('button', { name: '调整' }))
    expect(screen.getByRole('status')).toHaveTextContent('列顺序已调整')

    fireEvent.click(screen.getByRole('button', { name: '清掉' }))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('不在 ToastProvider 内使用直接报错', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Trigger />)).toThrow('useToast must be used within ToastProvider')
    spy.mockRestore()
  })
})
