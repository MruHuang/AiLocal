# 更新閘道程式（需要系統管理員權限）：先在暫存資料夾建置，成功後才停服務、換檔、啟動。
# 平常不直接執行這個檔案：install.ps1 會建立排程工作 AiLocal-UpdateGateway（以最高權限執行這個腳本），
# 之後用一般權限執行 scripts\update-server.ps1 就能觸發，不會跳 UAC。
# 進度與結果寫在 <InstallDir>\update.log，最後一行是「RESULT: OK」或「RESULT: FAILED …」。
param(
    [string]$InstallDir = 'C:\AiLocal',
    [string]$RepoRoot = '',
    [string]$ServiceName = 'LocalAiGateway'
)
$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
$log = Join-Path $InstallDir 'update.log'
$gatewayDir = Join-Path $InstallDir 'gateway'
$buildDir = Join-Path $InstallDir '.update-build'

function Log([string]$text) {
    $line = '{0}  {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $text
    Add-Content -Path $log -Value $line -Encoding UTF8
    Write-Host $line
}

try {
    Set-Content -Path $log -Value ('{0}  開始更新閘道（來源 {1}）' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $RepoRoot) -Encoding UTF8

    $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
        [Security.Principal.WindowsBuiltInRole]::Administrator)
    if (-not $isAdmin) { throw '需要系統管理員權限：請用 scripts\update-server.ps1 觸發排程工作，或重新執行 install.cmd' }

    $project = Join-Path $RepoRoot 'src\LocalAiGateway\LocalAiGateway.csproj'
    if (-not (Test-Path $project)) { throw "找不到 $project" }
    if (-not (Test-Path (Join-Path $gatewayDir 'LocalAiGateway.exe'))) { throw "閘道還沒安裝在 $gatewayDir，請先執行 install.cmd" }

    $dotnet = Join-Path $InstallDir '.dotnet-sdk\dotnet.exe'
    if (-not (Test-Path $dotnet)) {
        $sys = Get-Command dotnet -ErrorAction SilentlyContinue
        if (-not $sys) { throw '找不到 .NET SDK，請重新執行 install.cmd' }
        $dotnet = $sys.Source
    }

    # 1. 建置到暫存資料夾：失敗的話正式服務完全不受影響
    Log '建置中 …'
    Remove-Item $buildDir -Recurse -Force -ErrorAction SilentlyContinue
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    $env:DOTNET_NOLOGO = '1'
    $ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1 會把 stderr 的訊息當成錯誤
    $output = & $dotnet publish $project -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -o $buildDir 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($code -ne 0) {
        $output | Select-Object -Last 15 | ForEach-Object { Log "    $_" }
        throw "建置失敗（dotnet publish 結束代碼 $code），正式服務沒有變動"
    }
    Log '建置完成'

    # AiLocalSync 的下載檔跟著更新；失敗只記錄，不影響閘道更新
    try {
        & (Join-Path $RepoRoot 'scripts\publish-sync-tool.ps1') -OutDir (Join-Path $buildDir 'wwwroot\downloads') -RepoRoot $RepoRoot -Dotnet $dotnet | Out-Null
        Log 'AiLocalSync 下載檔已更新'
    } catch {
        Log "AiLocalSync 沒有建置成功（下載檔維持原樣）：$($_.Exception.Message)"
    }

    # 2. 停服務、換檔、啟動。設定檔、暫停旗標與紀錄不在建置結果裡，會原樣保留
    Log '停止服務並更新檔案 …'
    Stop-Service $ServiceName -Force
    (Get-Service $ServiceName).WaitForStatus('Stopped', [TimeSpan]::FromSeconds(30))
    # 服務回報已停止後，程式可能還沒真的結束（有桌面版或 AiLocalSync 連著時，關閉連線要一點時間），執行檔會被鎖住：
    # 等它結束，10 秒後還在就強制結束（2026-12-30 遇到過，換檔換到一半失敗）
    $exePath = Join-Path $gatewayDir 'LocalAiGateway.exe'
    for ($i = 0; $i -lt 20; $i++) {
        $left = @(Get-Process -Name 'LocalAiGateway' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exePath })
        if ($left.Count -eq 0) { break }
        if ($i -ge 10) { $left | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } }
        Start-Sleep -Seconds 1
    }
    $copied = $false
    for ($try = 1; -not $copied; $try++) {
        try {
            Get-ChildItem $buildDir -Force | Where-Object { $_.Name -ne 'appsettings.Production.json' } |
                Copy-Item -Destination $gatewayDir -Recurse -Force
            $copied = $true
        } catch {
            if ($try -ge 5) { throw }
            Start-Sleep -Seconds 2
        }
    }
    Start-Service $ServiceName

    # 3. 確認服務有回應
    $port = 8686
    try {
        $cfg = Get-Content (Join-Path $gatewayDir 'appsettings.Production.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfg.Urls -match ':(\d+)') { $port = [int]$Matches[1] }
    } catch { }
    $healthy = $false
    for ($i = 0; $i -lt 30 -and -not $healthy; $i++) {
        Start-Sleep -Seconds 1
        try { Invoke-RestMethod "http://localhost:$port/health" -TimeoutSec 3 | Out-Null; $healthy = $true } catch { }
    }
    if (-not $healthy) { throw "服務已啟動但 http://localhost:$port/health 沒有回應，請看 $gatewayDir\logs" }

    Remove-Item $buildDir -Recurse -Force -ErrorAction SilentlyContinue
    Log 'RESULT: OK'
} catch {
    try {
        # 換檔途中失敗時盡量把服務開回來
        $svc = Get-Service $ServiceName -ErrorAction SilentlyContinue
        if ($svc -and $svc.Status -eq 'Stopped') { Start-Service $ServiceName -ErrorAction SilentlyContinue }
    } catch { }
    Log ("RESULT: FAILED " + $_.Exception.Message)
    exit 1
}
