<#
.SYNOPSIS
  移除 AiLocal 服務、排程與防火牆規則。預設保留模型檔，加 -RemoveAll 會刪除整個安裝資料夾（含模型）。
#>
[CmdletBinding()]
param(
    [string]$InstallDir = 'C:\AiLocal',
    [switch]$RemoveAll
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
Get-Process -Name 'ollama' -ErrorAction SilentlyContinue | Stop-Process -Force

Write-Host '移除防火牆規則…'
Get-NetFirewallRule -DisplayName 'AiLocal Gateway' -ErrorAction SilentlyContinue | Remove-NetFirewallRule

$ollamaDir = Join-Path $InstallDir 'ollama'
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
$newPath = ($machinePath -split ';' | Where-Object { $_ -and $_ -ne $ollamaDir }) -join ';'
[Environment]::SetEnvironmentVariable('Path', $newPath, 'Machine')
[Environment]::SetEnvironmentVariable('OLLAMA_MODELS', $null, 'Machine')

if ($RemoveAll) {
    Write-Host "刪除 $InstallDir（含所有模型）…"
    Remove-Item $InstallDir -Recurse -Force
} else {
    Write-Host "已保留 $InstallDir（模型檔仍在，重新安裝時不必再下載）。要完全刪除請加 -RemoveAll"
}
Write-Host '完成。VS Code 的設定在 %USERPROFILE%\.continue\config.yaml，如不需要可自行刪除。'
