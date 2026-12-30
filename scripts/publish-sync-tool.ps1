# 建置 AiLocalSync（使用者電腦上執行的命令列小程式）與 AiLocalDesktop（桌面版），放到閘道的 wwwroot\downloads，讓「連接我的電腦」頁面提供下載。
# install.ps1、update-gateway.ps1 與 update-server.ps1 -WebOnly 都會呼叫；也可以單獨執行（不需要系統管理員）。
# 各產生 <名稱>.exe（單一檔案、內含 .NET 執行階段，使用者不用另外安裝任何東西；AiLocalSync 約 35 MB、AiLocalDesktop 約 65 MB）與 <名稱>.json（版本、大小、SHA256）。
# 網頁下載時會把伺服器位址與 API Key 附在檔案最後面（見 tools\AiLocalSync\Guided.cs 的 EmbeddedSetup）。
param(
    [string]$OutDir = 'C:\AiLocal\gateway\wwwroot\downloads',
    [string]$RepoRoot = '',
    [string]$Dotnet = '',
    [string]$InstallDir = 'C:\AiLocal'
)
$ErrorActionPreference = 'Stop'
if (-not $RepoRoot) { $RepoRoot = Split-Path -Parent $PSScriptRoot }
if (-not (Test-Path (Join-Path $RepoRoot 'tools\AiLocalSync\AiLocalSync.csproj'))) { throw "找不到 $RepoRoot\tools\AiLocalSync" }
if (-not $Dotnet) {
    $Dotnet = Join-Path $InstallDir '.dotnet-sdk\dotnet.exe'
    if (-not (Test-Path $Dotnet)) {
        $sys = Get-Command dotnet -ErrorAction SilentlyContinue
        if (-not $sys) { throw '找不到 .NET SDK' }
        $Dotnet = $sys.Source
    }
}

# 建置一個工具並放到下載資料夾：<名稱>.exe 與 <名稱>.json（版本、大小、SHA256）
function Publish-Tool([string]$Name, [string[]]$Extra) {
    $project = Join-Path $RepoRoot "tools\$Name\$Name.csproj"
    if (-not (Test-Path $project)) { throw "找不到 $project" }
    $ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1 會把 stderr 的訊息當成錯誤
    $output = & $Dotnet publish $project -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true -p:DebugType=none @Extra -o (Join-Path $buildDir $Name) 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = 'Stop'
    if ($code -ne 0) {
        $tail = ($output | Select-Object -Last 8 | ForEach-Object { "$_" }) -join "`n"
        throw "$Name 建置失敗（結束代碼 $code）：`n$tail"
    }
    $exe = Join-Path $buildDir "$Name\$Name.exe"
    if (-not (Test-Path $exe)) { throw "建置完成但找不到 $Name.exe" }

    $version = ''
    $m = [regex]::Match((Get-Content $project -Raw -Encoding UTF8), '<Version>([^<]+)</Version>')
    if ($m.Success) { $version = $m.Groups[1].Value.Trim() }

    New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
    $target = Join-Path $OutDir "$Name.exe"
    Copy-Item $exe $target -Force
    $info = '{{"version":"{0}","size":{1},"sha256":"{2}","built":"{3}"}}' -f $version, (Get-Item $target).Length,
        (Get-FileHash $target -Algorithm SHA256).Hash.ToLower(), (Get-Date).ToString('yyyy-MM-ddTHH:mm:sszzz')
    [IO.File]::WriteAllText((Join-Path $OutDir "$Name.json"), $info, (New-Object Text.UTF8Encoding($false)))
    Write-Host "$Name $version 已放到 $target"
}

$buildDir = Join-Path ([IO.Path]::GetTempPath()) ('ailocalsync-build-' + [guid]::NewGuid().ToString('N'))
try {
    $env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
    $env:DOTNET_NOLOGO = '1'
    Publish-Tool 'AiLocalSync' @()
    # 桌面版（WinForms + WebView2）：WebView2 的原生載入器要一起包進單一檔案
    Publish-Tool 'AiLocalDesktop' @('-p:IncludeNativeLibrariesForSelfExtract=true')
}
finally {
    Remove-Item $buildDir -Recurse -Force -ErrorAction SilentlyContinue
}
