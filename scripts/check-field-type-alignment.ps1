#Requires -Version 7.0
<#
.SYNOPSIS
    连库门禁：FIELDS.F_TYPE 必须是 14 个系统抽象类型之一，且与物理列亲和性一致（ADR-049）。

.DESCRIPTION
    F_TYPE 自迁移 486 起只承载系统抽象类型（TEXT / LONG_TEXT / INTEGER / DECIMAL /
    AMOUNT / PRICE / QTY / RATE / PERCENT / DATE / DATETIME / TIME / BOOLEAN / GUID），
    物理类型/长度/精度/小数位只从 sys.columns 读取。值转换按物理类型执行，但元数据必须说对话：
    `AMOUNT` 落在 `nvarchar` 列上、`INTEGER` 落在 `date` 列上属于配置错误，会造成显示/校验口径偏差。

    两项断言：
      1) F_TYPE 必须是 14 个抽象类型代码（大小写敏感，全大写）；
      2) 有物理列的字段，F_TYPE 必须属于该物理列的亲和性集合（虚拟字段无物理列不参与）。
    `binary` 等历史异常物理列归 TEXT 的已知项在脚本内具名放行、只减不增。

    亲和性判据是唯一真源：同一 SQL 片段既跑真实库也跑 -SelfTest 合成样本。

.PARAMETER SelfTest
    判别性自检：用合成样本对驱动同一条判据，合规必须放行、违规必须命中。

.EXAMPLE
    pwsh scripts/check-field-type-alignment.ps1
    pwsh scripts/check-field-type-alignment.ps1 -SelfTest
#>
param(
    [switch] $SelfTest
)

$ErrorActionPreference = 'Stop'

<#
  亲和性判据（唯一真源）：{0} 是"声明抽象类型"表达式，{1} 是"物理类型"表达式。
  合法 = 声明类型与物理类型属于同一亲和性集合。
#>
$script:AffinityMatch = @"
(
  (LTRIM(RTRIM(ISNULL({0},''))) = 'TEXT'
   AND {1} IN ('nvarchar','varchar','nchar','char','sysname','text','ntext'))
  OR (LTRIM(RTRIM(ISNULL({0},''))) = 'LONG_TEXT'
   AND {1} IN ('nvarchar','varchar','text','ntext'))
  OR (LTRIM(RTRIM(ISNULL({0},''))) = 'INTEGER'
   AND {1} IN ('int','bigint','smallint','tinyint'))
  OR (LTRIM(RTRIM(ISNULL({0},''))) IN ('DECIMAL','AMOUNT','PRICE','QTY','RATE','PERCENT')
   AND {1} IN ('decimal','numeric','float','real','money','smallmoney'))
  OR (LTRIM(RTRIM(ISNULL({0},''))) = 'DATE' AND {1} = 'date')
  OR (LTRIM(RTRIM(ISNULL({0},''))) = 'DATETIME'
   AND {1} IN ('datetime','datetime2','smalldatetime','datetimeoffset'))
  OR (LTRIM(RTRIM(ISNULL({0},''))) = 'TIME' AND {1} = 'time')
  OR (LTRIM(RTRIM(ISNULL({0},''))) = 'BOOLEAN' AND {1} = 'bit')
  OR (LTRIM(RTRIM(ISNULL({0},''))) = 'GUID' AND {1} = 'uniqueidentifier')
)
"@

$script:AbstractTypes = @(
    'TEXT', 'LONG_TEXT', 'INTEGER', 'DECIMAL', 'AMOUNT', 'PRICE', 'QTY', 'RATE', 'PERCENT',
    'DATE', 'DATETIME', 'TIME', 'BOOLEAN', 'GUID'
)

function Format-AffinityMatch([string] $Declared, [string] $Physical) {
    return $script:AffinityMatch -f $Declared, $Physical
}

try {
    [Console]::OutputEncoding = [Text.Encoding]::UTF8
    $root = Split-Path -Parent $PSScriptRoot
    . (Join-Path $PSScriptRoot 'dev/eos-sql.ps1')

    if ($SelfTest) {
        $cases = @(
            @{ Declared = 'TEXT'; Physical = 'nvarchar'; Expect = $true },
            @{ Declared = 'TEXT'; Physical = 'nchar'; Expect = $true },
            @{ Declared = 'AMOUNT'; Physical = 'decimal'; Expect = $true },
            @{ Declared = 'QTY'; Physical = 'float'; Expect = $true },
            @{ Declared = 'INTEGER'; Physical = 'smallint'; Expect = $true },
            @{ Declared = 'DATETIME'; Physical = 'datetime'; Expect = $true },
            @{ Declared = 'DATE'; Physical = 'datetime'; Expect = $false },
            @{ Declared = 'INTEGER'; Physical = 'date'; Expect = $false },
            @{ Declared = 'TEXT'; Physical = 'binary'; Expect = $false },
            @{ Declared = 'BOOLEAN'; Physical = 'nvarchar'; Expect = $false },
            @{ Declared = 'AMOUNT'; Physical = 'int'; Expect = $false }
        )
        $rows = ($cases | ForEach-Object { "('{0}','{1}')" -f $_.Declared, $_.Physical }) -join ','
        $sql = @"
SET NOCOUNT ON;
DECLARE @c TABLE (declared sysname, physical sysname);
INSERT @c VALUES $rows;
SELECT CONCAT(c.declared, '/', c.physical, '=', CASE WHEN $(Format-AffinityMatch 'c.declared' 'c.physical') THEN '1' ELSE '0' END)
FROM @c c;
"@
        $lines = @(Invoke-EosSqlQuery -Query $sql | ForEach-Object { $_.Trim() })
        $failures = @()
        foreach ($case in $cases) {
            $key = "$($case.Declared)/$($case.Physical)"
            $line = $lines | Where-Object { $_ -like "$key=*" } | Select-Object -First 1
            $actual = $line -like '*=1'
            if ($actual -ne $case.Expect) { $failures += "$key 期望 $($case.Expect) 实际 $actual" }
        }
        if ($failures.Count -gt 0) {
            Write-Output "FAIL 自检：$($failures -join '; ')"
            exit 1
        }
        Write-Output "PASS 自检：$($cases.Count) 条亲和性样本结论全对"
        exit 0
    }

    $allowPhysicalMismatch = @(
        # 历史 binary 列（AUDIT_FIELD_CHANGE.VALUE_HASH）统一归 TEXT 仅作亲和性提示，只减不增
        'AUDIT_FIELD_CHANGE.VALUE_HASH'
    )

    $abstractList = ($script:AbstractTypes | ForEach-Object { "N'$_'" }) -join ','
    $sql = @"
SET NOCOUNT ON;
SELECT CONCAT(LTRIM(RTRIM(f.T_ID)), '.', LTRIM(RTRIM(f.F_ID)),
              '|', LTRIM(RTRIM(ISNULL(f.F_TYPE, '<空>'))),
              '|', ISNULL(TYPE_NAME(c.user_type_id), '<无>'))
  FROM dbo.FIELDS f
  LEFT JOIN sys.objects o
    ON o.name = LTRIM(RTRIM(f.T_ID)) AND o.type IN ('U', 'V') AND o.schema_id = SCHEMA_ID(N'dbo')
  LEFT JOIN sys.columns c
    ON c.object_id = o.object_id AND c.name = LTRIM(RTRIM(f.F_ID))
 WHERE f.F_TYPE IS NULL
    OR f.F_TYPE COLLATE Latin1_General_CS_AS NOT IN ($abstractList)
    OR (c.column_id IS NOT NULL
        AND NOT $(Format-AffinityMatch 'f.F_TYPE' 'TYPE_NAME(c.user_type_id)'))
 ORDER BY f.T_ID, f.F_ID;
"@
    $rows = @(Invoke-EosSqlQuery -Query $sql | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    $problems = @()
    foreach ($row in $rows) {
        $parts = $row -split '\|'
        if ($parts.Count -lt 3) { continue }
        if ($allowPhysicalMismatch -contains $parts[0]) { continue }
        $problems += $row
    }

    # CK_FIELDS_TYPE 约束必须存在（只允许 14 个抽象代码）
    $constraint = @(Invoke-EosSqlQuery -Query "SELECT name FROM sys.check_constraints WHERE parent_object_id=OBJECT_ID(N'dbo.FIELDS') AND name=N'CK_FIELDS_TYPE';" | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' })
    if ($constraint.Count -eq 0) {
        $problems += '缺失约束 CK_FIELDS_TYPE（FIELDS.F_TYPE 必须只允许 14 个抽象代码）'
    }

    if ($problems.Count -gt 0) {
        Write-Output "FAIL F_TYPE 抽象类型/物理亲和性不一致，共 $($problems.Count) 处（表|字段|声明|物理）："
        $problems | Select-Object -First 30 | ForEach-Object { Write-Output "  $_" }
        if ($problems.Count -gt 30) { Write-Output "  …… 其余 $($problems.Count - 30) 处略" }
        Write-Output '  修法：字段类型只取 14 个抽象代码（ADR-049），物理亲和性不一致按字段设置改成正确类型；虚拟字段无物理列不参与。'
        exit 1
    }

    Write-Output 'PASS F_TYPE 全为 14 个抽象代码且与物理列亲和性一致（CK_FIELDS_TYPE 存在）'
    exit 0
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
