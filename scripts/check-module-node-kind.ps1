<#
.SYNOPSIS
    菜单节点形态（dbo.V_MODULE_NODE）与形态外配置残留巡检。

.DESCRIPTION
    `MODULES` 一行是**菜单节点**，不是"模块"，实测 357 行分三形态：
    统一工作台模块（有主表，M_URL 留空或 /workbench）、自定义承载页（M_URL 是精确路径）、
    纯目录节点（无主表且无承载页）。三形态能配的东西完全不同，而这个判定此前散落在多处
    SQL 里各自推断，写法已经出现分歧（同一行在不同路径上会被判成"是/不是模块"）。

    迁移 340 把判据收口到唯一一处 SQL 定义 `dbo.V_MODULE_NODE`（代码侧对应
    `ModuleRouteValidator.ResolveKind`，两侧共用取值 WORKBENCH / CUSTOMPAGE / DIRECTORY），
    并清掉了非工作台节点上**没有消费方**的工作台配置残留。本脚本守住那次收口的成果：

      ① 判据存在且取值封闭：`dbo.V_MODULE_NODE` 必须在，NODE_KIND 只允许三个取值；
      ② 能力面一致：声明启用统一表单的模块（`MODULES.UNIFIED_FORM_ENABLED`，迁移 355 起能力进库、
         现读）必须有操作主表，且形态不能是目录。ADR-039 D2 起形态与能力解耦：
         定制页也可以有单据面（1204 列表自绘、维护仍走统一表单），所以不再要求必须是 WORKBENCH；
         没有主表则装配不出表单，用户点进去必 404。
      ③ 形态外无残留：非工作台节点上不得有排序字段 / 不可解批 / 自动批核 / 可复制 /
         异常不可保存 / 明细必需字段 / 无明细不可保存 / 效果引擎开关 /
         表单打开方式。它们只有工作台定义与效果引擎会消费。
      ④ 脏标记合法：`WORKBENCH_MODULE_DIRTY` 只允许出现在"有单据面"的模块上（工作台，或声明了
         统一表单的定制页），且不得指向已不存在的编号——编号级联语句不覆盖这张表，保存路径已改为
         "撤销旧编号的行"。没有单据面的模块不需要发布快照，挂脏只会永久占着待发布清单。
      ⑤ 非工作台节点不得留当前快照（运行期"有快照就一定用快照"，形态变更后遗留的快照会让旧定义继续生效）。
      ⑥ **配置面定制页不得改回统一表单**：2201（报表排序汇总设置）必须保持 CUSTOMPAGE 且
         UNIFIED_FORM_ENABLED = 0。它的写路径带级联删除（REPORT_SORT / REPORT_INBOX /
         REPORT_SUBSCRIPTION / REPORT_USER_STATE / SYS_USER_REPORT_PRINT）与跨表校验
         （版式包必须存在且同模块、开单公司必须存在、报表编号正则、排序字段白名单）；
         换成通用管线会留下孤儿行、放过坏配置，且这些校验没有第二处实现。

    刻意不查（都有真实消费方，与形态无关）：`MASTER_TABLE` / `DETAIL_TABLE`（报表数据集、
    搜索中心、统一选择器与助手指标的锚点）、`FILTER`（报表与选择器的**实时**数据范围）、
    `SEARCH_1/2`（搜索中心是独立于承载页的可达面）。

.EXAMPLE
    pwsh scripts/check-module-node-kind.ps1     # exit 0 = 形态判据与配置面一致
#>
[CmdletBinding()]
param(
    [string] $ConnectionString
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

try {
    . (Join-Path $PSScriptRoot 'dev/eos-sql.ps1')

    # ① 判据必须存在：缺它说明迁移 340 没落库，后续所有按形态的判定都会跑偏
    $exists = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT CASE WHEN OBJECT_ID(N'dbo.V_MODULE_NODE', N'V') IS NULL THEN N'MISSING' ELSE N'OK' END;
'@

    $unknownKind = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT N'UNKNOWN_KIND | ' + n.NODE_KIND
FROM dbo.V_MODULE_NODE n
WHERE n.NODE_KIND NOT IN (N'WORKBENCH', N'CUSTOMPAGE', N'DIRECTORY')
GROUP BY n.NODE_KIND;
'@

    # ② 统一表单能力（MODULES.UNIFIED_FORM_ENABLED）必须带主表，且形态不能是目录：
    #    能力位就是"运行期有统一表单"的准入面（迁移 355 之前是 appsettings 名单）。
    #    ADR-039 D2 之后形态与能力解耦：CUSTOMPAGE 也可以有单据面（1204 的列表自绘、
    #    维护仍走统一表单），所以这里不再要求必须是 WORKBENCH——只禁止目录。
    $formEnabledCount = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT CONVERT(nvarchar(20), COUNT(*)) FROM dbo.MODULES WHERE ISNULL(UNIFIED_FORM_ENABLED, 0) = 1;
'@
    $formEnabledCount = @($formEnabledCount | Where-Object { $_ -and $_.Trim() -ne '' })
    if ($formEnabledCount.Count -eq 0 -or [int]($formEnabledCount[0].Trim()) -eq 0) {
        Write-Output 'FAIL module node kind probe error: 没有任何模块声明启用统一表单，无法核对形态一致性（判据恒真）。'
        exit 2
    }

    $whitelistDrift = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT N'NOT_WORKBENCH | ' + CONVERT(nvarchar(20), m.M_IDX) + N' ' + LTRIM(RTRIM(ISNULL(m.M_DESC, N'')))
       + N' 形态=' + n.NODE_KIND
FROM dbo.MODULES m
INNER JOIN dbo.V_MODULE_NODE n ON n.M_IDX = m.M_IDX
WHERE ISNULL(m.UNIFIED_FORM_ENABLED, 0) = 1 AND n.NODE_KIND NOT IN (N'WORKBENCH', N'CUSTOMPAGE')
UNION ALL
SELECT N'NO_MASTER_TABLE | ' + CONVERT(nvarchar(20), m.M_IDX) + N' ' + LTRIM(RTRIM(ISNULL(m.M_DESC, N'')))
FROM dbo.MODULES m
WHERE ISNULL(m.UNIFIED_FORM_ENABLED, 0) = 1 AND LTRIM(RTRIM(ISNULL(m.MASTER_TABLE, N''))) = N'';
'@

    # ③ 形态外残留：判据用与保存路径相同的归一化口径（空白串按"没填"）
    $residue = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT N'RESIDUE | ' + CONVERT(nvarchar(20), m.M_IDX) + N' ' + LTRIM(RTRIM(ISNULL(m.M_DESC, N'')))
       + N' (' + n.NODE_KIND + N')'
FROM dbo.MODULES m
INNER JOIN dbo.V_MODULE_NODE n ON n.M_IDX = m.M_IDX
WHERE n.NODE_KIND <> N'WORKBENCH'
  -- 有单据面的定制页保留这些配置：写入仍走统一表单管线，它们都有消费方（ADR-039 D2）
  AND ISNULL(m.UNIFIED_FORM_ENABLED, 0) = 0
  AND (NULLIF(LTRIM(RTRIM(ISNULL(m.SORT_FIELDS, N''))), N'') IS NOT NULL
    OR NULLIF(LTRIM(RTRIM(ISNULL(m.NOT_BACK_FIELDS_M, N''))), N'') IS NOT NULL
    OR NULLIF(LTRIM(RTRIM(ISNULL(m.FORM_OPEN_MODE, N''))), N'') IS NOT NULL
    OR m.FORM_DIALOG_WIDTH IS NOT NULL
    OR m.FORM_DIALOG_HEIGHT IS NOT NULL
    OR ISNULL(m.AUTO_APPROVE, 0) = 1
    OR ISNULL(m.IF_COPY, 0) = 1
    OR ISNULL(m.ERROR_NO_SAVE, 0) = 1
    OR ISNULL(m.APPROVE_ENABLED, 0) = 1
    OR EXISTS (SELECT 1 FROM dbo.MODULE_DETAIL_TABLES d WITH (NOLOCK) WHERE d.M_IDX = m.M_IDX
               AND (NULLIF(LTRIM(RTRIM(ISNULL(d.NOT_BACK_FIELDS, N''))), N'') IS NOT NULL
                 OR NULLIF(LTRIM(RTRIM(ISNULL(d.DETAIL_NO_FIELDS, N''))), N'') IS NOT NULL
                 OR ISNULL(d.DETAIL_NO_SAVE, 0) = 1)));
'@

    # ④ 脏标记只属于统一工作台模块：定制页与目录**不走发布流程**（230101 对该形态本来就不给
    #    发布入口，保存路径 MenuAdminRepository 也按形态清脏）。给它们标脏只会在待发布清单里
    #    挂上永远发不出来的条目。
    $dirtyDrift = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT N'DIRTY | ' + CONVERT(nvarchar(20), d.M_IDX) + N' 形态=' + ISNULL(n.NODE_KIND, N'(编号不存在)')
FROM dbo.WORKBENCH_MODULE_DIRTY d
LEFT JOIN dbo.V_MODULE_NODE n ON n.M_IDX = d.M_IDX
WHERE n.NODE_KIND IS NULL OR n.NODE_KIND <> N'WORKBENCH';
'@

    # ⑤ 非工作台节点不得有当前快照。运行期判据是"**有快照就一定用快照**"
    #    （见 WorkbenchDefinitionBuilder.GetDefinitionAsync），所以形态变更后遗留的快照会让
    #    运行期继续用旧定义——主键序、表名、效果动作段都可能是旧的，表现为"改了没生效"或
    #    "记录打不开"。定制页的定义每请求实时装配，没有"发布"这一步。
    $snapshotDrift = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT N'SNAPSHOT | ' + CONVERT(nvarchar(20), s.M_IDX) + N' 形态=' + ISNULL(n.NODE_KIND, N'(编号不存在)')
       + N' 版本=' + CONVERT(nvarchar(10), s.VERSION)
FROM dbo.WORKBENCH_DEFINITION_SNAPSHOT s
LEFT JOIN dbo.V_MODULE_NODE n ON n.M_IDX = s.M_IDX
WHERE s.IS_CURRENT = 1 AND (n.NODE_KIND IS NULL OR n.NODE_KIND <> N'WORKBENCH');
'@

    # ⑥ 配置面定制页不得改回统一表单：2201 报表排序汇总设置的写路径在 ReportAdminController
    #    （级联删除 5 张引用表 + 版式/公司/编号/字段白名单校验），换成统一表单的通用管线
    #    既没有级联也没有这些校验。约束原文见 docs/guide/50-统一报表.md。
    $pinnedMissing = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT CONVERT(nvarchar(20), COUNT(*)) FROM dbo.MODULES WHERE M_IDX = 2201;
'@

    $configFaceDrift = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT N'CONFIG_FACE_AS_FORM | ' + CONVERT(nvarchar(20), m.M_IDX) + N' ' + LTRIM(RTRIM(ISNULL(m.M_DESC, N'')))
       + N' 形态=' + ISNULL(n.NODE_KIND, N'(编号不存在)')
FROM dbo.MODULES m
LEFT JOIN dbo.V_MODULE_NODE n ON n.M_IDX = m.M_IDX
WHERE m.M_IDX = 2201
  AND (n.NODE_KIND IS NULL OR n.NODE_KIND <> N'CUSTOMPAGE' OR ISNULL(m.UNIFIED_FORM_ENABLED, 0) = 1);
'@

    # 覆盖范围写入结论（形态分布是这条门禁的"分母"，读的人要一眼看得出查了什么）
    $shape = Invoke-EosSqlQuery -ConnectionString $ConnectionString -Query @'
SELECT N'SHAPE | ' + n.NODE_KIND + N'=' + CONVERT(nvarchar(10), COUNT(*))
FROM dbo.V_MODULE_NODE n
GROUP BY n.NODE_KIND
ORDER BY n.NODE_KIND;
'@
}
catch {
    Write-Output "FAIL module node kind probe error: $($_.Exception.Message)"
    exit 2
}

$exists = @($exists | Where-Object { $_ -and $_.Trim() -ne '' })
$unknownKind = @($unknownKind | Where-Object { $_ -and $_.Trim() -ne '' })
$whitelistDrift = @($whitelistDrift | Where-Object { $_ -and $_.Trim() -ne '' })
$residue = @($residue | Where-Object { $_ -and $_.Trim() -ne '' })
$dirtyDrift = @($dirtyDrift | Where-Object { $_ -and $_.Trim() -ne '' })
$snapshotDrift = @($snapshotDrift | Where-Object { $_ -and $_.Trim() -ne '' })
$configFaceDrift = @($configFaceDrift | Where-Object { $_ -and $_.Trim() -ne '' })
$shape = @($shape | Where-Object { $_ -and $_.Trim() -ne '' })
$pinnedMissing = @($pinnedMissing | Where-Object { $_ -and $_.Trim() -ne '' })

if ($exists.Count -eq 0 -or $exists[0].Trim() -ne 'OK') {
    Write-Output 'FAIL dbo.V_MODULE_NODE is missing (migration 340 has not been applied): every shape-based judgement depends on it.'
    exit 1
}

if ($unknownKind.Count -gt 0) {
    Write-Output 'FAIL dbo.V_MODULE_NODE returns a kind outside the closed set WORKBENCH / CUSTOMPAGE / DIRECTORY:'
    $unknownKind | ForEach-Object { Write-Output "  $_" }
    exit 1
}

if ($whitelistDrift.Count -gt 0) {
    Write-Output 'FAIL modules declaring a unified form must be WORKBENCH nodes with a master table (UNIFIED_FORM_ENABLED is the only source of "has a unified form at runtime"):'
    $whitelistDrift | ForEach-Object { Write-Output "  $_" }
    exit 1
}

if ($residue.Count -gt 0) {
    Write-Output 'FAIL non-workbench nodes still carry workbench-only configuration (it has no consumer there: the definition is never assembled and the effect engine never runs):'
    $residue | ForEach-Object { Write-Output "  $_" }
    exit 1
}

if ($dirtyDrift.Count -gt 0) {
    Write-Output 'FAIL WORKBENCH_MODULE_DIRTY holds rows for non-workbench or non-existent modules (they would sit in the "pending publish" list forever):'
    $dirtyDrift | ForEach-Object { Write-Output "  $_" }
    exit 1
}

if ($snapshotDrift.Count -gt 0) {
    Write-Output 'FAIL non-workbench nodes hold a current definition snapshot (the runtime prefers the snapshot whenever one exists, so a leftover drives stale keys/tables/rules):'
    $snapshotDrift | ForEach-Object { Write-Output "  $_" }
    exit 1
}

if ($pinnedMissing.Count -eq 0 -or [int]($pinnedMissing[0].Trim()) -eq 0) {
    Write-Output 'FAIL module 2201 (report definition maintenance) is missing from MODULES: its custom page /admin/report-setup and the ReportAdminController write path are pinned together.'
    exit 1
}

if ($configFaceDrift.Count -gt 0) {
    Write-Output 'FAIL a configuration-face custom page was turned into a unified form (it would gain a second write path without the cascade delete and cross-table validation of ReportAdminController):'
    $configFaceDrift | ForEach-Object { Write-Output "  $_" }
    exit 1
}

$shapeText = ($shape | ForEach-Object { $_.Trim() -replace '^SHAPE \| ', '' }) -join ', '
Write-Output "PASS module node kind is judged in one place (dbo.V_MODULE_NODE) and the configuration surface follows it ($($formEnabledCount[0].Trim()) form-enabled modules checked; shapes: $shapeText)."
exit 0
