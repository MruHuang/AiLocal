<#
.SYNOPSIS
  移除 AiLocal 服務、排程與防火牆規則。預設保留模型檔，加 -RemoveAll 會刪除整個安裝資料夾（含模型）。
  旅遊剪輯的專案（你上傳的影片與輸出的成品）一律保留，除非同時加上 -RemoveTravel。
#>
[CmdletBinding()]
param(
    [string]$InstallDir = 'C:\AiLocal',
    [switch]$RemoveAll,
    [switch]$RemoveTravel
)

$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host '請以系統管理員身分執行（可用 uninstall.cmd）'; exit 1 }

Write-Host '停止並移除閘道服務…'
Stop-Service LocalAiGateway -Force -ErrorAction SilentlyContinue
& sc.exe delete LocalAiGateway | Out-Null

Write-Host '停止並移除 Ollama 排程…'
Stop-ScheduledTask -TaskName 'AiLocal-Ollama' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'AiLocal-Ollama' -Confirm:$false -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'AiLocal-UpdateGateway' -Confirm:$false -ErrorAction SilentlyContinue
Get-Process -Name 'ollama' -ErrorAction SilentlyContinue | Stop-Process -Force

Write-Host '移除防火牆規則…'
Get-NetFirewallRule -DisplayName 'AiLocal Gateway' -ErrorAction SilentlyContinue | Remove-NetFirewallRule

$ollamaDir = Join-Path $InstallDir 'ollama'
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$newPath = ($machinePath -split ';' | Where-Object { $_ -and $_ -ne $ollamaDir }) -join ';'
[Environment]::SetEnvironmentVariable('Path', $newPath, 'Machine')
[Environment]::SetEnvironmentVariable('OLLAMA_MODELS', $null, 'Machine')

# 旅遊剪輯的專案資料夾（安裝時可用 -TravelDir 改到別處）
$travelDir = Join-Path $InstallDir 'travel'
$cfgPath = Join-Path $InstallDir 'gateway\appsettings.Production.json'
if (Test-Path $cfgPath) {
    try {
        $cfg = Get-Content $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.Travel -and $cfg.Travel.WorkDirectory) { $travelDir = [string]$cfg.Travel.WorkDirectory }
    } catch { }
}
$travelDir = [IO.Path]::GetFullPath($travelDir).TrimEnd('\')
$hasTravel = (Test-Path $travelDir) -and [bool](Get-ChildItem $travelDir -Force -ErrorAction SilentlyContinue | Select-Object -First 1)

# 刪除資料夾內容，但保留 $keep（以及通往它的上層資料夾）
function Remove-AllExcept([string]$dir, [string]$keep) {
    foreach ($item in Get-ChildItem -LiteralPath $dir -Force) {
        $full = $item.FullName.TrimEnd('\')
        if ($full -eq $keep) { continue }
        if ($keep.StartsWith($full + '\', [StringComparison]::OrdinalIgnoreCase)) { Remove-AllExcept $full $keep; continue }
        Remove-Item -LiteralPath $full -Recurse -Force
    }
}

if ($RemoveAll) {
    Write-Host "刪除 $InstallDir（含所有模型）…"
    $installFull = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
    if ($hasTravel -and -not $RemoveTravel -and $travelDir.StartsWith($installFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
        Remove-AllExcept $installFull $travelDir
    } else {
        Remove-Item $InstallDir -Recurse -Force
    }
    if ($RemoveTravel -and (Test-Path $travelDir)) {
        Write-Host "刪除旅遊剪輯的專案與影片：$travelDir"
        Remove-Item $travelDir -Recurse -Force
    }
} else {
    Write-Host "已保留 $InstallDir（模型檔仍在，重新安裝時不必再下載）。要完全刪除請加 -RemoveAll"
}
if ($hasTravel -and -not $RemoveTravel) {
    Write-Host "旅遊剪輯的專案與影片保留在 $travelDir（不需要的話可自行刪除，或加 -RemoveTravel）"
}
Write-Host '完成。VS Code 的設定在 %USERPROFILE%\.continue\config.yaml，如不需要可自行刪除。'
