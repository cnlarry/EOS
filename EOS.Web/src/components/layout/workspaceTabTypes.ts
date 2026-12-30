import type { FormBreadcrumb } from './FormBreadcrumbContext'
import type { PageBreadcrumb } from './PageBreadcrumbContext'

/** 标签各自持有的面包屑上下文值：隐藏标签写入不覆盖活动标签。 */
export interface TabCrumb {
  form: FormBreadcrumb | null
  page: PageBreadcrumb | null
}

export type TabCrumbPatch = Partial<TabCrumb>

export const EMPTY_TAB_CRUMB: TabCrumb = { form: null, page: null }

/** 标签身份类型：首页 / 模块现场 / 普通页面 / 对照窗口。 */
export type TabKind = 'home' | 'module' | 'page' | 'record'

export interface WorkspaceTab {
  /** 标签稳定标识（跨渲染不变，用于 key 与关闭定位） */
  id: string
  /** 标签自身地址：完整路径 + 查询串 */
  url: string
  /** 标签栏显示文字（完整标题，用于无障碍名称、悬停提示与持久化） */
  label: string
  /**
   * 模块锚点：标签始终展示的归属名（如「员工档案」「采购订单」），来自模块/导航树。
   * 进入详情、换成另一张单都不改它——它是「我在哪个模块」的那块固定文字。
   */
  anchor?: string
  /** 当前位置：模块内的具体页面或单号（如「E0001」「新增」）；空表示正停在模块本体（列表）。 */
  detail?: string
  /**
   * 标签身份类型：首页 / 模块现场 / 普通页面。
   * 身份决定"什么算同一个标签"，与当前地址无关——地址只是它现在停在哪一页。
   */
  kind: TabKind
  /** 身份键（见 `tabIdentityOf`）：同键即同一个标签，查询串一律不参与 */
  key: string
  /** 来源模块（跨模块关联浏览的 `from`），仅用于标题展示 */
  fromModuleId?: string
  /** 对照窗口：从哪个标签开出来的（关闭时优先回到它） */
  openedFrom?: string
  /** 组件是否已挂载过：刷新恢复的标签先不挂载，悬停/聚焦或浏览器空闲时预热，避免开页面即并发取数 */
  mounted: boolean
  /**
   * 该标签当前的导航 state（跨页上下文：浏览顺序、保存告警、窗体首帧提示）。
   * 标签面板会重造 location，若不把 state 一并带过去，依赖它的页面功能会静默失效
   * （如「上一条/下一条」判空后整段按钮不渲染）。属组件状态，不持久化。
   */
  state?: unknown
}
