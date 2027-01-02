#Requires -Version 7.0
<#
.SYNOPSIS
    EOS 推送守卫：检查提交范围与提交信息 → 本地复现 CI 全绿 → 普通推送 → 等待远端 CI 绿灯。

.DESCRIPTION
    只推当前分支到指定远端；绝不使用 --force / --force-with-lease，不删除远端分支，不改写提交。
    任何一步失败都会在推送前终止（推送后 CI 失败会如实退出 1，不会谎报绿灯）。

    前置：已安装并登录 GitHub CLI（gh），且当前分支不是游离 HEAD。

.PARAMETER Remote
    远端名，默认 origin。

.PARAMETER DryRun
    完成提交范围、提交信息与本地 CI 检查后停止，不推送、不等待远端 CI。

.PARAMETER TimeoutMinutes
    推送后等待远端 GitHub Actions CI 完成的超时时间（分钟），默认 20。

.EXAMPLE
    pwsh .agents/skills/eos-push/scripts/push-guard.ps1 -DryRun
    pwsh .agents/skills/eos-push/scripts/push-guard.ps1
#>
param(
    [string]$Remote = 'origin',
    [switch]$DryRun,
    [int]$TimeoutMinutes = 20,
    [int]$PollSeconds = 10,
    [int]$Retries = 4,
    [int]$RetryDelaySeconds = 5,
    [string]$Workflow = 'CI'
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8

function Write-Step([string]$Text) { Write-Host "== $Text" -ForegroundColor Cyan }
function Pass([string]$Text) { Write-Host "PASS $Text" -ForegroundColor Green }
function Warn([string]$Text) { Write-Host "WARN $Text" -ForegroundColor Yellow }
function Fail([string]$Text) { Write-Host "FAIL $Text" -ForegroundColor Red }

$transientPattern = 'EOF|SSL connection could not be established|could not resolve host|connection reset|' +
    'connection closed|kex_exchange_identification|banner exchange|operation timed out|' +
    'the remote end hung up|TLS|temporarily unavailable|502|503|504'

function Invoke-WithRetry {
    param([string]$Label, [scriptblock]$Action)

    for ($attempt = 1; $attempt -le $Retries; $attempt++) {
        $output = & $Action 2>&1 | Out-String
        if ($LASTEXITCODE -eq 0) { return @{ Ok = $true; Output = $output.Trim() } }
        $text = $output.Trim()
        if ($attempt -lt $Retries -and $text -match $transientPattern) {
            Write-Host "  $Label 第 $attempt 次失败（疑似网络瞬断），$RetryDelaySeconds 秒后重试：$($text -split "`n" | Select-Object -First 1)" -ForegroundColor DarkYellow
            Start-Sleep -Seconds $RetryDelaySeconds
            continue
        }
        return @{ Ok = $false; Output = $text }
    }
    return @{ Ok = $false; Output = '重试次数用尽' }
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..\..')).Path
if (-not (Test-Path -LiteralPath (Join-Path $root 'EOS.Web\package.json'))) {
    Fail '未能从脚本位置定位仓库根（期望 EOS.Web\package.json）'
    exit 1
}
Set-Location $root

$pwsh = Join-Path $PSHOME 'pwsh.exe'
if (-not (Test-Path -LiteralPath $pwsh)) { $pwsh = Join-Path $PSHOME 'pwsh' }
if (-not (Test-Path -LiteralPath $pwsh)) { $pwsh = 'pwsh' }

$ghCmd = 'gh'
$ghAbsolute = Join-Path $env:ProgramFiles 'GitHub CLI\gh.exe'
if (Test-Path -LiteralPath $ghAbsolute) { $ghCmd = $ghAbsolute }
else {
    $ghFound = Get-Command gh -ErrorAction SilentlyContinue
    if ($ghFound) { $ghCmd = $ghFound.Source }
}
if (-not (Test-Path -LiteralPath $ghCmd) -and -not (Get-Command $ghCmd -ErrorAction SilentlyContinue)) {
    Fail '找不到 GitHub CLI（gh）——推送后需要用它核验 CI 绿灯；请先安装并 gh auth login'
    exit 1
}

# ---- 1. 分支、远端与工作区状态 ----
Write-Step '1. 检查分支与待推送提交'
$branch = (& git symbolic-ref --quiet --short HEAD 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($branch)) {
    Fail '当前处于游离 HEAD，无法确定要推送的分支'
    exit 1
}
$remoteUrl = (& git remote get-url $Remote 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($remoteUrl)) {
    Fail "找不到远端 $Remote"
    exit 1
}
$head = (& git rev-parse HEAD | Out-String).Trim()
Write-Host "  分支：$branch"
Write-Host "  HEAD：$head"
Write-Host "  远端：$Remote ($remoteUrl)"

$auth = & $ghCmd auth status 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) {
    Fail 'GitHub CLI 未登录或不可用（无法在推送后核验远端 CI）——请先 gh auth login'
    exit 1
}
Pass 'gh 已登录'

$dirty = @(& git status --short)
if ($dirty.Count -gt 0) {
    Warn "工作区有未提交改动（不会被本次推送包含，也不会被本脚本触碰）：$($dirty.Count) 项"
    foreach ($line in $dirty) { Write-Host "  $line" -ForegroundColor DarkGray }
}
else {
    Pass '工作区干净'
}

$fetch = Invoke-WithRetry -Label "git fetch $Remote" -Action { & git fetch $Remote }
if (-not $fetch.Ok) {
    Fail "拉取远端信息失败：$($fetch.Output)"
    exit 1
}
Pass '已获取远端最新引用'

function Test-RemoteBranch([string]$RefName) {
    & git show-ref --verify --quiet $RefName
    return $LASTEXITCODE -eq 0
}

$remoteBranchRef = "refs/remotes/$Remote/$branch"
if (Test-RemoteBranch $remoteBranchRef) {
    $countsText = (& git rev-list --left-right --count "$Remote/$branch...HEAD" | Out-String).Trim()
    $counts = $countsText -split '\s+'
    $remoteAhead = [int]$counts[0]
    $localAhead = [int]$counts[1]
    if ($remoteAhead -gt 0) {
        Fail "远端 $Remote/$branch 有 $remoteAhead 个本地没有的提交；先同步再推（禁止强推，也不自动变基）"
        exit 1
    }
    if ($localAhead -eq 0) {
        Pass "本地与 $Remote/$branch 已同步，没有待推送提交"
        exit 0
    }
    $range = "$Remote/$branch..HEAD"
}
else {
    $baseRef = $null
    foreach ($candidate in @("refs/remotes/$Remote/main", "refs/remotes/$Remote/master")) {
        if (Test-RemoteBranch $candidate) { $baseRef = $candidate -replace '^refs/remotes/', ''; break }
    }
    if ($baseRef) {
        $range = "$baseRef..HEAD"
        $localAhead = [int]((& git rev-list --count $range | Out-String).Trim())
    }
    else {
        $parent = (& git rev-parse --verify --quiet 'HEAD^' 2>$null | Out-String).Trim()
        $range = if ($LASTEXITCODE -eq 0 -and $parent) { 'HEAD^..HEAD' } else { $null }
        $localAhead = if ($range) { [int]((& git rev-list --count $range | Out-String).Trim()) } else { 1 }
    }
    Write-Host "  新分支：远端尚无 $Remote/$branch（基线：$range）"
}

$logArgs = if ($range -and $localAhead -gt 0) { @('log', '--oneline', '--decorate', $range) } else { @('log', '-1', '--oneline', '--decorate', 'HEAD') }
$outgoing = @(& git @logArgs)
Write-Host "  待推送提交（$localAhead）："
foreach ($line in $outgoing) { Write-Host "    $line" }

# ---- 2. 提交信息检查（CI 不覆盖 push 到 main 的提交信息，这里补上）----
Write-Step '2. 检查待推送提交信息'
if ($range -and $localAhead -gt 0) {
    $msgCheck = & $pwsh -NoProfile -File (Join-Path $root 'scripts/check-commit-msg.ps1') -Range $range 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) {
        Fail "提交信息门禁未通过：`n$($msgCheck.Trim())"
        exit 1
    }
    Pass '提交信息门禁通过'
}
elseif ($range) {
    Warn '新分支相对基线没有新增提交，跳过提交信息区间检查'
}
else {
    Warn '无法确定提交区间，跳过区间检查（仅适用于单提交新分支；请确认 HEAD 提交信息合规）'
}

# ---- 3. 本地 CI 等价检查 ----
Write-Step '3. 本地复现 CI（静态门禁 / 前端 / 后端）'
$ciScript = Join-Path $PSScriptRoot 'pre-push-ci.ps1'
& $pwsh -NoProfile -File $ciScript
if ($LASTEXITCODE -ne 0) {
    Fail '本地 CI 未通过，终止推送'
    exit 1
}
Pass '本地 CI 全绿'

if ($DryRun) {
    Write-Host ''
    Pass 'DRY-RUN：检查全部通过，未推送、未等待远端 CI'
    exit 0
}

# ---- 4. 普通推送（绝不 force）----
Write-Step '4. 推送分支'
$push = Invoke-WithRetry -Label "git push $Remote $branch" -Action {
    & git push --set-upstream $Remote $branch
}
if (-not $push.Ok) {
    Fail "推送失败：$($push.Output)`n  提示：远端有新提交时先同步，本脚本不会强推或改写历史"
    exit 1
}
Pass "已推送 $branch → $Remote"

$localHead = (& git rev-parse HEAD | Out-String).Trim()
$remoteHeadLine = (& git ls-remote --heads $Remote "refs/heads/$branch" | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($remoteHeadLine)) {
    Fail "无法确认远端 $branch 的指向提交（ls-remote 失败）"
    exit 1
}
$remoteHead = ($remoteHeadLine -split '\s+')[0]
if ($remoteHead -ne $localHead) {
    Fail "远端 $branch 指向 $remoteHead 与本地 HEAD $localHead 不一致"
    exit 1
}
Pass '远端分支指向与本地 HEAD 一致'

# ---- 5. 等待远端 GitHub Actions CI 绿灯 ----
Write-Step "5. 等待远端 CI 绿灯（commit $($localHead.Substring(0, 7))，超时 ${TimeoutMinutes} 分钟）"
if ($TimeoutMinutes -lt 1) { $TimeoutMinutes = 1 }
$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
$run = $null

while ((Get-Date) -lt $deadline) {
    $json = & $ghCmd run list --workflow $Workflow --branch $branch --commit $localHead --limit 20 `
        --json databaseId,status,conclusion,headSha,headBranch,event,url,createdAt 2>&1 | Out-String
    if ($LASTEXITCODE -eq 0) {
        try {
            $runs = @($json | ConvertFrom-Json)
            $matching = @($runs | Where-Object {
                $_.headSha -eq $localHead -and $_.headBranch -eq $branch
            })
            if ($matching.Count -gt 0) {
                $run = $matching | Sort-Object createdAt -Descending | Select-Object -First 1
                break
            }
        }
        catch {
            Warn "解析 gh run list 输出失败：$($_.Exception.Message)"
        }
    }
    else {
        Warn "查询 GitHub Actions 失败，稍后重试：$($json.Trim() -split "`n" | Select-Object -First 1)"
    }
    Start-Sleep -Seconds $PollSeconds
}

if (-not $run) {
    Fail "超时前未找到提交 $($localHead.Substring(0, 7)) 对应的 $Workflow CI 记录——无法确认绿灯（分支可能不触发 GitHub Actions）"
    exit 1
}

$runId = $run.databaseId
Write-Host "  CI run #$runId：$($run.url)"
while ((Get-Date) -lt $deadline -and $run.status -ne 'completed') {
    Start-Sleep -Seconds $PollSeconds
    $viewJson = & $ghCmd run view $runId --json status,conclusion,url 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) {
        Warn "查询 CI run #$runId 失败，稍后重试：$($viewJson.Trim() -split "`n" | Select-Object -First 1)"
        continue
    }
    try {
        $run = $viewJson | ConvertFrom-Json
    }
    catch {
        Warn "解析 gh run view 输出失败：$($_.Exception.Message)"
    }
}

if ($run.status -ne 'completed') {
    Fail "CI 在 ${TimeoutMinutes} 分钟内未完成（status=$($run.status)）：$($run.url)`n  结果尚未确认，不能视为绿灯"
    exit 1
}

if ($run.conclusion -ne 'success') {
    Fail "远端 CI 未通过（conclusion=$($run.conclusion)）：$($run.url)"
    Fail "代码已推送；修复后需新提交再走 push 流程，禁止强推覆盖历史。查看失败日志：$ghCmd run view $runId --log-failed"
    exit 1
}

Pass "远端 CI 绿灯：$($run.url)"
Write-Host ''
Pass "推送完成：$Remote/$branch → $($localHead.Substring(0, 7))，本地复现与远端 CI 均通过"
exit 0
