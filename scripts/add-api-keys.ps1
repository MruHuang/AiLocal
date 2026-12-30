# 新增幾組 API Key：寫進閘道設定檔（保留原有的 Key），重新啟動閘道後生效。
# 需要系統管理員權限（設定檔只有系統管理員與 SYSTEM 能讀寫）；直接按兩下 add-api-keys.cmd 即可。
# 新的 Key 只顯示在這個視窗，不會另外存檔；之後要查可以用系統管理員開啟設定檔。
param(
    [ValidateRange(1, 20)][int]$Count = 3,
    [string]$ConfigPath = 'C:\AiLocal\gateway\appsettings.Production.json',
    [string]$ServiceName = 'LocalAiGateway',
    [switch]$NoRestart
)
$ErrorActionPreference = 'Stop'

if (-not (Test-Path $ConfigPath)) { throw "找不到設定檔 $ConfigPath，請先執行 install.cmd 安裝" }
try { $raw = Get-Content $ConfigPath -Raw -Encoding UTF8 }
catch { throw "讀不到 $ConfigPath：請用系統管理員身分執行（按兩下 add-api-keys.cmd）" }
$cfg = $raw | ConvertFrom-Json

if (-not $cfg.PSObject.Properties['Gateway'] -or -not $cfg.Gateway) {
    $cfg | Add-Member -NotePropertyName 'Gateway' -NotePropertyValue ([pscustomobject]@{}) -Force
}
$keys = @()
if ($cfg.Gateway.PSObject.Properties['ApiKeys']) { $keys = @($cfg.Gateway.ApiKeys | Where-Object { $_ }) }

$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
$new = @()
for ($i = 0; $i -lt $Count; $i++) {
    $bytes = New-Object byte[] 32
    $rng.GetBytes($bytes)
    $new += 'sk-local-' + ([Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'))
}
$all = [object[]](@($keys) + $new)
if ($cfg.Gateway.PSObject.Properties['ApiKeys']) { $cfg.Gateway.ApiKeys = $all }
else { $cfg.Gateway | Add-Member -NotePropertyName 'ApiKeys' -NotePropertyValue $all }

Copy-Item $ConfigPath "$ConfigPath.bak" -Force
$cfg | ConvertTo-Json -Depth 10 | Set-Content -Path $ConfigPath -Encoding UTF8

if (-not $NoRestart) {
    Restart-Service $ServiceName
    Write-Host "已重新啟動 $ServiceName"
}

Write-Host ''
Write-Host "已新增 $Count 組 API Key（原有 $($keys.Count) 組保留，現在共 $($all.Count) 組）：" -ForegroundColor Green
$new | ForEach-Object { Write-Host "  $_" -ForegroundColor Yellow }
Write-Host ''
Write-Host '請現在複製保存：關掉視窗後不會再顯示。每個程式或每個人用不同的 Key，之後要停用其中一組時，'
Write-Host "用系統管理員開啟 $ConfigPath 刪掉那一行，再重新啟動 $ServiceName 服務。"
Write-Host '也可以在這台電腦開啟 http://localhost:8686/keys.html：產生、查看、寫備註、停用都在網頁上做，不用系統管理員。'
