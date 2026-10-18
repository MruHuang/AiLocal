<#
.SYNOPSIS
  AiLocal 一鍵安裝：Ollama（開機自動啟動）+ 模型 + .NET 閘道服務 + 防火牆 + VS Code 設定。

.EXAMPLE
  雙擊 install.cmd 即可。進階用法：
  .\install.ps1 -Port 8686 -InstallDir D:\AiLocal
  .\install.ps1 -SkipModels           # 只更新程式，不下載模型
  .\install.ps1 -UpdateOllama         # 更新 Ollama 到最新版
  .\install.ps1 -WithTailscale        # 一併安裝 Tailscale（建議用於外網連線）
  .\install.ps1 -Models qwen2.5-coder:14b,qwen2.5-coder:1.5b-base   # 只裝指定模型
#>
[CmdletBinding()]
param(
    [string]$InstallDir = 'C:\AiLocal',
    [string]$ModelsDir = '',
    [int]$Port = 8686,
    [string[]]$Models = @(),
    [switch]$SkipModels,
    [switch]$WithTailscale,
    [switch]$SkipVSCode,
    [switch]$UpdateOllama
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$RepoRoot = $PSScriptRoot

function Step($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Ok($text) { Write-Host "    [OK] $text" -ForegroundColor Green }
function Warn($text) { Write-Host "    [!] $text" -ForegroundColor Yellow }

# ---------- 0. 系統管理員檢查 ----------
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host '需要系統管理員權限，正在重新啟動…'
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"")
    foreach ($kv in $PSBoundParameters.GetEnumerator()) {
        if ($kv.Value -is [switch]) { if ($kv.Value) { $argList += "-$($kv.Key)" } }
        elseif ($kv.Value -is [array]) { $argList += "-$($kv.Key)"; $argList += ($kv.Value -join ',') }
        else { $argList += "-$($kv.Key)"; $argList += "`"$($kv.Value)`"" }
    }
    Start-Process powershell -Verb RunAs -ArgumentList $argList
    exit
}

if (-not $ModelsDir) { $ModelsDir = Join-Path $InstallDir 'models' }
$OllamaDir = Join-Path $InstallDir 'ollama'
$GatewayDir = Join-Path $InstallDir 'gateway'
New-Item -ItemType Directory -Force -Path $InstallDir, $ModelsDir, $OllamaDir, $GatewayDir | Out-Null
Start-Transcript -Path (Join-Path $InstallDir 'install.log') -Append | Out-Null

try {
# ---------- 1. 環境檢查 ----------
Step '檢查硬體環境'
$ramGB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
Ok "系統記憶體：$ramGB GB"
$nvsmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nvsmi) {
    $gpu = (& nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader) -join '; '
    Ok "GPU：$gpu"
} else {
    Warn '找不到 nvidia-smi，請先安裝最新 NVIDIA 顯示卡驅動程式（否則只能用 CPU，速度會非常慢）'
}
$drive = (Get-Item $InstallDir).PSDrive
$freeGB = [math]::Round($drive.Free / 1GB)
Ok "安裝磁碟 $($drive.Name): 可用 $freeGB GB"

# ---------- 2. 安裝 Ollama（免安裝版，以系統服務方式執行） ----------
Step '安裝 Ollama'
$ollamaExe = Join-Path $OllamaDir 'ollama.exe'

# 若曾安裝 Ollama 桌面版，停止它並取消自動啟動，避免搶占 11434 連接埠
Get-Process -Name 'ollama app', 'ollama' -ErrorAction SilentlyContinue | Where-Object { $_.Path -ne $ollamaExe } | ForEach-Object {
    Warn "停止既有的 Ollama 程序：$($_.Path)"
    Stop-Process -Id $_.Id -Force
}
$startupLnk = Join-Path ([Environment]::GetFolderPath('Startup')) 'Ollama.lnk'
if (Test-Path $startupLnk) { Remove-Item $startupLnk -Force; Warn '已移除 Ollama 桌面版的開機自動啟動（改由 AiLocal 排程管理）' }

$taskName = 'AiLocal-Ollama'
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    Get-Process -Name 'ollama' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
}

if ($UpdateOllama -or -not (Test-Path $ollamaExe)) {
    $zip = Join-Path $env:TEMP 'ollama-windows-amd64.zip'
    Write-Host '    下載 Ollama 最新版（約 1~2 GB，視網速需要幾分鐘）…'
    & curl.exe -L --fail --retry 3 -o $zip 'https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip'
    if ($LASTEXITCODE -ne 0) { throw 'Ollama 下載失敗，請確認網路連線後重新執行' }
    Expand-Archive -Path $zip -DestinationPath $OllamaDir -Force
    Remove-Item $zip -Force
    if (-not (Test-Path $ollamaExe)) { throw "解壓縮後找不到 $ollamaExe" }
    Ok "Ollama 已安裝於 $OllamaDir"
} else {
    Ok 'Ollama 已存在（要更新請加 -UpdateOllama）'
}

# 啟動腳本：明確設定環境變數，不受系統環境變數快取影響
$startCmd = Join-Path $OllamaDir 'start-ollama.cmd'
@"
@echo off
set OLLAMA_HOST=127.0.0.1:11434
set OLLAMA_MODELS=$ModelsDir
set OLLAMA_KEEP_ALIVE=30m
set OLLAMA_FLASH_ATTENTION=1
set OLLAMA_KV_CACHE_TYPE=q8_0
set OLLAMA_CONTEXT_LENGTH=16384
set OLLAMA_MAX_LOADED_MODELS=3
set OLLAMA_NUM_PARALLEL=1
"$ollamaExe" serve >> "$InstallDir\ollama.log" 2>&1
"@ | Set-Content -Path $startCmd -Encoding ASCII

# 讓命令列的 ollama 指令也能使用同一份模型
[Environment]::SetEnvironmentVariable('OLLAMA_MODELS', $ModelsDir, 'Machine')
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
if ($machinePath -notlike "*$OllamaDir*") {
    [Environment]::SetEnvironmentVariable('Path', "$machinePath;$OllamaDir", 'Machine')
}
$env:OLLAMA_MODELS = $ModelsDir

Step '設定 Ollama 開機自動啟動（不需登入）'
$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument "/c `"$startCmd`""
$trigger = New-ScheduledTaskTrigger -AtStartup
$principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $taskName

$ready = $false
for ($i = 0; $i -lt 60; $i++) {
    try { Invoke-RestMethod 'http://127.0.0.1:11434/api/version' -TimeoutSec 2 | Out-Null; $ready = $true; break }
    catch { Start-Sleep -Seconds 1 }
}
if (-not $ready) { throw "Ollama 啟動失敗，請查看 $InstallDir\ollama.log" }
Ok 'Ollama 已啟動（僅本機 127.0.0.1:11434，對外一律經由閘道）'

# ---------- 3. 下載模型 ----------
if (-not $SkipModels) {
    Step '下載模型'
    $catalog = (Get-Content (Join-Path $RepoRoot 'models.json') -Raw -Encoding UTF8 | ConvertFrom-Json).models
    if ($Models.Count -gt 0) {
        $wanted = $Models | ForEach-Object { $_ -split ',' } | Where-Object { $_ }
    } else {
        $wanted = @()
        foreach ($m in $catalog) {
            if (-not $m.enabled) { continue }
            if ($ramGB -lt $m.minRamGB) { Warn "跳過 $($m.name)：需要系統記憶體 $($m.minRamGB) GB 以上"; continue }
            $wanted += $m.name
        }
    }
    $installed = @((Invoke-RestMethod 'http://127.0.0.1:11434/api/tags').models | ForEach-Object { $_.name })
    foreach ($name in $wanted) {
        $tag = if ($name -like '*:*') { $name } else { "$name`:latest" }
        if ($installed -contains $tag) { Ok "$name 已存在，略過"; continue }
        Write-Host "    下載 $name …"
        $done = $false
        for ($try = 1; $try -le 3 -and -not $done; $try++) {
            & $ollamaExe pull $name
            $done = ($LASTEXITCODE -eq 0)
            if (-not $done) { Warn "下載 $name 失敗，第 $try 次重試"; Start-Sleep -Seconds 5 }
        }
        if ($done) { Ok "$name 完成" } else { Warn "$name 下載失敗，稍後可手動執行：ollama pull $name" }
    }
}

# ---------- 4. 建置並安裝 .NET 閘道 ----------
Step '建置 AiLocal 閘道（.NET 8，自包含，不需另裝 .NET Runtime）'
$serviceName = 'LocalAiGateway'
$svc = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($svc -and $svc.Status -ne 'Stopped') { Stop-Service $serviceName -Force; Start-Sleep -Seconds 2 }

$prebuilt = Join-Path $RepoRoot 'dist\LocalAiGateway.exe'
if (Test-Path $prebuilt) {
    Copy-Item (Join-Path $RepoRoot 'dist\*') $GatewayDir -Recurse -Force
    Ok '使用預先建置的執行檔'
} else {
    $dotnet = $null
    $sysDotnet = Get-Command dotnet -ErrorAction SilentlyContinue
    if ($sysDotnet -and ((& dotnet --list-sdks) -match '^8\.')) { $dotnet = $sysDotnet.Source }
    if (-not $dotnet) {
        $sdkDir = Join-Path $InstallDir '.dotnet-sdk'
        $dotnet = Join-Path $sdkDir 'dotnet.exe'
        if (-not (Test-Path $dotnet)) {
            Write-Host '    下載 .NET 8 SDK（只放在 AiLocal 資料夾內，不影響系統）…'
            $installer = Join-Path $env:TEMP 'dotnet-install.ps1'
            Invoke-WebRequest 'https://dot.net/v1/dotnet-install.ps1' -OutFile $installer -UseBasicParsing
            & $installer -Channel 8.0 -InstallDir $sdkDir -NoPath
        }
    }
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    $env:DOTNET_NOLOGO = '1'
    & $dotnet publish (Join-Path $RepoRoot 'src\LocalAiGateway\LocalAiGateway.csproj') -c Release -r win-x64 `
        --self-contained true -p:PublishSingleFile=true -o $GatewayDir
    if ($LASTEXITCODE -ne 0) { throw '閘道建置失敗' }
    Ok "閘道已安裝於 $GatewayDir"
}

# API Key：保留既有設定，第一次安裝才產生
$prodConfig = Join-Path $GatewayDir 'appsettings.Production.json'
# 保留使用者手動加的其他 Key 與設定（README 說明可直接編輯此檔）
$config = $null
if (Test-Path $prodConfig) {
    try { $config = Get-Content $prodConfig -Raw | ConvertFrom-Json } catch { }
}
if (-not $config) { $config = [pscustomobject]@{} }
if (-not $config.Gateway) { $config | Add-Member -NotePropertyName Gateway -NotePropertyValue ([pscustomobject]@{}) -Force }
$apiKeys = @($config.Gateway.ApiKeys | Where-Object { $_ })
if ($apiKeys.Count -eq 0) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $apiKeys = @('sk-local-' + ([Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')))
}
$apiKey = $apiKeys[0]
$config | Add-Member -NotePropertyName Urls -NotePropertyValue "http://0.0.0.0:$Port" -Force
$config.Gateway | Add-Member -NotePropertyName ApiKeys -NotePropertyValue $apiKeys -Force
$config | ConvertTo-Json -Depth 5 | Set-Content -Path $prodConfig -Encoding UTF8
$apiKey | Set-Content -Path (Join-Path $InstallDir 'API_KEY.txt') -Encoding ASCII

# 金鑰檔案只允許系統管理員與 SYSTEM 讀取
foreach ($f in @($prodConfig, (Join-Path $InstallDir 'API_KEY.txt'))) {
    & icacls $f /inheritance:r /grant:r '*S-1-5-32-544:F' '*S-1-5-18:F' | Out-Null
}

Step '註冊閘道為 Windows 服務（開機自動啟動）'
$exe = Join-Path $GatewayDir 'LocalAiGateway.exe'
if (-not $svc) {
    New-Service -Name $serviceName -BinaryPathName "`"$exe`"" -DisplayName 'AiLocal Gateway' `
        -Description 'AiLocal 本地 AI 閘道（API Key 驗證、網頁介面、轉發至 Ollama）' -StartupType Automatic | Out-Null
}
& sc.exe failure $serviceName reset= 86400 actions= restart/5000/restart/5000/restart/30000 | Out-Null
Start-Service $serviceName

Step '設定防火牆'
Get-NetFirewallRule -DisplayName 'AiLocal Gateway' -ErrorAction SilentlyContinue | Remove-NetFirewallRule
New-NetFirewallRule -DisplayName 'AiLocal Gateway' -Direction Inbound -Protocol TCP -LocalPort $Port -Action Allow -Profile Any | Out-Null
Ok "已開放 TCP $Port（Ollama 的 11434 不對外開放）"

$healthy = $false
for ($i = 0; $i -lt 30; $i++) {
    try { Invoke-RestMethod "http://127.0.0.1:$Port/health" -TimeoutSec 2 | Out-Null; $healthy = $true; break }
    catch { Start-Sleep -Seconds 1 }
}
if ($healthy) { Ok '閘道健康檢查通過' } else { Warn "閘道尚未回應，請查看「事件檢視器 > Windows 記錄 > 應用程式」" }

# ---------- 5. Tailscale（選用） ----------
if ($WithTailscale) {
    Step '安裝 Tailscale'
    if (-not (Get-Command tailscale -ErrorAction SilentlyContinue)) {
        & winget install --id Tailscale.Tailscale -e --silent --accept-package-agreements --accept-source-agreements
    }
    Warn '請在系統匣的 Tailscale 圖示登入一次帳號；外出時的電腦/手機也安裝 Tailscale 並登入同一帳號即可連線'
}

# ---------- 6. VS Code ----------
if (-not $SkipVSCode) {
    Step '設定 VS Code（Continue 擴充）'
    & (Join-Path $RepoRoot 'scripts\setup-vscode.ps1') -Server "http://localhost:$Port" -ApiKey $apiKey
}

# ---------- 完成 ----------
$lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -ExpandProperty IPAddress
$publicIp = try { Invoke-RestMethod 'https://api.ipify.org' -TimeoutSec 5 } catch { '（無法取得）' }

Write-Host "`n================ 安裝完成 ================" -ForegroundColor Green
Write-Host "本機網頁介面： http://localhost:$Port"
foreach ($ip in $lanIps) { Write-Host "區網網頁介面： http://$($ip):$Port" }
Write-Host "外網（需在路由器設定轉發 TCP $Port 到本機）： http://$($publicIp):$Port"
Write-Host "API Key：      $apiKey" -ForegroundColor Yellow
Write-Host "API Key 也存在 $InstallDir\API_KEY.txt"
Write-Host "OpenAI 相容端點：http://<主機>:$Port/v1   Ollama 原生端點：http://<主機>:$Port/api"
Write-Host "其他電腦的 VS Code：執行 scripts\setup-vscode.cmd 並輸入上面的位址與 API Key"
Write-Host '==========================================' -ForegroundColor Green
}
finally {
    Stop-Transcript | Out-Null
}
