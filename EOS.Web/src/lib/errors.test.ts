import { describe, expect, it } from 'vitest'
import { ApiError } from '../types/api'
import { describeApiError, ResponseContractError } from './errors'

describe('describeApiError', () => {
  it('返回接口错误文案并在有报障编号时附带编号', () => {
    const error = new ApiError(500, { code: 'INTERNAL_ERROR', message: '服务器内部错误', correlationId: 'corr-42' })
    expect(describeApiError(error, '加载失败')).toBe('服务器内部错误（报障编号：corr-42）')
  })

  it('接口错误没有报障编号时保持原文案', () => {
    const error = new ApiError(400, { code: 'VALIDATION_FAILED', message: '校验失败' })
    expect(describeApiError(error, '加载失败')).toBe('校验失败')
  })

  it('响应契约错误展示具体原因', () => {
    expect(describeApiError(new ResponseContractError('分页响应缺少 items'), '加载失败')).toBe('分页响应缺少 items')
  })

  it('未知错误回落 fallback', () => {
    expect(describeApiError(new Error('boom'), '加载失败')).toBe('加载失败')
  })
})
