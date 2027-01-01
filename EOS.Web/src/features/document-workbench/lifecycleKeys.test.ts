import { describe, expect, it } from 'vitest'
import { lifecycleStatusDisplay } from './lifecycleKeys'

describe('lifecycleStatusDisplay', () => {
  it('批核状态按语义文案显示', () => {
    expect(lifecycleStatusDisplay('APPROVED', true)).toEqual({ text: '已批核', on: true })
    expect(lifecycleStatusDisplay('approved', false)).toEqual({ text: '未批核', on: false })
    expect(lifecycleStatusDisplay('APPROVED', 1)).toEqual({ text: '已批核', on: true })
    expect(lifecycleStatusDisplay('APPROVED', 0)).toEqual({ text: '未批核', on: false })
  })

  it('结案状态按语义文案显示', () => {
    expect(lifecycleStatusDisplay('FINISHED', true)).toEqual({ text: '已结案', on: true })
    expect(lifecycleStatusDisplay('FINISHED', null)).toEqual({ text: '未结案', on: false })
  })

  it('非状态位字段返回 null，由调用方走通用字段格式化', () => {
    expect(lifecycleStatusDisplay('APPROVED_BY', true)).toBeNull()
    expect(lifecycleStatusDisplay('ENABLED', true)).toBeNull()
  })
})
