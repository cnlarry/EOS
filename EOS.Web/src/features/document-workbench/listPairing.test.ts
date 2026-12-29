import { describe, expect, it } from 'vitest'
import { pairDisplayLines, pairFields, pairHeaderLabel } from './listPairing'

const field = (key: string, label: string, cellGroup: string | null = null, cellRole = 0) => ({ key, label, cellGroup, cellRole })

describe('listPairing', () => {
  it('同组主从字段合并为一对，从字段不再独立成列', () => {
    const pairs = pairFields([
      field('PRO_NO', '品号编号', 'PRO', 1),
      field('PRO_NAME', '品名', 'PRO', 2),
      field('QTY', '数量'),
    ])
    expect(pairs).toHaveLength(2)
    expect(pairs[0].main.key).toBe('PRO_NO')
    expect(pairs[0].companion?.key).toBe('PRO_NAME')
    expect(pairs[1].main.key).toBe('QTY')
    expect(pairs[1].companion).toBeNull()
  })

  it('任一侧缺失时降级为独立列，不丢字段', () => {
    const onlyCompanion = pairFields([field('PRO_NAME', '品名', 'PRO', 2)])
    expect(onlyCompanion).toHaveLength(1)
    expect(onlyCompanion[0].companion).toBeNull()
    const onlyMain = pairFields([field('PRO_NO', '品号', 'PRO', 1)])
    expect(onlyMain).toHaveLength(1)
    expect(onlyMain[0].companion).toBeNull()
  })

  it('表头去掉末尾编号/编码/代码/ID 后缀，去空则保留原标签', () => {
    expect(pairHeaderLabel('品号编号', field('PRO_NO', '品号编号', 'PRO', 1))).toBe('品号')
    expect(pairHeaderLabel('客户代码', field('CLIENT_ID', '客户代码', 'CLIENT', 1))).toBe('客户')
    expect(pairHeaderLabel('客户', field('CLIENT', '客户', 'CLIENT', 1))).toBe('客户')
    expect(pairHeaderLabel('编号', field('NO', '编号', 'G', 1))).toBe('编号')
    expect(pairHeaderLabel('品号编号', null)).toBe('品号编号')
  })

  it('复合格自定义标题优先于按主字段后缀推导的表头；布尔复合格不配对', () => {
    expect(pairHeaderLabel('品号编号', field('PRO_NO', '品号编号', 'PRO', 1), '物料')).toBe('物料')
    const pairs = pairFields([
      { ...field('IS_A', '选项A', 'FLAGS', 1), dataType: 'bit' },
      { ...field('IS_B', '选项B', 'FLAGS', 2), dataType: 'bit' },
    ])
    expect(pairs).toHaveLength(2)
    expect(pairs.every(pair => pair.companion === null)).toBe(true)
  })

  it('名称在上、编号在下；同文本只留一行', () => {
    expect(pairDisplayLines('张三', 'E001')).toEqual({ primary: '张三', secondary: 'E001' })
    expect(pairDisplayLines('E001', 'E001')).toEqual({ primary: 'E001', secondary: null })
    expect(pairDisplayLines('', 'E001')).toEqual({ primary: 'E001', secondary: null })
    expect(pairDisplayLines('', '')).toEqual({ primary: '', secondary: null })
  })
})
