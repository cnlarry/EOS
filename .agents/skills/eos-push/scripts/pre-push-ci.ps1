#Requires -Version 7.0
<#
.SYNOPSIS
    推送前本地复现 EOS CI（web / api / gates 三个 job）并汇总结果。

.DESCRIPTION
    以 `.github/workflows/ci.yml` 为准：
    - gates：动态读取 ci.yml 中所有 `run: ./scripts/...` 静态门禁并逐个执行；
    - web：EOS.Web 下 `npm run lint` / `npm run build` / `npm test`（node_modules 不存在时先 `npm ci`）；
    - api：根目录 `dotnet build EOS.slnx -c Release`，再跑离线测试
      `Category!=Integration&Category!=Tool`（与 CI 同过滤口径）。

    任一失败即退出 1。本脚本只读源码/跑检查，不推送、不改仓库文件；日志落到临时目录。
#>
param(
    [string]$LogRoot = '',
    [int]$TailLines = 60
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

if ([string]::IsNullOrWhiteSpace($LogRoot)) {
    $LogRoot = Join-Path ([IO.Path]::GetTempPath()) 'eos-push-ci'
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
if (-not (Test-Path -LiteralPath (Join-Path $root 'EOS.Web\package.json'))) {
    Write-Host 'FAIL 未能从脚本位置定位仓库根（期望 EOS.Web\package.json）' -ForegroundColor Red
    exit 1
}
Set-Location $root

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logDir = Join-Path $LogRoot $stamp
$null = New-Item -ItemType Directory -Path $logDir -Force
$failures = [System.Collections.Generic.List[string]]::new()
$total = 0

function Invoke-LoggedStep {
    param(
        [string]$Name,
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory = $root
    )
    $script:total++
    $safeName = ($Name -replace '[^\w.-]+', '-')
    $logPath = Join-Path $logDir "$safeName.log"
    Push-Location $WorkingDirectory
    try {
        $lines = @(& $FilePath @Arguments 2>&1 | ForEach-Object { "$_" })
        $exitCode = $LASTEXITCODE
    }
    catch {
        $lines = @($_.Exception.Message)
        $exitCode = 1
    }
    finally {
        Pop-Location
    }
    Set-Content -LiteralPath $logPath -Value ($lines -join "`n") -Encoding utf8
    if ($exitCode -eq 0) {
        Write-Host "PASS $Name" -ForegroundColor Green
    }
    else {
        Write-Host "FAIL $Name（exit=$exitCode，日志：$logPath）" -ForegroundColor Red
        foreach ($line in @($lines | Select-Object -Last $TailLines)) {
            Write-Host "  $line" -ForegroundColor DarkGray
        }
        $script:failures.Add($Name)
    }
}

$pwsh = Join-Path $PSHOME 'pwsh.exe'
if (-not (Test-Path -LiteralPath $pwsh)) { $pwsh = Join-Path $PSHOME 'pwsh' }
if (-not (Test-Path -LiteralPath $pwsh)) { $pwsh = 'pwsh' }

$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
$npm = if ($npmCmd) { $npmCmd.Source } else { 'npm' }

$dotnetCmd = Get-Command dotnet -ErrorAction SilentlyContinue
$dotnet = if ($dotnetCmd) { $dotnetCmd.Source } else { 'dotnet' }

Write-Host "== 本地 CI 等价检查（日志目录：$logDir）" -ForegroundColor Cyan

# ---- 1. 静态门禁（与 ci.yml 的 gates job 同源）----
$ciPath = Join-Path $root '.github\workflows\ci.yml'
if (-not (Test-Path -LiteralPath $ciPath)) {
    Write-Host 'FAIL 找不到 .github/workflows/ci.yml，无法确认 CI 门禁清单' -ForegroundColor Red
    exit 1
}
$ciText = Get-Content -LiteralPath $ciPath -Raw -Encoding utf8
$gateCommands = @()
$seenGates = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($match in [regex]::Matches($ciText, '(?m)^[ \t]*run:[ \t]*(\./(?:scripts|docs/guide/_tools)/[\w./-]+\.ps1)(?:[ \t]+([^\r\n]+?))?[ \t]*\r?$')) {
    $relativeScript = $match.Groups[1].Value
    $argText = $match.Groups[2].Value.Trim()
    if (-not $seenGates.Add($relativeScript)) { continue }
    [string[]]$arguments = @()
    if (-not [string]::IsNullOrWhiteSpace($argText)) { $arguments = [string[]]@($argText -split '\s+') }
    $gateCommands += [pscustomobject]@{ Script = $relativeScript; Arguments = $arguments }
}
if ($gateCommands.Count -eq 0) {
    Write-Host 'FAIL ci.yml 中没有解析到静态门禁脚本（解析规则需要跟上 CI 写法）' -ForegroundColor Red
    exit 1
}
foreach ($gate in $gateCommands) {
    $gatePath = Join-Path $root $gate.Script
    $gateName = [IO.Path]::GetFileNameWithoutExtension($gate.Script)
    if ($gate.Script -like 'docs/guide/_tools/*') { $gateName = "freshness-$gateName" }
    Invoke-LoggedStep -Name "gates/$gateName" -FilePath $pwsh -Arguments (@('-NoProfile', '-File', $gatePath) + $gate.Arguments)
}

# ---- 2. 前端 job ----
$webDir = Join-Path $root 'EOS.Web'
if (-not (Test-Path -LiteralPath (Join-Path $webDir 'node_modules'))) {
    Write-Host 'INFO EOS.Web/node_modules 不存在，执行 npm ci' -ForegroundColor Yellow
    Invoke-LoggedStep -Name 'web/npm-ci' -FilePath $npm -Arguments @('ci', '--no-audit', '--no-fund') -WorkingDirectory $webDir
}
else {
    Write-Host 'INFO 检测到 EOS.Web/node_modules，复用现有依赖（依赖文件变更后请手动 npm ci）' -ForegroundColor DarkGray
}
Invoke-LoggedStep -Name 'web/lint' -FilePath $npm -Arguments @('run', 'lint') -WorkingDirectory $webDir
Invoke-LoggedStep -Name 'web/build' -FilePath $npm -Arguments @('run', 'build') -WorkingDirectory $webDir
Invoke-LoggedStep -Name 'web/test' -FilePath $npm -Arguments @('test') -WorkingDirectory $webDir

# ---- 3. 后端 job ----
Invoke-LoggedStep -Name 'api/build' -FilePath $dotnet -Arguments @('build', 'EOS.slnx', '-c', 'Release')
Invoke-LoggedStep -Name 'api/test' -FilePath $dotnet -Arguments @(
    'test', 'EOS.API.Tests\EOS.API.Tests.csproj', '-c', 'Release', '--no-build',
    '--filter', 'Category!=Integration&Category!=Tool'
)

Write-Host ''
if ($failures.Count -gt 0) {
    Write-Host "== 本地 CI 有失败项（$($failures.Count)/$total）：$($failures -join '、')" -ForegroundColor Red
    Write-Host "  完整日志：$logDir" -ForegroundColor DarkGray
    exit 1
}
Write-Host "== 本地 CI 全绿（$total/$total），日志：$logDir" -ForegroundColor Green
exit 0
