<#
.SYNOPSIS
    ONLY_CHOOSE 覆盖率门禁：每个"有启用数据源的可编辑外键字段"必须已标记 ONLY_CHOOSE=1，
    或在 scripts/only-choose-exceptions.txt 的显式例外清单里（历史孤儿引用字段）。

.DESCRIPTION
    防止新增外键字段时漏配"只能选择"与服务端引用存在性守卫。例外清单是具名技术债，
    清掉孤儿数据或修正多来源映射后应从清单删除，下次运行会要求重新归类。
#>
[CmdletBinding()]
param([string]$Root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

. (Join-Path $Root 'scripts\dev\eos-sql.ps1')

$exceptionFile = Join-Path $Root 'scripts\only-choose-exceptions.txt'
$exceptions = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
if (Test-Path -LiteralPath $exceptionFile) {
    foreach ($line in Get-Content -LiteralPath $exceptionFile -Encoding utf8) {
        $text = $line.Trim()
        if (-not $text -or $text.StartsWith('#')) { continue }
        [void]$exceptions.Add($text)
    }
}

$rows = @(Invoke-EosSqlQuery -Query @"
SELECT CONCAT(LTRIM(RTRIM(f.T_ID)),'.',LTRIM(RTRIM(f.F_ID)))
FROM dbo.FIELDS f
WHERE ISNULL(f.IS_VIRTUAL,0)=0 AND ISNULL(f.IS_READONLY,0)=0 AND ISNULL(f.IS_AUTOINC,0)=0
  AND f.F_ID NOT IN (N'CREATED_BY',N'CREATED_TIME',N'MODIFIED_BY',N'MODIFIED_TIME',
                     N'APPROVED_BY',N'APPROVED_TIME',N'FINISHED_BY',N'FINISHED_TIME')
  AND ISNULL(f.ONLY_CHOOSE,0)=0
  AND EXISTS (SELECT 1 FROM dbo.FIELD_DATASOURCE d
              WHERE d.T_ID=f.T_ID AND d.F_ID=f.F_ID AND d.ACTIVE_TAG=1
                AND LTRIM(RTRIM(ISNULL(d.SOURCE_T_ID,N'')))<>N'');
"@)

$missing = @()
foreach ($key in $rows) {
    $text = $key.Trim()
    if ($text -and -not $exceptions.Contains($text)) { $missing += $text }
}

$verified = @(Invoke-EosSqlQuery -Query "SELECT CONCAT(LTRIM(RTRIM(T_ID)),'.',LTRIM(RTRIM(F_ID))) FROM dbo.FIELDS WHERE ISNULL(ONLY_CHOOSE,0)=1 AND EXISTS (SELECT 1 FROM dbo.FIELD_DATASOURCE d WHERE d.T_ID=FIELDS.T_ID AND d.F_ID=FIELDS.F_ID AND d.ACTIVE_TAG=1 AND LTRIM(RTRIM(ISNULL(d.SOURCE_T_ID,N'')))<>N'') AND ISNULL(IS_VIRTUAL,0)=0 AND ISNULL(IS_READONLY,0)=0;")

if ($missing.Count -gt 0) {
    Write-Host "[FAIL] 有 $($missing.Count) 个外键字段既未标记 ONLY_CHOOSE，也不在例外清单里："
    $missing | ForEach-Object { Write-Host "  - $_" }
    exit 1
}

Write-Host "[PASS] ONLY_CHOOSE 覆盖完整：已标记 $($verified.Count) 个字段；显式例外 $($exceptions.Count) 个（见 scripts/only-choose-exceptions.txt）。"
exit 0
