import { render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useNavActiveHighlight } from './useNavActiveHighlight'

interface FixtureItem {
  id: string
  group: string
  top: number
}

const items: FixtureItem[] = [
  { id: 'a', group: 'group-a', top: 0 },
  { id: 'b', group: 'group-a', top: 32 },
  { id: 'c', group: 'group-b', top: 64 },
]

function Fixture({ active, layoutKey = active }: { active: string; layoutKey?: string }) {
  const navRef = useRef<HTMLDivElement | null>(null)
  const markerRef = useNavActiveHighlight(navRef, layoutKey)
  return (
    <div ref={navRef} className="navbar-nav">
      <span className="erp-nav-active-highlight" data-testid="marker" ref={markerRef} />
      {/* 与真实菜单同构：分组标识挂在子菜单容器上，叶子自身不带 */}
      {['group-a', 'group-b'].map((group) => (
        <div key={group} data-menu-group={group}>
          {items.filter((item) => item.group === group).map((item) => (
            <a
              key={item.id}
              href={`#${item.id}`}
              className={`nav-link ${item.id === active ? 'active' : ''}`}
              data-rect-top={item.top}
            >
              {item.id}
            </a>
          ))}
        </div>
      ))}
    </div>
  )
}

describe('useNavActiveHighlight', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('首帧直接定位，同组切换滑动，跨组切换淡入', () => {
    // jsdom 没有真实布局：按 data-rect-top 给出稳定坐标，便于断言高亮块位置
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const top = Number(this.dataset.rectTop ?? 0)
      return { top, left: 0, width: 120, height: 32, right: 120, bottom: top + 32, x: 0, y: top, toJSON: () => ({}) } as DOMRect
    })

    const { getByTestId, rerender } = render(<Fixture active="a" />)
    const marker = getByTestId('marker')

    expect(marker.dataset.motion).toBe('initial')
    expect(marker.style.top).toBe('0px')
    expect(marker.style.opacity).toBe('1')

    // 仅展开/收起分组导致布局变化：活动项没变，直接跟位，不播滑动
    rerender(<Fixture active="a" layoutKey="a|expanded" />)
    expect(marker.dataset.motion).toBe('initial')

    // 同组：a -> b，快速滑到下一项
    rerender(<Fixture active="b" />)
    expect(marker.dataset.motion).toBe('slide')
    expect(marker.style.top).toBe('32px')
    expect(marker.style.opacity).toBe('1')

    // 跨组：b -> c，不做位移动画，在新位置淡入
    rerender(<Fixture active="c" />)
    expect(marker.dataset.motion).toBe('fade')
    expect(marker.style.top).toBe('64px')
    expect(marker.style.opacity).toBe('1')
  })
})
