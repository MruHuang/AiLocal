<#
.SYNOPSIS
  設定 VS Code 的 Continue 擴充連線到 AiLocal（伺服器本機或其他電腦都可用，不需系統管理員）。

.EXAMPLE
  .\setup-vscode.ps1 -Server http://192.168.1.10:8686 -ApiKey sk-local-xxxx
#>
[CmdletBinding()]
param(
    [string]$Server = '',
    [string]$ApiKey = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if (-not $Server) { $Server = Read-Host '請輸入 AiLocal 伺服器位址（例如 http://192.168.1.10:8686）' }
if (-not $ApiKey) { $ApiKey = Read-Host '請輸入 API Key（在伺服器 C:\AiLocal\API_KEY.txt）' }
$Server = $Server.TrimEnd('/')

# 1. 取得伺服器上的模型清單
$headers = @{ Authorization = "Bearer $ApiKey" }
try {
    $tags = Invoke-RestMethod "$Server/api/tags" -Headers $headers -TimeoutSec 10
    $names = @($tags.models | ForEach-Object { $_.name })
    Write-Host "    [OK] 連線成功，伺服器上有 $($names.Count) 個模型" -ForegroundColor Green
} catch {
    Write-Host "    [!] 無法連線到 $Server（$($_.Exception.Message)），先以預設模型清單建立設定" -ForegroundColor Yellow
    $names = @('qwen2.5-coder:14b', 'qwen3:14b', 'qwen3-coder:30b', 'gpt-oss:20b', 'deepseek-r1:14b', 'llama3.1:8b',
        'qwen2.5-coder:1.5b-base', 'nomic-embed-text:latest')
}

$chatModels = $names | Where-Object { $_ -notmatch 'embed' -and $_ -notmatch '-base' }
# 主力模型排第一，Continue 預設會選第一個
$chatModels = @($chatModels | Where-Object { $_ -like 'qwen2.5-coder:14b*' }) + @($chatModels | Where-Object { $_ -notlike 'qwen2.5-coder:14b*' })
$autocomplete = $names | Where-Object { $_ -like 'qwen2.5-coder:1.5b-base*' } | Select-Object -First 1
if (-not $autocomplete) { $autocomplete = 'qwen2.5-coder:1.5b-base' }
$embed = $names | Where-Object { $_ -like 'nomic-embed-text*' } | Select-Object -First 1
if (-not $embed) { $embed = 'nomic-embed-text' }

function ModelBlock([string]$display, [string]$model, [string]$roles) {
    @"
  - name: "$display"
    provider: ollama
    model: "$model"
    apiBase: "$Server/"
    apiKey: "$ApiKey"
    roles: [$roles]
    requestOptions:
      timeout: 600
      headers:
        Authorization: "Bearer $ApiKey"
"@
}

$sb = New-Object System.Text.StringBuilder
[void]$sb.AppendLine('# 由 AiLocal setup-vscode.ps1 產生')
[void]$sb.AppendLine('name: AiLocal')
[void]$sb.AppendLine('version: 1.0.0')
[void]$sb.AppendLine('schema: v1')
[void]$sb.AppendLine('models:')
foreach ($m in $chatModels) {
    [void]$sb.AppendLine((ModelBlock $m $m 'chat, edit, apply'))
    [void]$sb.AppendLine('    defaultCompletionOptions:')
    [void]$sb.AppendLine('      contextLength: 16384')
    [void]$sb.AppendLine('      temperature: 0.2')
}
[void]$sb.AppendLine((ModelBlock '自動補完' $autocomplete 'autocomplete'))
[void]$sb.AppendLine((ModelBlock '程式碼索引' $embed 'embed'))
[void]$sb.AppendLine(@'
context:
  - provider: code
  - provider: diff
  - provider: currentFile
  - provider: open
  - provider: terminal
  - provider: problems
  - provider: folder
  - provider: codebase
rules:
  - 請一律使用繁體中文回答，程式碼註解也使用繁體中文。
  - 主要技術為 .NET（C#、VB.NET、ASP.NET Core / WebForms）、SQL Server 與網頁前端（HTML、CSS、JavaScript、jQuery）。
  - 修改程式時只給出需要變更的部分，並說明修改原因。
'@)

# 2. 寫入 Continue 設定（備份舊檔）
$dir = Join-Path $env:USERPROFILE '.continue'
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$cfg = Join-Path $dir 'config.yaml'
if (Test-Path $cfg) {
    $bak = "$cfg.bak-$(Get-Date -Format yyyyMMddHHmmss)"
    Copy-Item $cfg $bak
    Write-Host "    已備份原設定到 $bak"
}
[IO.File]::WriteAllText($cfg, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
Write-Host "    [OK] 已寫入 $cfg" -ForegroundColor Green

# 3. 安裝 Continue 擴充
$code = Get-Command code -ErrorAction SilentlyContinue
if (-not $code) {
    $candidate = Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\bin\code.cmd'
    if (Test-Path $candidate) { $code = Get-Item $candidate }
}
if ($code) {
    & $code.Source --install-extension Continue.continue --force | Out-Null
    Write-Host '    [OK] 已安裝 VS Code 擴充：Continue' -ForegroundColor Green
} else {
    Write-Host '    [!] 找不到 VS Code，請安裝 VS Code 後在擴充商店搜尋「Continue」安裝' -ForegroundColor Yellow
}

Write-Host ''
Write-Host '使用方式：重新開啟 VS Code → 左側欄點 Continue 圖示 → 上方下拉選單切換模型即可對話。'
Write-Host '  選取程式碼按 Ctrl+L：帶入對話詢問；Ctrl+I：直接要求修改；打字時會自動出現補完建議（Tab 接受）。'
