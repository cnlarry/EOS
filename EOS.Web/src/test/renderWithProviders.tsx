import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, type RenderResult } from '@testing-library/react'
import type { ReactElement } from 'react'
import { ToastProvider } from '../components/ui/Toast'

/**
 * 统一测试渲染：
 * 原 22 处 `new QueryClient` + QueryClientProvider 包装样板收敛到本函数。
 * 默认 queries.retry=false（测试不等待重试），可传入自定义 queryClient。
 * 同时挂上全局 ToastProvider：操作失败反馈统一走 Toast，页面测试与运行态保持同一棵 Provider 树。
 */
export function renderWithProviders(
  ui: ReactElement,
  options: { queryClient?: QueryClient } = {},
): RenderResult & { queryClient: QueryClient } {
  const queryClient = options.queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return { ...render(<QueryClientProvider client={queryClient}><ToastProvider>{ui}</ToastProvider></QueryClientProvider>), queryClient }
}
