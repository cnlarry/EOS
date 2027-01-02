import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { matchRoutes } from 'react-router-dom'
import { describe, expect, it } from 'vitest'
import { PAGE_META } from './routeMeta'
import { WORKSPACE_ROUTES } from './workspaceRoutes'

const appDirectory = dirname(fileURLToPath(import.meta.url))

describe('WORKSPACE_ROUTES', () => {
  it('工作区各地址都能匹配到路由', () => {
    const paths = [
      '/',
      '/dashboard',
      '/workbench/1606',
      '/workbench/3106',
      '/workbench/1606/new',
      '/workbench/1606/edit/A001',
      '/workbench/1606/view/A001',
      '/workbench/1606/copy',
      '/reports/1606',
      '/report-center',
      '/search-center',
      '/admin/tables',
      '/admin/tables/PRODUCT/fields',
      '/admin/users',
      '/admin/menus',
      '/admin/module-groups',
      '/admin/metrics',
      '/admin/report-setup',
      '/admin/assistant/eval',
      '/admin/module-buttons',
      '/admin/module-actions',
      '/my-tasks',
      '/jobs/mrp-recalc',
      '/jobs/card-batch',
      '/jobs/attendance-simulate',
      '/jobs/attendance-extract',
      '/jobs/attendance-adjust-wage',
      '/import',
      '/print/1606',
      '/car-summary',
      '/workflow/design',
      '/workflow/monitor',
      '/settings/profile',
      '/settings/PRODUCT',
      '/fallback/modules/1606',
      // 产品 BOM（1204）的三个定制视图：列表 / 反查 / 结构树
      '/bom/product',
      '/bom/product/new',
      '/bom/product/where-used/H15-05SZ-200',
      '/bom/product/H15-05SZ-200/01/edit',
      '/bom/product/H15-05SZ-200/01/tree',
      '/bom/product/H15-05SZ-200/01/compare/02',
    ]
    for (const path of paths) {
      expect(matchRoutes(WORKSPACE_ROUTES, path), `${path} 未匹配到路由`).not.toBeNull()
    }
  })

  it('PAGE_META 的每个静态路径都命中实际路由，而不是落到兜底页', () => {
    for (const path of Object.keys(PAGE_META)) {
      const matched = matchRoutes(WORKSPACE_ROUTES, path)
      expect(matched, `${path} 未匹配到路由`).not.toBeNull()
      expect(matched?.at(-1)?.route.path, `${path} 落到了兜底路由`).not.toBe('*')
    }
  })

  it('lazyRoutes 的导出都被工作区路由引用，且路由表只引用真实导出', () => {
    const lazySource = readFileSync(join(appDirectory, 'lazyRoutes.tsx'), 'utf8')
    const workspaceSource = readFileSync(join(appDirectory, 'workspaceRoutes.tsx'), 'utf8')
    const routerSource = readFileSync(join(appDirectory, 'router.tsx'), 'utf8')
    const exported = [...lazySource.matchAll(/export const (\w+) = lazy/g)].map((match) => match[1])
    expect(exported.length).toBeGreaterThan(0)
    for (const name of exported) {
      const usedInWorkspace = new RegExp(`\\b${name}\\b`).test(workspaceSource)
      const usedInRouter = new RegExp(`\\b${name}\\b`).test(routerSource)
      expect(usedInWorkspace || usedInRouter, `${name} 已从 lazyRoutes 导出但未被路由引用`).toBe(true)
    }
    const importedBlock = workspaceSource.match(/import\s*\{([^}]*)\}\s*from\s*'\.\/lazyRoutes'/)
    expect(importedBlock).not.toBeNull()
    const imported = (importedBlock?.[1] ?? '')
      .split(',')
      .map((name) => name.trim())
      .filter(Boolean)
    for (const name of imported) {
      expect(exported, `${name} 从 lazyRoutes 导入但未实际导出`).toContain(name)
    }
  })

  it('旧 1204 统一工作台地址重定向到产品 BOM 定制页', () => {
    const list = matchRoutes(WORKSPACE_ROUTES, '/workbench/1204')
    expect(list?.at(-1)?.route.path).toBe('workbench/1204')
    expect((list?.at(-1)?.route.element as { props?: { to?: string } })?.props?.to).toBe('/bom/product')

    const view = matchRoutes(WORKSPACE_ROUTES, '/workbench/1204/view/BOM-1/01')
    expect(view?.at(-1)?.route.path).toBe('workbench/1204/view/:proNo/:edition')

    const edit = matchRoutes(WORKSPACE_ROUTES, '/workbench/1204/edit/BOM-1/01')
    expect(edit?.at(-1)?.route.path).toBe('workbench/1204/edit/:proNo/:edition')
  })

  it('未定义地址落到末位兜底路由（渲染 404 面板，不是空白面板）', () => {
    const matched = matchRoutes(WORKSPACE_ROUTES, '/不存在的页面')
    expect(matched).not.toBeNull()
    expect(matched?.at(-1)?.route.path).toBe('*')
  })

  // ADR-033 §11："只有 230103 权限的人进不去 230104，这是拆分的收益，要有用例钉住。"
  // 这里钉客户端一侧：三个配置面各自挂**自己**的读权限门，且链上不出现别的配置面的门
  // （串门 = 拆分的收益被抵消）。服务端一侧由 ConfigFacePermissionAnchorsTests 钉住——服务端才是权威。
  it('三个配置面各自挂自己的读权限门，互不串门', () => {
    const faces = [
      { path: '/admin/module-groups', moduleId: 230102 },
      { path: '/admin/module-buttons', moduleId: 230103 },
      { path: '/admin/module-actions', moduleId: 230104 },
    ]

    for (const face of faces) {
      const matched = matchRoutes(WORKSPACE_ROUTES, face.path)
      expect(matched, `${face.path} 未匹配到路由`).not.toBeNull()

      const permissions = (matched ?? [])
        .map((entry) => (entry.route.element as { props?: { permission?: unknown } } | undefined)?.props?.permission)
        .filter((value): value is string => typeof value === 'string')

      expect(permissions, `${face.path} 没有挂自己的读权限门`).toContain(`fallback-module.${face.moduleId}.read`)
      for (const other of faces.filter((item) => item.moduleId !== face.moduleId)) {
        expect(permissions, `${face.path} 挂上了别的配置面的门`).not.toContain(`fallback-module.${other.moduleId}.read`)
      }
    }
  })

  // 后台作业的五个模块各有自己的承载页与读权限门：任一作业的浏览权不得带出另一个作业的入口。
  it('后台作业各自挂自己的读权限门，不共用一个页面', () => {
    const jobs = [
      { path: '/jobs/mrp-recalc', moduleId: 230901 },
      { path: '/jobs/card-batch', moduleId: 180218 },
      { path: '/jobs/attendance-simulate', moduleId: 180654 },
      { path: '/jobs/attendance-extract', moduleId: 180659 },
      { path: '/jobs/attendance-adjust-wage', moduleId: 180505 },
    ]

    for (const job of jobs) {
      const matched = matchRoutes(WORKSPACE_ROUTES, job.path)
      expect(matched, `${job.path} 未匹配到路由`).not.toBeNull()

      const permissions = (matched ?? [])
        .map((entry) => (entry.route.element as { props?: { permission?: unknown } } | undefined)?.props?.permission)
        .filter((value): value is string => typeof value === 'string')

      expect(permissions, `${job.path} 没有挂自己的读权限门`).toContain(`fallback-module.${job.moduleId}.read`)
      for (const other of jobs.filter((item) => item.moduleId !== job.moduleId)) {
        expect(permissions, `${job.path} 挂上了别的作业的门`).not.toContain(`fallback-module.${other.moduleId}.read`)
      }
    }
  })
})
