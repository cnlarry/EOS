<#
.SYNOPSIS
    按钮契约门禁：动作按钮一律由统一 Button 组件（或 buttonClassName）输出固定类名，禁止页面手写
    Bootstrap/Tabler 按钮类，也禁止另起一套 .erp-*-btn 按钮样式类。

.DESCRIPTION
    动作按钮的变体（语义）与尺寸（密度）只由 `components/ui/Button` 输出：
    `.btn.erp-btn` + `.erp-btn-<variant>` + `.erp-btn-<size>`（纯图标再加 `.erp-btn-icon`），
    几何令牌集中在 app.css 的「按钮系统」段。两条判据：

    1) 源码侧：`.ts` / `.tsx` 的 className 里不得再出现 Bootstrap/Tabler 按钮变体或尺寸类
       （`btn-primary` / `btn-outline-*` / `btn-ghost-*` / `btn-danger` / `btn-sm` / `btn-icon` …）。
       这些类带着各自的高度、圆角、配色与覆写空间，一旦散落在页面里，同一个按钮在不同页
       会自己长出差量。`btn-group`（拼接容器）、`btn-close`（关闭叉）与仅挂语义类的专用控件
       （如 `.erp-user`）不在此列。
    2) 样式侧：CSS 里不得新增 `.erp-*-btn` 按钮类（专用控件已在白名单内：选择器触发器、字段备注、
       目录磁贴、助手处境按钮、选择器工具图标按钮）。

    扫描前剥离注释（注释里写"不要这么写"是正常写法）。`-SelfTest` 用合成样本验证判别力。

.OUTPUTS
    PASS/FAIL + 清单（含 文件:行号）。存在命中即 exit 1。

.EXAMPLE
    pwsh scripts/check-button-contract.ps1
    pwsh scripts/check-button-contract.ps1 -SelfTest
#>
[CmdletBinding()]
param(
    # 前端源码根（默认仓库内的 EOS.Web/src）
    [string] $SrcDir,
    # 用合成样本做判别力自检：正例必须被抓、反例不得误报
    [switch] $SelfTest
)

$ErrorActionPreference = 'Stop'
try {
    if (-not $SrcDir) {
        $repoRoot = Split-Path -Parent $PSScriptRoot
        $SrcDir = Join-Path $repoRoot 'EOS.Web/src'
    }
    if (-not (Test-Path -LiteralPath $SrcDir)) {
        Write-Host "SKIP 按钮契约：找不到源码目录 $SrcDir" -ForegroundColor Yellow
        exit 0
    }

    # Bootstrap/Tabler 按钮类：变体、尺寸与纯图标档。`btn-group` / `btn-close` 不在其列。
    $rawButtonClassPattern = '(?<![\w-])btn-(?:primary|secondary|success|danger|warning|info|light|dark|outline-[a-z]+|ghost-[a-z]+|link|icon|xs|sm|lg)(?![\w-])'
    # 专用控件按钮类白名单（不是动作按钮契约的一部分）
    $allowedSemanticButtons = @(
        'erp-chooser-btn',
        'erp-chooser-icon-btn',
        'erp-field-remark-btn',
        'erp-catalog-tile-btn',
        'erp-assistant-context-btn'
    )
    $semanticButtonPattern = '(?<![\w-])(erp-[A-Za-z0-9_-]+-btn)(?![\w-])'

    function Remove-SourceComments([string] $text) {
        $noBlock = [regex]::Replace($text, '/\*[\s\S]*?\*/', { param($m) ($m.Value -replace '[^\r\n]', ' ') })
        return [regex]::Replace($noBlock, '//[^\r\n]*', '')
    }

    function Get-SourceHits([string] $text) {
        $clean = Remove-SourceComments $text
        $lines = $clean -split "`r?`n"
        $hits = @()
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i] -match $rawButtonClassPattern) {
                $hits += [pscustomobject]@{ Line = $i + 1; Text = $lines[$i].Trim() }
            }
        }
        return $hits
    }

    function Get-StyleHits([string] $text) {
        $clean = Remove-SourceComments $text
        $lines = $clean -split "`r?`n"
        $hits = @()
        for ($i = 0; $i -lt $lines.Count; $i++) {
            foreach ($match in [regex]::Matches($lines[$i], $semanticButtonPattern)) {
                if ($allowedSemanticButtons -contains $match.Groups[1].Value) { continue }
                $hits += [pscustomobject]@{ Line = $i + 1; Text = $lines[$i].Trim() }
            }
        }
        return $hits
    }

    if ($SelfTest) {
        $selfTestFailed = $false
        $sourcePositives = @(
            '<button className="btn btn-sm btn-primary">保存</button>',
            '<button className={`btn ${active ? ''btn-primary'' : ''btn-outline-secondary''}`}>切换</button>',
            '<button className="btn btn-icon btn-ghost-secondary">x</button>'
        )
        $sourceNegatives = @(
            '<Button variant="primary" size="sm">保存</Button>',
            '// 不要写 btn btn-sm btn-primary',
            '/* 旧写法 btn-outline-secondary 已迁移 */',
            '<button className="btn erp-user">账号</button>',
            '<div className="btn-group btn-group-sm"><Button>一项</Button></div>',
            '<button className="btn-close" aria-label="关闭" />',
            '<button className={"btn " + (x ? "erp-btn-primary" : "")} />'
        )
        foreach ($sample in $sourcePositives) {
            if (@(Get-SourceHits $sample).Count -eq 0) {
                Write-Host "FAIL 自检：正例未被抓住 -> $sample" -ForegroundColor Red
                $selfTestFailed = $true
            }
        }
        foreach ($sample in $sourceNegatives) {
            if (@(Get-SourceHits $sample).Count -gt 0) {
                Write-Host "FAIL 自检：反例被误报 -> $sample" -ForegroundColor Red
                $selfTestFailed = $true
            }
        }
        $stylePositives = @('.erp-new-btn { height: 30px; }')
        $styleNegatives = @(
            '.btn.erp-btn.erp-chooser-btn { width: 32px; }',
            '/* .erp-legacy-btn 已退役 */',
            '.erp-btn-primary { --tblr-btn-bg: blue; }'
        )
        foreach ($sample in $stylePositives) {
            if (@(Get-StyleHits $sample).Count -eq 0) {
                Write-Host "FAIL 自检：样式正例未被抓住 -> $sample" -ForegroundColor Red
                $selfTestFailed = $true
            }
        }
        foreach ($sample in $styleNegatives) {
            if (@(Get-StyleHits $sample).Count -gt 0) {
                Write-Host "FAIL 自检：样式反例被误报 -> $sample" -ForegroundColor Red
                $selfTestFailed = $true
            }
        }
        if ($selfTestFailed) { exit 1 }
        Write-Host "PASS 按钮契约自检：正例全抓、反例无误报" -ForegroundColor Green
    }

    $sourceFiles = Get-ChildItem -LiteralPath $SrcDir -Recurse -Include *.ts, *.tsx -File |
        Where-Object { $_.FullName -notmatch '[\\/]node_modules[\\/]' }
    $styleFiles = Get-ChildItem -LiteralPath $SrcDir -Recurse -Include *.css -File |
        Where-Object { $_.FullName -notmatch '[\\/]node_modules[\\/]' }

    $failed = $false
    $relativeRoot = Split-Path -Parent $SrcDir

    foreach ($file in $sourceFiles) {
        $text = Get-Content -LiteralPath $file.FullName -Raw -Encoding utf8
        $hits = @(Get-SourceHits $text)
        if ($hits.Count -eq 0) { continue }
        $failed = $true
        $rel = [IO.Path]::GetRelativePath($relativeRoot, $file.FullName)
        foreach ($hit in $hits) {
            Write-Host ("FAIL {0}:{1} 手写 Bootstrap 按钮类，应改用 Button/buttonClassName：{2}" -f $rel, $hit.Line, $hit.Text) -ForegroundColor Red
        }
    }

    foreach ($file in $styleFiles) {
        $text = Get-Content -LiteralPath $file.FullName -Raw -Encoding utf8
        $hits = @(Get-StyleHits $text)
        if ($hits.Count -eq 0) { continue }
        $failed = $true
        $rel = [IO.Path]::GetRelativePath($relativeRoot, $file.FullName)
        foreach ($hit in $hits) {
            Write-Host ("FAIL {0}:{1} 自造 .erp-*-btn 按钮样式类：{2}" -f $rel, $hit.Line, $hit.Text) -ForegroundColor Red
        }
    }

    if ($failed) { exit 1 }
    Write-Host "PASS 按钮契约：未发现手写 Bootstrap 按钮类或自造按钮样式类" -ForegroundColor Green
    exit 0
}
catch {
    Write-Host "FAIL 按钮契约检查异常：$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
