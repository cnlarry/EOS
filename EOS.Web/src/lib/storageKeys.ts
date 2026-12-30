/**
 * 本地/会话存储键集中定义：
 * 消除跨文件裸字符串与字面巧合（如 erp-dashboard-recent 双份、erp-assistant-prefill 写入/消费各写一份）。
 * 新增存储键一律在本模块登记后引用。
 */

/** 主题（light/dark，AppShell）。 */
export const THEME_KEY = 'erp-theme'

/** 侧栏折叠状态（AppShell）。 */
export const SIDEBAR_COLLAPSED_KEY = 'erp-sidebar-collapsed'

/** 侧栏宽度（AppShell）。 */
export const SIDEBAR_WIDTH_KEY = 'erp-sidebar-width'

/** 首页最近使用模块（AppShell 写入 / DashboardPage 消费）。 */
export const RECENT_MODULES_KEY = 'erp-dashboard-recent'

/** 登录页记住用户名（LoginPage）。 */
export const REMEMBERED_USER_KEY = 'erp-remembered-user'

/** 助手表单预填（AssistantDock 写入 / FormEditorPage 消费），键 = 前缀 + moduleId。 */
export const ASSISTANT_PREFILL_PREFIX = 'erp-assistant-prefill-'

export function assistantPrefillKey(moduleId: number | string): string {
  return `${ASSISTANT_PREFILL_PREFIX}${moduleId}`
}

/** 工作区标签列表（AppShell 写入并恢复），键 = 前缀 + 用户标识。 */
export const WORKSPACE_TABS_PREFIX = 'erp-workspace-tabs-'

export function workspaceTabsKey(userId: string): string {
  return `${WORKSPACE_TABS_PREFIX}${userId}`
}

/** 工作区多标签特性开关：置为 `off` 即回退到单标签行为（默认开启）。 */
export const WORKSPACE_TABS_ENABLED_KEY = 'erp-workspace-tabs-enabled'

/**
 * 统一工作台「主表 / 明细」的高度比例（拖动分割条后写入，0~1 的小数）。
 * 没有这条记录 = 沿用 app.css 的默认分配（主表占剩余高度、明细卡 30%/150~260px）。
 */
export const WORKBENCH_SPLIT_KEY = 'erp-workbench-split'

/**
 * 统一表单「主表单 / 明细」的高度比例（拖动分割条后写入，0~1 的小数）。
 * 与工作台分开记：两处默认分配不同（工作台明细 30%，表单按视口 clamp），
 * 共用一条会让"在列表拖高一点"变成"表单也变了"。
 */
export const FORM_SPLIT_KEY = 'erp-form-split'

/**
 * 某个租户、某个用户、某个模块在统一表单里的高度比例键。
 * 与工作台同一隔离口径：换账号或换模块不互相覆盖。
 */
export function formSplitKey(tenantId: string, userId: string, moduleId: number | string): string {
  return `${FORM_SPLIT_KEY}:${tenantId}:${userId}:${moduleId}`
}

/** 统一表单弹窗尺寸（值为 `{ width, height }` JSON）。 */
export const FORM_DIALOG_SIZE_KEY = 'erp-form-dialog-size'

/**
 * 某个租户、某个用户、某个模块的弹窗尺寸键。
 * 用户手动拖过窗体后按此保存；双击标题栏恢复设计器尺寸时删除该键。
 */
export function formDialogSizeKey(tenantId: string, userId: string, moduleId: number | string): string {
  return `${FORM_DIALOG_SIZE_KEY}:${tenantId}:${userId}:${moduleId}`
}
