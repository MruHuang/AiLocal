# 建置 AiLocalSync（使用者電腦上執行的小程式），放到閘道的 wwwroot\downloads，讓「連接我的電腦」頁面提供下載。
# install.ps1、update-gateway.ps1 與 update-server.ps1 -WebOnly 都會呼叫；也可以單獨執行（不需要系統管理員）。
# 產生 AiLocalSync.exe（單一檔案，使用者電腦要有 .NET 8 執行階段）與 AiLocalSync.json（版本、大小、SHA256）。
param(
    [string]$OutDir = 'C:\AiLocal\gateway\wwwroot\downloads',
    [string]$RepoRoot = '',
    [string]$Dotnet = '',
    [string]$InstallDir = 'C:\AiLocal'
)
$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
$project = Join-Path $RepoRoot 'tools\AiLocalSync\AiLocalSync.csproj'
if (-not (Test-Path $project)) { throw "找不到 $project" }
if (-not $Dotnet) {
    $Dotnet = Join-Path $InstallDir '.dotnet-sdk\dotnet.exe'
    if (-not (Test-Path $Dotnet)) {
        $sys = Get-Command dotnet -ErrorAction SilentlyContinue
        if (-not $sys) { throw '找不到 .NET SDK' }
        $Dotnet = $sys.Source
    }
}

$buildDir = Join-Path ([IO.Path]::GetTempPath()) ('ailocalsync-build-' + [guid]::NewGuid().ToString('N'))
try {
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    $env:DOTNET_NOLOGO = '1'
    $ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1 會把 stderr 的訊息當成錯誤
    $output = & $Dotnet publish $project -c Release -r win-x64 --self-contained false -p:PublishSingleFile=true -p:DebugType=none -o $buildDir 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($code -ne 0) {
        $tail = ($output | Select-Object -Last 8 | ForEach-Object { "$_" }) -join "`n"
        throw "AiLocalSync 建置失敗（結束代碼 $code）：`n$tail"
    }
    $exe = Join-Path $buildDir 'AiLocalSync.exe'
    if (-not (Test-Path $exe)) { throw '建置完成但找不到 AiLocalSync.exe' }

    $version = ''
    $m = [regex]::Match((Get-Content $project -Raw -Encoding UTF8), '<Version>([^<]+)</Version>')
    if ($m.Success) { $version = $m.Groups[1].Value.Trim() }

    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $target = Join-Path $OutDir 'AiLocalSync.exe'
    Copy-Item $exe $target -Force
    $info = '{{"version":"{0}","size":{1},"sha256":"{2}","built":"{3}"}}' -f $version, (Get-Item $target).Length,
        (Get-FileHash $target -Algorithm SHA256).Hash.ToLower(), (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
    [IO.File]::WriteAllText((Join-Path $OutDir 'AiLocalSync.json'), $info, (New-Object Text.UTF8Encoding($false)))
    Write-Host "AiLocalSync $version 已放到 $target"
}
finally {
    Remove-Item $buildDir -Recurse -Force -ErrorAction SilentlyContinue
}
