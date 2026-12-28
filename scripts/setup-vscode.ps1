<#
.SYNOPSIS
  設定 VS Code 連線到 AiLocal（伺服器本機或其他電腦都可用，不需系統管理員）：
  - VS Code 內建的 Agent：把伺服器的模型加成 Custom Endpoint（chatLanguageModels.json 的「AiLocal」群組），
    可讀檔、改檔、執行指令，專案開發模式用這個
  - Continue 擴充：側欄對話與打字時的自動補完

.EXAMPLE
  .\setup-vscode.ps1 -Server http://192.168.1.10:8686 -ApiKey sk-local-xxxx
  .\setup-vscode.ps1 -ConfigPath D:\temp\config.yaml -NoExtension   # 只產生設定檔，不安裝擴充
  .\setup-vscode.ps1 -VsCodeModelsPath D:\temp\chatLanguageModels.json   # VS Code 模型設定寫到指定檔案
#>
[CmdletBinding()]
param(
    [string]$Server = '',
    [string]$ApiKey = '',
    [string]$ConfigPath = '',
    [string]$VsCodeModelsPath = '',
    [switch]$NoExtension,
    [switch]$SkipVsCodeChat
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

if (-not $Server) { $Server = Read-Host '請輸入 AiLocal 伺服器位址（例如 http://192.168.1.10:8686）' }
if (-not $ApiKey) { $ApiKey = Read-Host '請輸入 API Key（在伺服器 C:\AiLocal\API_KEY.txt）' }
$Server = $Server.TrimEnd('/')

# 1. 模型目錄（每個模型的角色）：先問伺服器，失敗就用本機的 models.json
$headers = @{ Authorization = "Bearer $ApiKey" }
$catalog = $null
try { $catalog = Invoke-RestMethod "$Server/gateway/catalog" -Headers $headers -TimeoutSec 10 } catch { }
if ((-not $catalog -or -not $catalog.models) -and $PSScriptRoot) {
    # 由教學頁的一行指令（從伺服器下載後直接執行）啟動時沒有 $PSScriptRoot，也就沒有本機的 models.json
    $localCatalog = Join-Path $PSScriptRoot '..\models.json'
    if (Test-Path $localCatalog) { $catalog = Get-Content $localCatalog -Raw -Encoding UTF8 | ConvertFrom-Json }
}
$catalogModels = @(if ($catalog) { $catalog.models })
$retiredNames = @(if ($catalog -and $catalog.retired) { $catalog.retired | ForEach-Object { $_.name } })

# 2. 伺服器上已安裝的模型與能力（tools / vision / insert / embedding）
$installed = @()
try {
    $list = Invoke-RestMethod "$Server/gateway/models" -Headers $headers -TimeoutSec 15
    $installed = @($list | ForEach-Object { [pscustomobject]@{ name = $_.name; caps = @($_.capabilities) } })
} catch {
    try {
        $tags = Invoke-RestMethod "$Server/api/tags" -Headers $headers -TimeoutSec 10
        $installed = @($tags.models | ForEach-Object { [pscustomobject]@{ name = $_.name; caps = @() } })
    } catch {
        Write-Host "    [!] 無法連線到 $Server（$($_.Exception.Message)），先以模型目錄建立設定" -ForegroundColor Yellow
    }
}
if ($installed.Count -gt 0) {
    Write-Host "    [OK] 連線成功，伺服器上有 $($installed.Count) 個模型" -ForegroundColor Green
} else {
    $installed = @($catalogModels | Where-Object { $_.enabled } | ForEach-Object { [pscustomobject]@{ name = $_.name; caps = @() } })
}

function Find-Installed([string]$name) {
    $tag = if ($name -like '*:*') { $name } else { "$($name):latest" }
    $installed | Where-Object { $_.name -eq $tag -or $_.name -eq $name } | Select-Object -First 1
}
function Get-Role([string]$name) {
    $hit = $catalogModels | Where-Object { $_.name -eq $name -or "$($_.name):latest" -eq $name } | Select-Object -First 1
    if ($hit) { return $hit.role }
    return ''
}

$roleOrder = @('main', 'coder-max', 'coder', 'general', 'reasoning')
$roleLabel = @{ 'main' = '主力'; 'coder-max' = '最高品質'; 'coder' = '程式'; 'general' = '一般問答'; 'reasoning' = '推理' }

# 對話模型：排除向量模型與自動補完用的 base 模型；依角色排序，主力排第一（Continue 預設選第一個）
$chatModels = @($installed | Where-Object {
        $_.caps -notcontains 'embedding' -and $_.name -notmatch 'embed' -and $_.name -notmatch '-base' -and
        (Get-Role $_.name) -ne 'autocomplete' -and (Get-Role $_.name) -ne 'embed'
    } | Sort-Object @{ Expression = {
            $r = Get-Role $_.name
            $i = [array]::IndexOf($roleOrder, $r)
            if ($i -ge 0) { $i } elseif ($retiredNames -contains ($_.name -replace ':latest$', '')) { 200 } else { 100 }
        } }, name)

$autocomplete = $null
foreach ($m in @($catalogModels | Where-Object { $_.role -eq 'autocomplete' })) {
    if (Find-Installed $m.name) { $autocomplete = $m.name; break }
}
if (-not $autocomplete) { $autocomplete = ($installed | Where-Object { $_.caps -contains 'insert' } | Select-Object -First 1).name }
if (-not $autocomplete) { $autocomplete = 'qwen2.5-coder:1.5b-base' }

$embed = $null
foreach ($m in @($catalogModels | Where-Object { $_.role -eq 'embed' })) {
    if (Find-Installed $m.name) { $embed = $m.name; break }
}
if (-not $embed) {
    $embed = ($installed | Where-Object { $_.caps -contains 'embedding' -or $_.name -match 'embed' } | Select-Object -First 1).name
}
if (-not $embed) { $embed = 'qwen3-embedding:0.6b' }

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

# 每個模型的上下文長度：Agent 專用版本問伺服器實際的 num_ctx（安裝時可能因顯示記憶體不足而縮小），
# 其他模型用伺服器預設（start-ollama.cmd 的 OLLAMA_CONTEXT_LENGTH）
$variantNames = @(if ($catalog -and $catalog.agentVariants) { $catalog.agentVariants | ForEach-Object { $_.name } })
$contextCache = @{}
function Get-ContextLength([string]$name) {
    if ($contextCache.ContainsKey($name)) { return $contextCache[$name] }
    $ctx = 16384
    if ($variantNames -contains $name -or $name -match '-agent$') {
        $v = $catalog.agentVariants | Where-Object { $_.name -eq $name } | Select-Object -First 1
        if ($v) { $ctx = [int]$v.numCtx }
        try {
            $show = Invoke-RestMethod "$Server/api/show" -Method Post -Headers $headers -ContentType 'application/json' `
                -Body (@{ model = $name } | ConvertTo-Json) -TimeoutSec 15
            $m = [regex]::Match([string]$show.parameters, 'num_ctx\s+(\d+)')
            if ($m.Success) { $ctx = [int]$m.Groups[1].Value }
        } catch { }
    }
    $contextCache[$name] = $ctx
    return $ctx
}

# VS Code 內建 Agent 的模型選單：Agent 專用版本排最前面（依 models.json 的順序，首選在前），其次依角色。
# Continue 維持 $chatModels 的順序（主力排第一，因為 Continue 預設選第一個）
$vsChatModels = @($chatModels | Sort-Object @{ Expression = {
            $vi = [array]::IndexOf($variantNames, $_.name)
            if ($vi -ge 0) { $vi } elseif ($_.name -match '-agent$') { 50 } else { 100 } } }, @{ Expression = {
            $r = Get-Role $_.name
            $i = [array]::IndexOf($roleOrder, $r)
            if ($i -ge 0) { $i } elseif ($retiredNames -contains ($_.name -replace ':latest$', '')) { 200 } else { 100 } } }, name)

# 3. VS Code 內建 Agent：寫入 chatLanguageModels.json 的「AiLocal」群組（Custom Endpoint，OpenAI 相容 API），保留其他群組
function Get-VsCodeModelEntry($m) {
    $ctx = Get-ContextLength $m.name
    $isVariant = $variantNames -contains $m.name -or $m.name -match '-agent$'
    $role = Get-Role $m.name
    $label = if ($isVariant) { "$($m.name -replace '-agent$', '') 專案開發（$([int]($ctx / 1024))K）" }
             elseif ($roleLabel.ContainsKey($role)) { "$($m.name)（$($roleLabel[$role])）" }
             else { $m.name }
    [ordered]@{
        id              = $m.name
        name            = $label
        url             = "$Server/v1/chat/completions"
        toolCalling     = [bool]($m.caps -contains 'tools')
        vision          = [bool]($m.caps -contains 'vision')
        thinking        = [bool]($m.caps -contains 'thinking')
        contextWindow   = $ctx
        maxOutputTokens = $(if ($ctx -ge 32768) { 8192 } else { 4096 })
    }
}

$vsTargets = @()
if ($VsCodeModelsPath) { $vsTargets = @($VsCodeModelsPath) }
elseif (-not $SkipVsCodeChat) {
    foreach ($dir in @('Code', 'Code - Insiders')) {
        $userDir = Join-Path $env:APPDATA "$dir\User"
        if (Test-Path $userDir) { $vsTargets += (Join-Path $userDir 'chatLanguageModels.json') }
    }
    if ($vsTargets.Count -eq 0) { $vsTargets = @(Join-Path $env:APPDATA 'Code\User\chatLanguageModels.json') }
}
$knownCaps = @($vsChatModels | Where-Object { $_.caps.Count -gt 0 })
if ($vsTargets.Count -gt 0 -and $knownCaps.Count -eq 0) {
    Write-Host '    [!] 無法取得伺服器上的模型能力，略過 VS Code 內建 Agent 的設定（連得上伺服器後再執行一次）' -ForegroundColor Yellow
    $vsTargets = @()
}
foreach ($vsPath in $vsTargets) {
    $groups = @()
    $raw = if (Test-Path $vsPath) { Get-Content $vsPath -Raw -Encoding UTF8 } else { '' }
    if ($raw -and $raw.Trim()) {
        try {
            $parsed = $raw | ConvertFrom-Json
            $groups = @(@($parsed) | ForEach-Object { $_ } | Where-Object { $_ })
        } catch {
            Write-Host "    [!] $vsPath 不是標準 JSON（可能有註解），沒有修改。請在 VS Code 執行「Chat: Manage Language Models」手動加入 Custom Endpoint：$Server/v1/chat/completions" -ForegroundColor Yellow
            continue
        }
        $bak = "$vsPath.bak-$(Get-Date -Format yyyyMMddHHmmss)"
        Copy-Item $vsPath $bak
    }
    $groups = @($groups | Where-Object { -not ($_.vendor -eq 'customendpoint' -and $_.name -eq 'AiLocal') })
    $groups += [pscustomobject][ordered]@{
        name    = 'AiLocal'
        vendor  = 'customendpoint'
        apiKey  = $ApiKey
        apiType = 'chat-completions'
        models  = @($knownCaps | ForEach-Object { [pscustomobject](Get-VsCodeModelEntry $_) })
    }
    New-Item -ItemType Directory -Force -Path (Split-Path $vsPath -Parent) | Out-Null
    $json = ConvertTo-Json -InputObject @($groups) -Depth 10
    [IO.File]::WriteAllText($vsPath, $json, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "    [OK] VS Code 內建 Agent：已寫入 $vsPath（$($knownCaps.Count) 個模型）" -ForegroundColor Green
}

$sb = New-Object System.Text.StringBuilder
[void]$sb.AppendLine('# 由 AiLocal setup-vscode.ps1 產生')
[void]$sb.AppendLine('name: AiLocal')
[void]$sb.AppendLine('version: 1.0.0')
[void]$sb.AppendLine('schema: v1')
[void]$sb.AppendLine('models:')
foreach ($m in $chatModels) {
    $role = Get-Role $m.name
    $display = if ($roleLabel.ContainsKey($role)) { "$($m.name)（$($roleLabel[$role])）" }
               elseif ($variantNames -contains $m.name -or $m.name -match '-agent$') { "$($m.name)（專案開發）" }
               elseif ($retiredNames -contains ($m.name -replace ':latest$', '')) { "$($m.name)（舊）" }
               else { $m.name }
    [void]$sb.AppendLine((ModelBlock $display $m.name 'chat, edit, apply'))
    # 有列出 capabilities 時 Continue 會以它為準（不再用模型名稱猜），所以只在知道能力時才寫
    $caps = @()
    if ($m.caps -contains 'tools') { $caps += 'tool_use' }
    if ($m.caps -contains 'vision') { $caps += 'image_input' }
    if ($caps.Count -gt 0) { [void]$sb.AppendLine("    capabilities: [$($caps -join ', ')]") }
    [void]$sb.AppendLine('    defaultCompletionOptions:')
    [void]$sb.AppendLine("      contextLength: $(Get-ContextLength $m.name)")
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

# 4. 寫入 Continue 設定（備份舊檔）
$cfg = if ($ConfigPath) { $ConfigPath } else { Join-Path $env:USERPROFILE '.continue\config.yaml' }
New-Item -ItemType Directory -Force -Path (Split-Path $cfg -Parent) | Out-Null
if (Test-Path $cfg) {
    $bak = "$cfg.bak-$(Get-Date -Format yyyyMMddHHmmss)"
    Copy-Item $cfg $bak
    Write-Host "    已備份原設定到 $bak"
}
[IO.File]::WriteAllText($cfg, $sb.ToString(), (New-Object System.Text.UTF8Encoding($false)))
Write-Host "    [OK] 已寫入 $cfg" -ForegroundColor Green

# 5. 安裝 Continue 擴充
$code = if ($NoExtension) { $null } else { Get-Command code -ErrorAction SilentlyContinue }
if (-not $code -and -not $NoExtension) {
    $candidate = Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\bin\code.cmd'
    if (Test-Path $candidate) { $code = Get-Item $candidate }
}
if ($code) {
    & $code.Source --install-extension Continue.continue --force | Out-Null
    Write-Host '    [OK] 已安裝 VS Code 擴充：Continue' -ForegroundColor Green
} elseif (-not $NoExtension) {
    Write-Host '    [!] 找不到 VS Code，請安裝 VS Code 後在擴充商店搜尋「Continue」安裝' -ForegroundColor Yellow
}

Write-Host ''
Write-Host '使用方式（設定完請重新開啟 VS Code）：'
Write-Host '  專案開發：用 new-project.cmd 開新專案 → VS Code 聊天視窗的模式選「專案開發」，模型選「qwen3.6:35b-a3b 專案開發」（品質最高）或「qwen3.5:9b 專案開發」（較快）。'
Write-Host '  一般 Agent：聊天視窗模式選 Agent，模型選 AiLocal 群組的模型；它會讀檔、改檔、執行指令，動手前會先問你。'
Write-Host '  Continue：左側欄 Continue 圖示可對話；打字時會自動出現補完建議（Tab 接受）。'
