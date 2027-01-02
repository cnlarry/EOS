import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { ForbiddenPage, UnknownRoutePage } from './routeElements'

describe('routeElements 错误页', () => {
  it('未定义地址展示路径、旧入口提示与返回首页', () => {
    render(
      <MemoryRouter initialEntries={['/old/path?x=1']}>
        <Routes>
          <Route path="/dashboard" element={<div>DASHBOARD_PAGE</div>} />
          <Route path="*" element={<UnknownRoutePage />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByText('页面不存在')).toBeInTheDocument()
    expect(screen.getByText('/old/path?x=1')).toBeInTheDocument()
    expect(screen.getByText(/旧标签页或旧链接/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回首页' }))
    expect(screen.getByText('DASHBOARD_PAGE')).toBeInTheDocument()
  })

  it('无权限页说明原因并可返回首页', () => {
    render(
      <MemoryRouter initialEntries={['/forbidden']}>
        <Routes>
          <Route path="/dashboard" element={<div>DASHBOARD_PAGE</div>} />
          <Route path="*" element={<ForbiddenPage />} />
        </Routes>
      </MemoryRouter>,
    )
    expect(screen.getByText('403')).toBeInTheDocument()
    expect(screen.getByText(/联系管理员在用户权限中授予/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '返回首页' }))
    expect(screen.getByText('DASHBOARD_PAGE')).toBeInTheDocument()
  })
})
