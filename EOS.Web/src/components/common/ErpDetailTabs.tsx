import type { ReactNode } from 'react'

export interface ErpDetailTabItem {
  key: string
  label: string
}

/**
 * 明细卡标题栏（工作台 / 统一表单 / 表单设计器共用，几何与交互口径详见 app.css 的 erp-detail-tabs-*）。
 * 多张明细表显示页签条，单表显示 leading 文案；children 为右侧摘要/动作区。
 */
export function ErpDetailTabsHeader({
  tabs,
  activeKey,
  onChange,
  leading,
  label = '明细表',
  children,
}: {
  tabs: ErpDetailTabItem[]
  activeKey: string | null
  onChange: (key: string) => void
  /** 单张明细表时显示的标题（无页签条）。 */
  leading?: ReactNode
  /** tablist 的无障碍名称。 */
  label?: string
  /** 右侧摘要 / 动作区。 */
  children?: ReactNode
}) {
  return (
    <div className="card-header erp-card-toolbar erp-detail-tabs-header">
      {tabs.length > 1 ? (
        <ul className="nav erp-detail-tabs" role="tablist" aria-label={label}>
          {tabs.map((tab) => {
            const selected = tab.key === activeKey
            return (
              <li className="nav-item" role="presentation" key={tab.key}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className={`nav-link${selected ? ' active' : ''}`}
                  onClick={() => onChange(tab.key)}
                >
                  {tab.label}
                </button>
              </li>
            )
          })}
        </ul>
      ) : leading != null ? (
        <span className="erp-detail-tabs-lead">
          <span className="erp-detail-tabs-single">{leading}</span>
        </span>
      ) : null}
      <div className="erp-detail-tabs-content">{children}</div>
    </div>
  )
}
