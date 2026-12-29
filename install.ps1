<#
.SYNOPSIS
  AiLocal 一鍵安裝：Ollama（開機自動啟動）+ 模型 + FFmpeg + .NET 閘道服務 + 防火牆 + VS Code 設定。

.EXAMPLE
  雙擊 install.cmd 即可。進階用法：
  .\install.ps1 -Port 8686 -InstallDir D:\AiLocal
  .\install.ps1 -SkipModels           # 只更新程式，不下載模型
  .\install.ps1 -UpdateOllama         # 更新 Ollama 到最新版（版本低於 models.json 的需求時會自動更新）
  .\install.ps1 -UpdateFfmpeg         # 更新 FFmpeg（旅遊剪輯用）
  .\install.ps1 -TravelDir E:\Travel  # 旅遊剪輯的素材與成品放到空間較大的磁碟
  .\install.ps1 -WithTailscale        # 一併安裝 Tailscale（建議用於外網連線）
  .\install.ps1 -Models qwen3.5:9b,qwen2.5-coder:1.5b-base   # 只裝指定模型
#>
[CmdletBinding()]
param(
    [string]$InstallDir = 'C:\AiLocal',
    [string]$ModelsDir = '',
    [string]$TravelDir = '',
    [int]$Port = 8686,
    [string[]]$Models = @(),
    [switch]$SkipModels,
    [switch]$WithTailscale,
    [switch]$SkipVSCode,
    [switch]$UpdateOllama,
    [switch]$UpdateFfmpeg,
    [switch]$SkipFfmpeg
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$RepoRoot = $PSScriptRoot

function Step($text) { Write-Host "`n==> $text" -ForegroundColor Cyan }
function Ok($text) { Write-Host "    [OK] $text" -ForegroundColor Green }
function Warn($text) { Write-Host "    [!] $text" -ForegroundColor Yellow }

# 讀取 ollama.exe 的版本。伺服器沒在執行時會印出「client version is x.y.z」，
# 有在執行時印「ollama version is x.y.z」（那是伺服器的版本），所以優先採用 client version。
function Get-OllamaVersion([string]$exe) {
    if (-not (Test-Path $exe)) { return $null }
    $ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1 會把 stderr 當成錯誤
    $out = (& $exe --version 2>&1 | Out-String)
    $m = [regex]::Match($out, 'client version is (\d+\.\d+\.\d+)')
    if (-not $m.Success) { $m = [regex]::Match($out, 'version is (\d+\.\d+\.\d+)') }
    if ($m.Success) { return [version]$m.Groups[1].Value }
    return $null
}

# 物件沒有該屬性時新增，有則覆寫（ConvertFrom-Json 的 PSCustomObject 用）
function Set-JsonProp($obj, [string]$name, $value) {
    if ($obj.PSObject.Properties[$name]) { $obj.$name = $value }
    else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}

# FFmpeg 下載位址：優先用最新的正式版分支（例如 n9.1），取不到清單時改用每日開發版
function Get-FfmpegZipUrl {
    $base = 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/'
    $api = 'https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases/'
    # 「latest」這個標籤在每日建置更新時會暫時不存在（下載回 404），這時改用最近一次的 autobuild 版本
    foreach ($path in @('tags/latest', 'latest')) {
        try {
            $rel = Invoke-RestMethod ($api + $path) -TimeoutSec 20
            $best = $null
            $bestVer = [version]'0.0'
            # 檔名有兩種：ffmpeg-n9.1-latest-win64-gpl-9.1.zip（latest）、ffmpeg-n9.1-58-g<commit>-win64-gpl-9.1.zip（autobuild）
            foreach ($a in $rel.assets) {
                if ($a.name -match '^ffmpeg-n(\d+\.\d+)[^/\s]*-win64-gpl-[\d.]+\.zip$') {
                    $v = [version]$Matches[1]
                    if ($v -gt $bestVer) { $bestVer = $v; $best = $a }
                }
            }
            if ($best) {
                $sums = $rel.assets | Where-Object { $_.name -eq 'checksums.sha256' } | Select-Object -First 1
                $sumsUrl = if ($sums) { $sums.browser_download_url } else { $null }
                return @{ Url = $best.browser_download_url; Name = $best.name; Checksums = $sumsUrl }
            }
        } catch { }
    }
    $name = 'ffmpeg-master-latest-win64-gpl.zip'
    return @{ Url = $base + $name; Name = $name; Checksums = $base + 'checksums.sha256' }
}

# 建立 Agent 專用版本：同一個模型檔，只把上下文開大（Modelfile 不能有 BOM）
function New-AgentVariant([string]$exe, [string]$name, [string]$from, [int]$numCtx) {
    $file = Join-Path ([IO.Path]::GetTempPath()) ("ailocal-modelfile-" + [guid]::NewGuid().ToString('N') + '.txt')
    [IO.File]::WriteAllText($file, "FROM $from`nPARAMETER num_ctx $numCtx`n", (New-Object System.Text.UTF8Encoding($false)))
    try {
        $ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1 會把 stderr 的進度訊息當成錯誤
        & $exe create $name -f $file 2>&1 | Out-Null
        return ($LASTEXITCODE -eq 0)
    } finally {
        Remove-Item $file -ErrorAction SilentlyContinue
    }
}

# 載入模型後看 /api/ps：整個放進顯示卡回傳 true，有一部分在系統記憶體回傳 false，無法判斷回傳 $null
function Test-FullyOnGpu([string]$name) {
    try {
        $body = @{ model = $name; prompt = ''; keep_alive = '1m' } | ConvertTo-Json
        Invoke-RestMethod 'http://127.0.0.1:11434/api/generate' -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 600 | Out-Null
        $loaded = @((Invoke-RestMethod 'http://127.0.0.1:11434/api/ps' -TimeoutSec 10).models) |
            Where-Object { $_.name -eq $name -or $_.model -eq $name } | Select-Object -First 1
        if (-not $loaded -or -not $loaded.size) { return $null }
        return ([int64]$loaded.size_vram -ge [int64]$loaded.size)
    } catch {
        return $null
    }
}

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
$customTravelDir = [bool]$TravelDir
if (-not $TravelDir) { $TravelDir = Join-Path $InstallDir 'travel' }
$OllamaDir = Join-Path $InstallDir 'ollama'
$GatewayDir = Join-Path $InstallDir 'gateway'
$FfmpegDir = Join-Path $InstallDir 'ffmpeg'
New-Item -ItemType Directory -Force -Path $InstallDir, $ModelsDir, $OllamaDir, $GatewayDir, $TravelDir | Out-Null
$catalogJson = Get-Content (Join-Path $RepoRoot 'models.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$minOllama = if ($catalogJson.minOllamaVersion) { [version]$catalogJson.minOllamaVersion } else { [version]'0.0' }
Start-Transcript -Path (Join-Path $InstallDir 'install.log') -Append | Out-Null

try {
# ---------- 1. 環境檢查 ----------
Step '檢查硬體環境'
# 以實際安裝的記憶體容量判斷：TotalPhysicalMemory 會扣掉內顯與硬體保留的部分（32GB 常顯示 31.x），
# 四捨五入後可能少 1GB，導致剛好達標的模型被跳過
$installedRam = (Get-CimInstance Win32_PhysicalMemory -ErrorAction SilentlyContinue | Measure-Object -Property Capacity -Sum).Sum
$ramGB = if ($installedRam) { [int][math]::Round($installedRam / 1GB) }
         else { [int][math]::Ceiling((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB) }
Ok "系統記憶體：$ramGB GB"
$nvsmi = Get-Command nvidia-smi -ErrorAction SilentlyContinue
if ($nvsmi) {
    $gpu = (& nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv,noheader) -join '; '
    Ok "GPU：$gpu"
    $driver = [regex]::Match($gpu, '(\d{3,})\.\d+\s*$')
    if ($driver.Success -and [int]$driver.Groups[1].Value -lt 610) {
        Warn '顯示卡驅動較舊：旅遊剪輯會改用 CPU 編碼（較慢）。更新到 610 版以上即可使用 NVENC 硬體編碼'
    }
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

$needOllama = $UpdateOllama -or -not (Test-Path $ollamaExe)
if (-not $needOllama) {
    $current = Get-OllamaVersion $ollamaExe
    if ($current -and $current -lt $minOllama) {
        Warn "Ollama $current 太舊（目前的模型需要 $minOllama 以上），自動更新"
        $needOllama = $true
    } elseif (-not $current) {
        Warn '無法判斷 Ollama 版本；若新模型無法載入，請加 -UpdateOllama 重新執行'
    }
}
if ($needOllama) {
    $zip = Join-Path $env:TEMP 'ollama-windows-amd64.zip'
    Write-Host '    下載 Ollama 最新版（約 2 GB，視網速需要幾分鐘）…'
    & curl.exe -L --fail --retry 3 -o $zip 'https://github.com/ollama/ollama/releases/latest/download/ollama-windows-amd64.zip'
    if ($LASTEXITCODE -ne 0) { throw 'Ollama 下載失敗，請確認網路連線後重新執行' }
    # 官方建議更新前先刪除舊版程式檔（模型在 $ModelsDir，不受影響）
    Remove-Item (Join-Path $OllamaDir 'lib') -Recurse -Force -ErrorAction SilentlyContinue
    Get-ChildItem (Join-Path $OllamaDir '*') -File -Include '*.exe', '*.dll' -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
    Expand-Archive -Path $zip -DestinationPath $OllamaDir -Force
    Remove-Item $zip -Force
    if (-not (Test-Path $ollamaExe)) { throw "解壓縮後找不到 $ollamaExe" }
    Ok "Ollama 已安裝於 $OllamaDir"
} else {
    Ok "Ollama 已存在（版本 $(if ($current) { $current } else { '未知' })；要更新請加 -UpdateOllama）"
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
# 重新安裝等於恢復運作：清掉「暫停 AI（遊戲模式）」留下的旗標，否則閘道會繼續回應 503
$pausedFlag = Join-Path $GatewayDir 'paused.flag'
if (Test-Path $pausedFlag) { Remove-Item $pausedFlag -Force; Warn '安裝前是暫停狀態（遊戲模式），已恢復運作' }

$ready = $false
for ($i = 0; $i -lt 60; $i++) {
    try { Invoke-RestMethod 'http://127.0.0.1:11434/api/version' -TimeoutSec 2 | Out-Null; $ready = $true; break }
    catch { Start-Sleep -Seconds 1 }
}
if (-not $ready) { throw "Ollama 啟動失敗，請查看 $InstallDir\ollama.log" }
$running = try { (Invoke-RestMethod 'http://127.0.0.1:11434/api/version' -TimeoutSec 5).version } catch { '?' }
Ok "Ollama $running 已啟動（僅本機 127.0.0.1:11434，對外一律經由閘道）"

# ---------- 3. 下載模型 ----------
if (-not $SkipModels) {
    Step '下載模型'
    $catalog = $catalogJson.models
    if ($Models.Count -gt 0) {
        $wanted = $Models | ForEach-Object { $_ -split ',' } | Where-Object { $_ }
    } else {
        $wanted = @()
        foreach ($m in $catalog) {
            if (-not $m.enabled) { continue }
            if ($ramGB -lt $m.minRamGB) { Warn "跳過 $($m.name)：需要系統記憶體 $($m.minRamGB) GB 以上（仍要安裝可加參數 -Models $($m.name)）"; continue }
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

    # Agent 專用版本（VS Code Agent、專案開發）：原模型有裝才建立；每次安裝都重建，確保上下文設定是最新的
    $installed = @((Invoke-RestMethod 'http://127.0.0.1:11434/api/tags').models | ForEach-Object { $_.name })
    foreach ($v in @($catalogJson.agentVariants)) {
        if (-not $v) { continue }
        $baseTag = if ($v.from -like '*:*') { $v.from } else { "$($v.from):latest" }
        if ($installed -notcontains $baseTag) { continue }
        $ctx = [int]$v.numCtx
        if (-not (New-AgentVariant $ollamaExe $v.name $v.from $ctx)) { Warn "建立 $($v.name) 失敗"; continue }
        if ($v.fallbackNumCtx) {
            Write-Host "    檢查 $($v.name) 在上下文 $ctx 時能否整個放進顯示卡 …"
            if ((Test-FullyOnGpu $v.name) -eq $false) {
                $ctx = [int]$v.fallbackNumCtx
                if (-not (New-AgentVariant $ollamaExe $v.name $v.from $ctx)) { Warn "建立 $($v.name) 失敗"; continue }
            }
        }
        Ok "$($v.name)（$($v.from)，上下文 $ctx）"
    }

    # 舊版目錄的模型：只提示，不自動刪除（也許還有程式在用）
    $installed = @((Invoke-RestMethod 'http://127.0.0.1:11434/api/tags').models | ForEach-Object { $_.name })
    foreach ($r in @($catalogJson.retired)) {
        if (-not $r) { continue }
        $tag = if ($r.name -like '*:*') { $r.name } else { "$($r.name):latest" }
        if ($installed -contains $tag) {
            Warn "舊模型 $($r.name) 已由 $($r.replacedBy) 取代；不再需要的話可執行：ollama rm $($r.name)"
        }
    }
}

# ---------- 3.5 FFmpeg（旅遊剪輯：影片分析、轉檔、輸出） ----------
$ffmpegExe = Join-Path $FfmpegDir 'bin\ffmpeg.exe'
if ($SkipFfmpeg) {
    Warn '略過 FFmpeg：旅遊剪輯功能將無法使用'
} elseif ($UpdateFfmpeg -or -not (Test-Path $ffmpegExe)) {
    Step '安裝 FFmpeg（旅遊剪輯用）'
    $ff = Get-FfmpegZipUrl
    $zip = Join-Path $env:TEMP 'ailocal-ffmpeg.zip'
    $tmp = Join-Path $env:TEMP ('ailocal-ffmpeg-' + [guid]::NewGuid().ToString('N'))
    try {
        Write-Host "    下載 $($ff.Name)（約 200 MB）…"
        & curl.exe -L --fail --retry 3 -o $zip $ff.Url
        if ($LASTEXITCODE -ne 0) { throw 'FFmpeg 下載失敗' }
        $sums = $null
        if ($ff.Checksums) {
            try {
                # GitHub 以 application/octet-stream 回傳，Content 會是 byte[]；
                # 寫成 $sums = try { ... } 的話陣列會被管線拆成 object[]，後面比對不到檔名而略過驗證
                $resp = Invoke-WebRequest $ff.Checksums -UseBasicParsing -TimeoutSec 30
                $sums = $resp.Content
                if ($sums -isnot [string]) { $sums = [Text.Encoding]::UTF8.GetString([byte[]]$sums) }
            } catch { $sums = $null }
        }
        $line = if ($sums) { ($sums -split "`n") | Where-Object { $_ -match [regex]::Escape($ff.Name) } | Select-Object -First 1 }
        if ($line) {
            $expected = ($line -split '\s+')[0].ToLowerInvariant()
            $actual = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLowerInvariant()
            if ($expected -ne $actual) { throw 'FFmpeg 檔案的 SHA256 與官方清單不符，已停止安裝' }
            Ok 'SHA256 驗證通過'
        } else {
            Warn '取不到官方 SHA256 清單，略過驗證'
        }
        Expand-Archive -Path $zip -DestinationPath $tmp -Force
        $bin = Get-ChildItem $tmp -Recurse -Filter 'ffmpeg.exe' | Where-Object { $_.Directory.Name -eq 'bin' } | Select-Object -First 1
        if (-not $bin) { throw '壓縮檔中找不到 bin\ffmpeg.exe' }
        $svcNow = Get-Service -Name 'LocalAiGateway' -ErrorAction SilentlyContinue
        if ($svcNow -and $svcNow.Status -ne 'Stopped') { Stop-Service 'LocalAiGateway' -Force; Start-Sleep -Seconds 2 }
        Remove-Item $FfmpegDir -Recurse -Force -ErrorAction SilentlyContinue
        New-Item -ItemType Directory -Force -Path (Join-Path $FfmpegDir 'bin') | Out-Null
        Copy-Item (Join-Path $bin.DirectoryName '*') (Join-Path $FfmpegDir 'bin') -Recurse -Force
        Get-ChildItem $bin.Directory.Parent.FullName -File -Filter 'LICENSE*' | Copy-Item -Destination $FfmpegDir -Force
        $ver = (& $ffmpegExe -hide_banner -version | Select-Object -First 1)
        Ok "FFmpeg 已安裝於 $FfmpegDir（$ver）"
    } catch {
        Warn "$($_.Exception.Message)；旅遊剪輯暫時無法使用，之後可加 -UpdateFfmpeg 重新執行"
    } finally {
        Remove-Item $zip -Force -ErrorAction SilentlyContinue
        Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
    }
} else {
    Ok 'FFmpeg 已存在（要更新請加 -UpdateFfmpeg）'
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

    # AiLocalSync（使用者電腦上執行的小程式）：建置後放到網頁的下載資料夾，失敗不影響其他安裝項目
    try {
        & (Join-Path $RepoRoot 'scripts\publish-sync-tool.ps1') -OutDir (Join-Path $GatewayDir 'wwwroot\downloads') -RepoRoot $RepoRoot -Dotnet $dotnet | Out-Null
        Ok 'AiLocalSync 已放到網頁的下載資料夾（「連接我的電腦」頁面）'
    } catch {
        Warn "AiLocalSync 沒有建置成功，網頁暫時無法提供下載：$($_.Exception.Message)"
    }
}

# 設定檔：保留既有內容（多組 API Key、AllowedOrigins 等），只補上缺少的項目；第一次安裝才產生 API Key
$prodConfig = Join-Path $GatewayDir 'appsettings.Production.json'
$cfg = $null
if (Test-Path $prodConfig) {
    try { $cfg = Get-Content $prodConfig -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch {
        Copy-Item $prodConfig "$prodConfig.bak" -Force
        Warn "無法解析 $prodConfig，已備份為 .bak 並重新建立"
    }
}
if (-not $cfg) { $cfg = [pscustomobject]@{} }
if (-not $cfg.PSObject.Properties['Gateway'] -or -not $cfg.Gateway) { Set-JsonProp $cfg 'Gateway' ([pscustomobject]@{}) }
$keys = @()
if ($cfg.Gateway.PSObject.Properties['ApiKeys']) { $keys = @($cfg.Gateway.ApiKeys | Where-Object { $_ }) }
$apiKey = $keys | Select-Object -First 1
if (-not $apiKey) {
    $bytes = New-Object byte[] 32
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    $apiKey = 'sk-local-' + ([Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'))
    $keys = @($apiKey)
}
Set-JsonProp $cfg 'Urls' "http://0.0.0.0:$Port"
Set-JsonProp $cfg.Gateway 'ApiKeys' ([object[]]$keys)
if (-not $cfg.PSObject.Properties['Travel'] -or -not $cfg.Travel) { Set-JsonProp $cfg 'Travel' ([pscustomobject]@{}) }
if ($customTravelDir -or -not $cfg.Travel.PSObject.Properties['WorkDirectory'] -or -not $cfg.Travel.WorkDirectory) {
    Set-JsonProp $cfg.Travel 'WorkDirectory' $TravelDir
}
$cfg | ConvertTo-Json -Depth 10 | Set-Content -Path $prodConfig -Encoding UTF8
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

# 免 UAC 的閘道更新：排程工作以最高權限執行 update-gateway.ps1，安裝它的帳號之後用一般權限就能觸發
# （scripts\update-server.ps1）。只有那個帳號登入時才能執行；不需要時可在「工作排程器」刪除 AiLocal-UpdateGateway。
Step '建立免 UAC 的閘道更新工作（AiLocal-UpdateGateway）'
try {
    $updateScript = Join-Path $RepoRoot 'scripts\update-gateway.ps1'
    $updateUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    $updateAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument (
        "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$updateScript`" -InstallDir `"$InstallDir`" -RepoRoot `"$RepoRoot`"")
    $updatePrincipal = New-ScheduledTaskPrincipal -UserId $updateUser -LogonType Interactive -RunLevel Highest
    $updateSettings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 30)
    Register-ScheduledTask -TaskName 'AiLocal-UpdateGateway' -Action $updateAction -Principal $updatePrincipal `
        -Settings $updateSettings -Force | Out-Null
    Ok "之後更新閘道不用再按 UAC：scripts\update-server.ps1（只改網頁時加 -WebOnly）"
} catch {
    Warn "無法建立更新工作：$($_.Exception.Message)（不影響使用，更新時改跑 install.cmd）"
}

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
    Step '設定 VS Code（Agent 模型與 Continue 擴充）'
    & (Join-Path $RepoRoot 'scripts\setup-vscode.ps1') -Server "http://localhost:$Port" -ApiKey $apiKey
}

# ---------- 完成 ----------
$lanIps = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
    Select-Object -ExpandProperty IPAddress

Write-Host "`n================ 安裝完成 ================" -ForegroundColor Green
Write-Host "本機網頁介面： http://localhost:$Port"
foreach ($ip in $lanIps) { Write-Host "區網網頁介面： http://$($ip):$Port" }
Write-Host "旅遊剪輯：     http://localhost:$Port/travel.html（素材與成品在 $TravelDir）"
Write-Host "統計分析：     http://localhost:$Port/stats.html"
Write-Host "外網：建議用 Tailscale 連線（安裝時加 -WithTailscale），不要在路由器開放 TCP $Port（http 會以明碼傳送 API Key）"
Write-Host "API Key：      $apiKey" -ForegroundColor Yellow
Write-Host "API Key 也存在 $InstallDir\API_KEY.txt"
Write-Host "OpenAI 相容端點：http://<主機>:$Port/v1   Ollama 原生端點：http://<主機>:$Port/api"
Write-Host "其他電腦的 VS Code：開啟 http://<主機>:$Port/guide.html 照著做（或執行 scripts\setup-vscode.cmd）"
Write-Host "其他程式串接 API：開啟 http://<主機>:$Port/api-guide.html（位址、Key、各語言範例）"
Write-Host "開新專案（專案開發模式）：在要寫程式的電腦執行 scripts\new-project.cmd（需要本專案的檔案）"
Write-Host '==========================================' -ForegroundColor Green
}
finally {
    Stop-Transcript | Out-Null
}
