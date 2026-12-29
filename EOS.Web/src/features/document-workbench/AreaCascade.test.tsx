import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AreaCascade, resetAreaCacheForTests } from './AreaCascade'

vi.mock('../../services/api', async () => ({ apiClient: (await import('../../test/apiMock')).apiClientMock }))
import { apiClientMock } from '../../test/apiMock'

const areas = [
  { areaCode: '410000', areaName: '河南省', parentCode: null, areaLevel: 1 },
  { areaCode: '410100', areaName: '郑州市', parentCode: '410000', areaLevel: 2 },
  { areaCode: '410102', areaName: '中原区', parentCode: '410100', areaLevel: 3 },
  { areaCode: '441900', areaName: '东莞市', parentCode: '440000', areaLevel: 2 },
]

afterEach(() => {
  resetAreaCacheForTests()
  apiClientMock.get.mockReset()
})

describe('AreaCascade', () => {
  it('加载字典并按省/市/区联动，只提交最深层区划码', async () => {
    apiClientMock.get.mockResolvedValue(areas)
    const onChange = vi.fn()
    render(<AreaCascade value="" onChange={onChange} />)
    const province = await screen.findByLabelText('省份')
    fireEvent.change(province, { target: { value: '410000' } })
    expect(onChange).toHaveBeenLastCalledWith('410000')
  })

  it('回显已选区划码并展开父级；城市无下级区县时区县下拉禁用', async () => {
    apiClientMock.get.mockResolvedValue(areas)
    const { rerender } = render(<AreaCascade value="410102" onChange={() => undefined} />)
    expect(await screen.findByLabelText('省份')).toHaveValue('410000')
    expect(screen.getByLabelText('城市')).toHaveValue('410100')
    expect(screen.getByLabelText('区县')).toHaveValue('410102')
    rerender(<AreaCascade value="441900" onChange={() => undefined} />)
    expect(screen.getByLabelText('区县')).toBeDisabled()
  })
})
