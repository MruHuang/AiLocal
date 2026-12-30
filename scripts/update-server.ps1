# 把 repo 裡的修改更新到正式服務，不需要 UAC（遠端也能執行）。
#
#   .\update-server.ps1 -WebOnly   只更新網頁（wwwroot 的 HTML、JS、CSS 等靜態檔）：直接複製，不重啟服務，重新整理網頁就生效
#   .\update-server.ps1            更新閘道程式（C# 有改時）：觸發排程工作 AiLocal-UpdateGateway，重新建置並重啟服務，網頁也一起更新
#
# 排程工作由 install.cmd 建立（那一次需要按 UAC）。模型、FFmpeg、防火牆、API Key 等其他安裝項目仍然要跑 install.cmd。
param(
    [switch]$WebOnly,
    [string]$InstallDir = 'C:\AiLocal',
    [string]$TaskName = 'AiLocal-UpdateGateway',
    [int]$TimeoutMinutes = 15
)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$gatewayDir = Join-Path $InstallDir 'gateway'

if ($WebOnly) {
    $src = Join-Path $repoRoot 'src\LocalAiGateway\wwwroot'
    $dst = Join-Path $gatewayDir 'wwwroot'
    if (-not (Test-Path $dst)) { throw "找不到 $dst，請先執行 install.cmd" }
    $changed = @()
    Get-ChildItem $src -Recurse -File | ForEach-Object {
        $rel = $_.FullName.Substring($src.Length + 1)
        $target = Join-Path $dst $rel
        $same = (Test-Path $target) -and ((Get-FileHash $_.FullName).Hash -eq (Get-FileHash $target).Hash)
        if (-not $same) {
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
            Copy-Item $_.FullName $target -Force
            $changed += $rel
        }
    }
    if ($changed.Count) {
        Write-Host "已更新 $($changed.Count) 個網頁檔案（重新整理網頁就生效）："
        $changed | ForEach-Object { Write-Host "  $_" }
    } else {
        Write-Host '網頁檔案已經是最新的'
    }

    # AiLocalSync 的下載檔：還沒有、或工具的原始碼比它新時重新建置（wwwroot 不需要系統管理員權限）
    $toolSrc = Join-Path $repoRoot 'tools\AiLocalSync'
    $toolExe = Join-Path $dst 'downloads\AiLocalDesktop.exe'   # 兩個下載檔一起建置，看比較晚產生的這一個
    if (Test-Path $toolSrc) {
        $newest = Get-ChildItem $toolSrc, (Join-Path $repoRoot 'tools\AiLocalDesktop') -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.cs', '.csproj' } |
            Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
        if (-not (Test-Path $toolExe) -or ($newest -and $newest.LastWriteTimeUtc -gt (Get-Item $toolExe).LastWriteTimeUtc)) {
            try {
                & (Join-Path $PSScriptRoot 'publish-sync-tool.ps1') -OutDir (Split-Path -Parent $toolExe) -RepoRoot $repoRoot -InstallDir $InstallDir
            } catch {
                Write-Warning "AiLocalSync 沒有建置成功：$($_.Exception.Message)"
            }
        }
    }
    return
}

$log = Join-Path $InstallDir 'update.log'
$before = if (Test-Path $log) { (Get-Item $log).LastWriteTimeUtc } else { [datetime]::MinValue }
$ErrorActionPreference = 'Continue'
$out = & schtasks.exe /Run /TN $TaskName 2>&1
$code = $LASTEXITCODE
$ErrorActionPreference = 'Stop'
if ($code -ne 0) {
    throw "無法啟動排程工作 $TaskName（$($out | Select-Object -First 1)）。請先執行一次 install.cmd 建立它；工作只在安裝它的那個帳號登入時才能執行。"
}
Write-Host "已觸發 $TaskName，等待結果（紀錄在 $log）…"

$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
$shown = 0
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 2
    if (-not (Test-Path $log) -or (Get-Item $log).LastWriteTimeUtc -le $before) { continue }
    $lines = @(Get-Content $log -Encoding UTF8)
    for (; $shown -lt $lines.Count; $shown++) { Write-Host $lines[$shown] }
    $last = $lines | Select-Object -Last 1
    if ($last -match 'RESULT: OK') { return }
    if ($last -match 'RESULT: FAILED') { exit 1 }
}
throw "等了 $TimeoutMinutes 分鐘還沒有結果，請看 $log"
