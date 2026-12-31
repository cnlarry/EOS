<#
.SYNOPSIS
    连库门禁：FIELDS.NUMERIC_ROLE 兼容推导列的一致性与数值列显示格式。

.DESCRIPTION
    依据 docs/decisions/ADR-049-字段类型抽象化.md（D3、D5）与 ADR-038。
    `NUMERIC_ROLE` 在过渡期保留为**由抽象类型推导的兼容列**，读侧以 F_TYPE 为准；
    本门禁保证兼容列没有被单边改脏，并守住数值列显示口径：

      1) 兼容列推导一致：F_TYPE 为 AMOUNT/PRICE/QTY/RATE/PERCENT 时 NUMERIC_ROLE 必须等于
         F_TYPE；其余类型 NUMERIC_ROLE 必须为空（NULL）；
      2) NUMERIC_ROLE 非空值只能取 AMOUNT/QTY/PRICE/RATE/PERCENT；
      3) 五个语义族字段若有物理列，物理列必须属于数值类型
         （物理亲和性的完整断言见 check-field-type-alignment.ps1）；
      4) 数值列的显式显示格式必须带千分位（**所有数值类型**，不限金额）：写成 `0.00` / `0.##`
         这类型式会盖掉类型默认的分组，同一个列表里并排的数量列于是显示成 `600000.00`
         而不是 `600,000.00`（ADR-037 决定六的默认口径带千分位）。留空即走默认，视为合格；
      5) 复制型视图的字段必须与源表同名字段登记同一语义族（视图是独立 T_ID，
         整表复制 FIELDS 时漏一列就静默丢语义）。

.PARAMETER Report
    只输出报告、始终返回 0（用于盘点）；默认发现违规即返回 1。
#>
param(
    [switch] $Report
)

$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $root = Split-Path -Parent $PSScriptRoot
    . (Join-Path $root 'scripts/dev/eos-sql.ps1')

    $problems = New-Object System.Collections.ArrayList

    # 1) NUMERIC_ROLE 必须与抽象类型推导值一致（五个语义族=类型名，其余 NULL）
    $roleDrift = Invoke-EosSqlQuery -Query @"
SELECT LTRIM(RTRIM(f.T_ID)) + N'|' + LTRIM(RTRIM(f.F_ID)) + N'|' + LTRIM(RTRIM(ISNULL(f.F_TYPE, N'(空)')))
       + N'|' + LTRIM(RTRIM(ISNULL(f.NUMERIC_ROLE, N'(空)')))
FROM dbo.FIELDS AS f
WHERE ISNULL(f.NUMERIC_ROLE, N'') COLLATE Latin1_General_CS_AS <>
      CASE WHEN LTRIM(RTRIM(ISNULL(f.F_TYPE, N''))) IN
                (N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
           THEN LTRIM(RTRIM(f.F_TYPE)) ELSE N'' END COLLATE Latin1_General_CS_AS
ORDER BY f.T_ID, f.F_ID;
"@
    foreach ($r in @($roleDrift)) {
        $text = ([string]$r).Trim()
        if ($text) { [void]$problems.Add("NUMERIC_ROLE 与类型推导不一致：$text（表|字段|F_TYPE|NUMERIC_ROLE）") }
    }

    # 2) 非法枚举值
    $badRole = Invoke-EosSqlQuery -Query @"
SELECT LTRIM(RTRIM(f.T_ID)) + N'|' + LTRIM(RTRIM(f.F_ID)) + N'|' + f.NUMERIC_ROLE
FROM dbo.FIELDS AS f
WHERE f.NUMERIC_ROLE IS NOT NULL
  AND LTRIM(RTRIM(f.NUMERIC_ROLE)) NOT IN (N'AMOUNT', N'QTY', N'PRICE', N'RATE', N'PERCENT')
ORDER BY f.T_ID, f.F_ID;
"@
    foreach ($r in @($badRole)) {
        $key = ([string]$r).Trim()
        if ($key) { [void]$problems.Add("非法 NUMERIC_ROLE：$key") }
    }

    # 3) 五个语义族字段若有物理列，物理列必须是数值类型
    $notNumeric = Invoke-EosSqlQuery -Query @"
SELECT LTRIM(RTRIM(f.T_ID)) + N'|' + LTRIM(RTRIM(f.F_ID)) + N'|' + LTRIM(RTRIM(f.F_TYPE))
       + N'|' + ISNULL(TYPE_NAME(c.user_type_id), N'(无物理列)')
FROM dbo.FIELDS AS f
LEFT JOIN sys.columns c
  ON c.object_id = OBJECT_ID(N'dbo.' + QUOTENAME(LTRIM(RTRIM(f.T_ID)))) AND c.name = LTRIM(RTRIM(f.F_ID))
WHERE LTRIM(RTRIM(ISNULL(f.F_TYPE, N''))) IN (N'AMOUNT', N'QTY', N'PRICE', N'RATE', N'PERCENT')
  AND c.column_id IS NOT NULL
  AND LOWER(TYPE_NAME(c.user_type_id)) NOT IN
      (N'float', N'decimal', N'numeric', N'money', N'smallmoney', N'int', N'bigint', N'smallint', N'tinyint', N'real')
ORDER BY f.T_ID, f.F_ID;
"@
    foreach ($r in @($notNumeric)) {
        $text = ([string]$r).Trim()
        if ($text) { [void]$problems.Add("语义族字段物理列不是数值类：$text（表|字段|F_TYPE|物理类型）") }
    }

    # 4) 数值列的显式显示格式必须带千分位（所有数值类型，不限金额）。
    $ungroupedNumeric = Invoke-EosSqlQuery -Query @"
SELECT LTRIM(RTRIM(f.T_ID)) + N'|' + LTRIM(RTRIM(f.F_ID)) + N'|' + f.DISPLAY_FORMAT
FROM dbo.FIELDS AS f
WHERE LTRIM(RTRIM(ISNULL(f.F_TYPE, N''))) IN
      (N'DECIMAL', N'AMOUNT', N'PRICE', N'QTY', N'RATE', N'PERCENT')
  AND LTRIM(RTRIM(ISNULL(f.DISPLAY_FORMAT, N''))) <> N''
  AND CHARINDEX(N',', f.DISPLAY_FORMAT) = 0
ORDER BY f.T_ID, f.F_ID;
"@
    foreach ($r in @($ungroupedNumeric)) {
        $text = ([string]$r).Trim()
        if ($text) { [void]$problems.Add("数值显示格式缺千分位：$text（表|字段|格式；写 #,##0.00 一类分组格式，或留空）") }
    }

    # 5) 复制型视图的字段必须与源表同名字段登记同一语义族（比较推导后的 NUMERIC_ROLE）。
    $viewSource = @(
        @{ View = 'V_COP_ORDER_D_UNDELIVERED'; Source = 'COP_ORDER_D' }
        @{ View = 'V_COP_ORDER_D_UNPRODUCED'; Source = 'COP_ORDER_D' }
        @{ View = 'V_COP_SEND_D_UNRECONCILED'; Source = 'COP_SEND_D' }
        @{ View = 'V_PUR_RECEIVE_D_UNRECONCILED'; Source = 'PUR_RECEIVE_D' }
        @{ View = 'V_COP_ACCOUNT_M'; Source = 'COP_ACCOUNT_M' }
        @{ View = 'V_PUR_DUE_M'; Source = 'PUR_DUE_M' }
    )
    $pairsSql = ($viewSource | ForEach-Object { "SELECT N'$($_.View)' AS V, N'$($_.Source)' AS S" }) -join ' UNION ALL '
    $roleDrift = Invoke-EosSqlQuery -Query @"
WITH MAP AS ($pairsSql)
SELECT m.V + N'|' + f.F_ID + N'|' + ISNULL(f.F_TYPE, N'(空)') + N'|' + ISNULL(s.F_TYPE, N'(空)')
FROM MAP AS m
JOIN dbo.FIELDS AS f ON LTRIM(RTRIM(f.T_ID)) = m.V
JOIN dbo.FIELDS AS s ON LTRIM(RTRIM(s.T_ID)) = m.S AND LTRIM(RTRIM(s.F_ID)) = LTRIM(RTRIM(f.F_ID))
WHERE ISNULL(f.NUMERIC_ROLE, N'') <> ISNULL(s.NUMERIC_ROLE, N'')
ORDER BY m.V, f.F_ID;
"@
    foreach ($r in @($roleDrift)) {
        $text = ([string]$r).Trim()
        if ($text) { [void]$problems.Add("视图字段语义族与源表不一致：$text（视图|字段|视图类型|源表类型）") }
    }

    if ($problems.Count -eq 0) {
        Write-Output 'PASS NUMERIC_ROLE 与类型推导一致、枚举合法、语义族物理列为数值类、数值显示格式带千分位、视图字段语义族与源表一致'
        exit 0
    }

    Write-Output "FAIL 共 $($problems.Count) 项："
    $problems | Select-Object -First 40 | ForEach-Object { Write-Output "  $_" }
    if ($problems.Count -gt 40) { Write-Output "  ...（其余 $($problems.Count - 40) 项略）" }
    if ($Report) { Write-Output '（-Report 模式，不计为失败）'; exit 0 }
    exit 1
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
