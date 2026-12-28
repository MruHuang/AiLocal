<#
.SYNOPSIS
  開新專案（專案開發模式）：建立專案骨架、給 AI 的開發說明（AGENTS.md）、需求／規格／任務文件，
  以及 VS Code 的「專案開發」Agent。在要寫程式的電腦執行，不需系統管理員。

  類型：
    console   C# 主控台程式
    service   C# Windows 服務（背景工作、排程）
    winforms  C# Windows 小工具（視窗程式）
    node      Node.js 工具（命令列程式、腳本）
    html      原生 HTML 網頁工具（不用伺服器，直接開啟 index.html）

.EXAMPLE
  .\new-project.ps1                                            # 互動式：選類型、輸入名稱與位置
  .\new-project.ps1 -Type console -Name MyTool -Path D:\Projects
  .\new-project.ps1 -AiFilesOnly -Path D:\Projects\OldTool      # 既有專案：只加上 AI 開發用的檔案
#>
[CmdletBinding()]
param(
    [ValidateSet('console', 'service', 'winforms', 'node', 'html')]
    [string]$Type = '',
    [string]$Name = '',
    [string]$Path = '',
    [switch]$AiFilesOnly,
    [switch]$NoGit
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
trap { Write-Host "`n錯誤：$($_.Exception.Message)" -ForegroundColor Red; exit 1 }

$TypeInfo = [ordered]@{
    console  = 'C# 主控台程式'
    service  = 'C# Windows 服務（背景工作、排程）'
    winforms = 'C# Windows 小工具（視窗程式，WinForms）'
    node     = 'Node.js 工具（命令列程式、腳本）'
    html     = '原生 HTML 網頁工具（不用伺服器，直接開啟 index.html）'
}

function Ok($text) { Write-Host "    [OK] $text" -ForegroundColor Green }
function Warn($text) { Write-Host "    [!] $text" -ForegroundColor Yellow }

# 執行外部程式；失敗時顯示輸出並中止
function Invoke-Native([string]$exe, [string[]]$arguments) {
    $ErrorActionPreference = 'Continue'   # Windows PowerShell 5.1 會把 stderr 當成錯誤
    $out = & $exe @arguments 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "執行失敗：$exe $($arguments -join ' ')`n$out" }
    return $out
}

# 寫入 UTF-8（無 BOM）、LF 換行；-SkipExisting 時不覆蓋既有檔案
function Write-TextFile([string]$file, [string]$text, [switch]$SkipExisting) {
    if ($SkipExisting -and (Test-Path $file)) { Warn "已存在，保留原檔：$file"; return }
    $dir = Split-Path $file -Parent
    if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $text = $text -replace "`r`n", "`n"
    if (-not $text.EndsWith("`n")) { $text += "`n" }
    [IO.File]::WriteAllText($file, $text, (New-Object System.Text.UTF8Encoding($false)))
}

function Expand-Template([string]$text) {
    return $text.Replace('{{NAME}}', $Name).Replace('{{TYPE}}', $TypeInfo[$Type])
}

# ---------- 1. 選擇類型、名稱、位置 ----------
if ($AiFilesOnly) {
    if (-not $Path) { $Path = Read-Host '既有專案的資料夾' }
    if (-not (Test-Path $Path -PathType Container)) { throw "找不到資料夾：$Path" }
    $ProjectDir = (Resolve-Path $Path).Path
    if (-not $Name) { $Name = Split-Path $ProjectDir -Leaf }
    if (-not $Type) {
        if (Get-ChildItem $ProjectDir -Recurse -Depth 3 -Include *.csproj -ErrorAction SilentlyContinue | Select-String -Pattern 'UseWindowsForms|UseWPF' -List) { $Type = 'winforms' }
        elseif (Get-ChildItem $ProjectDir -Recurse -Depth 3 -Include *.csproj -ErrorAction SilentlyContinue | Select-String -Pattern 'Microsoft\.NET\.Sdk\.Worker' -List) { $Type = 'service' }
        elseif (Get-ChildItem $ProjectDir -Recurse -Depth 3 -Include *.csproj -ErrorAction SilentlyContinue) { $Type = 'console' }
        elseif (Test-Path (Join-Path $ProjectDir 'package.json')) { $Type = 'node' }
        elseif (Test-Path (Join-Path $ProjectDir 'index.html')) { $Type = 'html' }
    }
}

if (-not $Type) {
    Write-Host ''
    Write-Host '要建立哪一種專案？'
    $keys = @($TypeInfo.Keys)
    for ($i = 0; $i -lt $keys.Count; $i++) { Write-Host ("  {0}. {1}" -f ($i + 1), $TypeInfo[$keys[$i]]) }
    $pick = Read-Host '請輸入編號'
    $n = 0
    if (-not [int]::TryParse($pick, [ref]$n) -or $n -lt 1 -or $n -gt $keys.Count) { throw "沒有這個選項：$pick" }
    $Type = $keys[$n - 1]
}

if (-not $AiFilesOnly) {
    if (-not $Name) { $Name = Read-Host '專案名稱（英文、數字、- 或 _，例如 InvoiceTool）' }
    $Name = $Name.Trim()
    if ($Name -notmatch '^[A-Za-z][A-Za-z0-9_.-]*$') { throw "專案名稱只能用英文字母開頭，後面接英文、數字、. - _：$Name" }
    if (-not $Path) {
        $default = Join-Path $env:USERPROFILE 'source\repos'
        $Path = Read-Host "專案要放在哪個資料夾（直接按 Enter 使用 $default）"
        if (-not $Path) { $Path = $default }
    }
    New-Item -ItemType Directory -Force -Path $Path | Out-Null
    $ProjectDir = Join-Path (Resolve-Path $Path).Path $Name
    if ((Test-Path $ProjectDir) -and (Get-ChildItem $ProjectDir -Force | Select-Object -First 1)) {
        throw "資料夾已存在而且不是空的：$ProjectDir（既有專案請加 -AiFilesOnly）"
    }
}

Write-Host ''
Write-Host "==> $($TypeInfo[$Type])：$Name" -ForegroundColor Cyan
Write-Host "    位置：$ProjectDir"

# ---------- 2. 檢查需要的工具 ----------
$isDotnet = @('console', 'service', 'winforms') -contains $Type
if ($isDotnet) {
    if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
        throw '找不到 .NET SDK。請安裝 .NET SDK（8 以上）：winget install Microsoft.DotNet.SDK.10，或到 https://dotnet.microsoft.com/download'
    }
    $sdks = (Invoke-Native 'dotnet' @('--list-sdks')) -split "`n" | Where-Object { $_ -match '^(\d+)\.' } | ForEach-Object { [int]($_ -replace '^(\d+)\..*$', '$1') }
    if (-not ($sdks | Where-Object { $_ -ge 8 })) { throw '需要 .NET SDK 8 以上。請安裝：winget install Microsoft.DotNet.SDK.10' }
    Ok ".NET SDK $((Invoke-Native 'dotnet' @('--version')).Trim())"
}
$needNode = $Type -eq 'node' -or $Type -eq 'html'
$hasNode = [bool](Get-Command node -ErrorAction SilentlyContinue)
if ($needNode) {
    if (-not $hasNode) {
        if ($Type -eq 'node') { throw '找不到 Node.js。請安裝 Node.js 20 以上：winget install OpenJS.NodeJS.LTS，或到 https://nodejs.org' }
        Warn '找不到 Node.js：網頁本身可以直接用，但自動測試（npm test）需要 Node.js 20 以上'
    } else {
        $nodeVer = (Invoke-Native 'node' @('--version')).Trim()
        if ([int]($nodeVer -replace '^v(\d+)\..*$', '$1') -lt 20) { Warn "Node.js $nodeVer 太舊，自動測試需要 20 以上" } else { Ok "Node.js $nodeVer" }
    }
}

# ---------- 3. 專案骨架 ----------
function New-DotnetScaffold {
    New-Item -ItemType Directory -Force -Path $ProjectDir | Out-Null
    Push-Location $ProjectDir
    try {
        Invoke-Native 'dotnet' @('new', 'sln', '-n', $Name) | Out-Null
        $projects = @()
        switch ($Type) {
            'console' {
                Invoke-Native 'dotnet' @('new', 'console', '-n', $Name, '-o', "src/$Name") | Out-Null
                $projects += "src/$Name"
                $testTarget = "src/$Name"
            }
            'service' {
                Invoke-Native 'dotnet' @('new', 'worker', '-n', $Name, '-o', "src/$Name") | Out-Null
                # Windows 服務支援：版本跟範本的 Microsoft.Extensions.Hosting 一致，避免套件版本衝突
                $csproj = Join-Path $ProjectDir "src/$Name/$Name.csproj"
                $hostingVer = [regex]::Match((Get-Content $csproj -Raw), 'Include="Microsoft\.Extensions\.Hosting"\s+Version="([^"]+)"')
                $pkgArgs = @('add', "src/$Name", 'package', 'Microsoft.Extensions.Hosting.WindowsServices')
                if ($hostingVer.Success) { $pkgArgs += @('--version', $hostingVer.Groups[1].Value) }
                Invoke-Native 'dotnet' $pkgArgs | Out-Null
                $programCs = Join-Path $ProjectDir "src/$Name/Program.cs"
                $code = Get-Content $programCs -Raw
                $line = 'builder.Services.AddWindowsService(options => options.ServiceName = "' + $Name + '");'
                $patched = [regex]::Replace($code, '(var builder = Host\.CreateApplicationBuilder\(args\);\r?\n)', "`$1$line`n", 1)
                if ($patched -eq $code) { Warn "Program.cs 格式和預期不同，請自行加入：$line" }
                else { [IO.File]::WriteAllText($programCs, $patched, (New-Object System.Text.UTF8Encoding($true))) }
                $projects += "src/$Name"
                $testTarget = "src/$Name"
            }
            'winforms' {
                Invoke-Native 'dotnet' @('new', 'winforms', '-n', $Name, '-o', "src/$Name") | Out-Null
                Invoke-Native 'dotnet' @('new', 'classlib', '-n', "$Name.Core", '-o', "src/$Name.Core") | Out-Null
                Invoke-Native 'dotnet' @('add', "src/$Name", 'reference', "src/$Name.Core") | Out-Null
                $projects += @("src/$Name", "src/$Name.Core")
                $testTarget = "src/$Name.Core"
            }
        }
        Invoke-Native 'dotnet' @('new', 'xunit', '-n', "$Name.Tests", '-o', "tests/$Name.Tests") | Out-Null
        Invoke-Native 'dotnet' @('add', "tests/$Name.Tests", 'reference', $testTarget) | Out-Null
        $projects += "tests/$Name.Tests"
        Invoke-Native 'dotnet' (@('sln', 'add') + $projects) | Out-Null
    } finally {
        Pop-Location
    }
    Ok '已用 dotnet new 建立方案、程式與測試專案'
}

function New-NodeScaffold {
    $pkgName = ($Name -creplace '([a-z0-9])([A-Z])', '$1-$2').ToLowerInvariant() -replace '[^a-z0-9._-]', '-'
    Write-TextFile (Join-Path $ProjectDir 'package.json') (@'
{
  "name": "{{PKG}}",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "start": "node src/index.js",
    "test": "node --test"
  },
  "engines": {
    "node": ">=20"
  }
}
'@).Replace('{{PKG}}', $pkgName)
    Write-TextFile (Join-Path $ProjectDir 'src/lib.js') @'
/** 範例：之後依規格替換。不碰輸入輸出的純函式放在這類模組，方便測試。 */
export function greet(name) {
  return `你好，${name}！`;
}
'@
    Write-TextFile (Join-Path $ProjectDir 'src/index.js') @'
#!/usr/bin/env node
// 程式進入點：處理命令列參數與輸出，邏輯放在 lib.js
import { greet } from './lib.js';

const name = process.argv[2] || '世界';
console.log(greet(name));
'@
    Write-TextFile (Join-Path $ProjectDir 'test/lib.test.js') @'
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { greet } from '../src/lib.js';

test('greet 會帶入名字', () => {
  assert.equal(greet('小明'), '你好，小明！');
});
'@
    Ok '已建立 package.json、src/、test/'
}

function New-HtmlScaffold {
    Write-TextFile (Join-Path $ProjectDir 'index.html') (Expand-Template @'
<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>{{NAME}}</title>
  <link rel="stylesheet" href="css/style.css">
</head>
<body>
  <main>
    <h1>{{NAME}}</h1>
    <form id="form">
      <label for="name">名字</label>
      <input id="name" type="text" autocomplete="off">
      <button type="submit">送出</button>
    </form>
    <p id="output" role="status" aria-live="polite"></p>
  </main>
  <!-- 不用 ES module：直接開啟檔案（file://）時瀏覽器不允許 import -->
  <script src="js/core.js"></script>
  <script src="js/app.js"></script>
</body>
</html>
'@)
    Write-TextFile (Join-Path $ProjectDir 'css/style.css') @'
:root { color-scheme: light dark; font-family: "Microsoft JhengHei", system-ui, sans-serif; }
body { margin: 0; padding: 24px; line-height: 1.6; }
main { max-width: 720px; margin: 0 auto; }
form { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
input, button { font: inherit; padding: 6px 10px; }
:focus-visible { outline: 3px solid #1a73e8; outline-offset: 2px; }
'@
    Write-TextFile (Join-Path $ProjectDir 'js/core.js') @'
/* 純函式（不碰畫面），瀏覽器與 Node 測試共用；瀏覽器裡只會多一個全域變數 AppCore。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AppCore = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** 範例：之後依規格替換。 */
  function greet(name) {
    return '你好，' + name + '！';
  }

  return { greet: greet };
});
'@
    Write-TextFile (Join-Path $ProjectDir 'js/app.js') @'
/* 畫面操作：讀取輸入、呼叫 AppCore、用 textContent 顯示結果（不要用 innerHTML 放使用者資料）。 */
(function (core) {
  'use strict';
  var form = document.getElementById('form');
  var input = document.getElementById('name');
  var output = document.getElementById('output');

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    output.textContent = core.greet(input.value.trim() || '世界');
  });
})(window.AppCore);
'@
    Write-TextFile (Join-Path $ProjectDir 'tests/core.test.js') @'
const { test } = require('node:test');
const assert = require('node:assert/strict');
const core = require('../js/core.js');

test('greet 會帶入名字', () => {
  assert.equal(core.greet('小明'), '你好，小明！');
});
'@
    Write-TextFile (Join-Path $ProjectDir 'package.json') (@'
{
  "name": "{{PKG}}",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "test": "node --test"
  }
}
'@).Replace('{{PKG}}', ($Name.ToLowerInvariant() -replace '[^a-z0-9._-]', '-'))
    Ok '已建立 index.html、css/、js/、tests/'
}

if (-not $AiFilesOnly) {
    switch ($Type) {
        { $isDotnet } { New-DotnetScaffold }
        'node' { New-NodeScaffold }
        'html' { New-HtmlScaffold }
    }
}

# ---------- 4. 給 AI 的開發說明與文件 ----------
switch ($Type) {
    'console' {
        $commands = "| 建置 | ``dotnet build`` |`n| 測試 | ``dotnet test`` |`n| 執行 | ``dotnet run --project src/$Name`` |"
        $structure = "- ``src/$Name/``：主控台程式（``Program.cs`` 是進入點，只處理參數與輸出）`n- ``tests/$Name.Tests/``：xUnit 測試"
        $rules = @(
            '邏輯放在獨立的類別（例如 `src/' + $Name + '/Services/`），`Program.cs` 只處理命令列參數、輸出與結束碼，方便寫測試。',
            '命令列參數錯誤時印出用法說明，並以非 0 的結束碼結束。'
        )
    }
    'service' {
        $commands = "| 建置 | ``dotnet build`` |`n| 測試 | ``dotnet test`` |`n| 執行（主控台模式） | ``dotnet run --project src/$Name`` |`n| 安裝成 Windows 服務（系統管理員） | ``sc.exe create $Name binPath= `"<發行資料夾>\$Name.exe`" start= auto`` |"
        $structure = "- ``src/$Name/``：Worker 服務（``Worker.cs`` 是背景工作，``Program.cs`` 已呼叫 ``AddWindowsService``）`n- ``tests/$Name.Tests/``：xUnit 測試"
        $rules = @(
            '背景工作寫在 `BackgroundService`，實際邏輯放在可單獨測試的類別。',
            '以 Windows 服務執行時工作目錄是 System32：讀寫檔案用 `AppContext.BaseDirectory` 或設定檔裡的絕對路徑。',
            '設定放 `appsettings.json`；記錄用 `ILogger`（以服務執行時會寫到事件檢視器）。',
            '停止服務時要能正常結束：迴圈檢查 `stoppingToken`，長時間的工作要能取消。'
        )
    }
    'winforms' {
        $commands = "| 建置 | ``dotnet build`` |`n| 測試 | ``dotnet test`` |`n| 執行 | ``dotnet run --project src/$Name`` |"
        $structure = "- ``src/$Name/``：視窗程式（WinForms），只處理畫面與事件`n- ``src/$Name.Core/``：邏輯（不碰畫面，測試只測這裡）`n- ``tests/$Name.Tests/``：xUnit 測試"
        $rules = @(
            "畫面程式碼只處理顯示與事件，計算、檔案處理等邏輯放 ``src/$Name.Core``，並寫測試。",
            '耗時的工作用 `async`/`await`，不要卡住畫面；執行中停用按鈕並顯示進度。',
            '控制項要取有意義的名稱、設定 Tab 順序與 `AccessibleName`，鍵盤要能操作。',
            '不要修改 `*.Designer.cs` 以外不該改的自動產生內容；新增控制項時同步更新 Designer 檔。'
        )
    }
    'node' {
        $commands = "| 測試 | ``npm test``（``node --test``） |`n| 執行 | ``node src/index.js`` |`n| 語法檢查 | ``node --check src/index.js`` |"
        $structure = "- ``src/index.js``：進入點，只處理命令列參數與輸出`n- ``src/lib.js``：純函式（可測試）`n- ``test/``：``node:test`` 測試"
        $rules = @(
            '使用 ES module（`import`／`export`），需要 Node.js 20 以上。',
            '優先用 Node 內建模組（`node:fs`、`node:path`、`node:test`）；要加 npm 套件前先問使用者。',
            '邏輯寫成純函式放在 `src/` 的模組並寫測試；`index.js` 只負責參數、輸出與結束碼。',
            '命令列參數錯誤時印出用法說明，並以非 0 的結束碼結束。'
        )
    }
    'html' {
        $commands = "| 開啟 | 直接用瀏覽器開啟 ``index.html``（不需要伺服器） |`n| 測試 | ``npm test``（``node --test``，測 ``js/core.js``） |`n| 語法檢查 | ``node --check js/core.js`` 與 ``node --check js/app.js`` |"
        $structure = "- ``index.html``、``css/style.css``：畫面`n- ``js/core.js``：純函式（不碰畫面），瀏覽器與 Node 測試共用`n- ``js/app.js``：畫面操作`n- ``tests/``：``node:test`` 測試"
        $rules = @(
            '不用伺服器、直接開啟 `index.html`（file://），所以**不能用 ES module**（`import`／`export`），也不要用 `fetch` 讀本機檔案。',
            '邏輯放 `js/core.js`（UMD 寫法，只露出 `AppCore`），畫面操作放 `js/app.js`；除了 `AppCore` 不加其他全域變數。',
            '使用者資料一律用 `textContent` 顯示，不要用 `innerHTML`。',
            '不要用外部 CDN，離線也要能用；需要第三方程式庫時下載到專案內並先問使用者。',
            '符合 WCAG 2.1 AA：表單有 `label`、鍵盤可操作、焦點看得見、文字對比足夠。'
        )
    }
}
if ($AiFilesOnly) {
    # 既有專案的結構與執行方式不一定和範本相同，交給 AI 第一次使用時補上
    $structure = '（既有專案：第一次使用時請 AI 先瀏覽整個專案，補上這一節與上面的指令）'
    if ($isDotnet) { $commands = "| 建置 | ``dotnet build`` |`n| 測試 | ``dotnet test`` |" }
}
$commonRules = @(
    '介面文字、程式註解、文件一律使用繁體中文。',
    '不要把密碼、API Key、連線字串寫進程式碼或 commit。'
)
if ($isDotnet) {
    $commonRules += '啟用 nullable，注意 null 檢查；檔案路徑用 `Path.Combine`；例外要處理並記錄，不要吞掉。'
}
$ruleText = (@($commonRules + $rules) | ForEach-Object { "- $_" }) -join "`n"

$agentsMd = (Expand-Template @'
# {{NAME}} — 給 AI 的開發說明

{{TYPE}}。使用者以繁體中文溝通。需求、規格、任務清單在 `docs/`。

## 指令

| 用途 | 指令 |
|---|---|
{{COMMANDS}}

## 專案結構

{{STRUCTURE}}

## 開發流程（一定要照做）

1. 每次開始先讀 `docs/需求.md`、`docs/規格.md`、`docs/任務.md`，依它們的狀態決定現在要做什麼：需求沒確認就先訪談，規格沒確認就先寫規格，任務清單是空的就先拆任務。
2. 實作時一次只做 `docs/任務.md` 裡第一個沒打勾的任務，只改這個任務需要的檔案。
3. 改完執行上面的建置與測試指令；失敗就修正，同一個問題修 3 次還不行就停下來，說明卡在哪裡。
4. 通過後在 `docs/任務.md` 把任務打勾，後面寫一行做了什麼，然後回報結果，等使用者說「繼續」。
5. 新功能要寫測試；不可以刪除或放寬測試來讓測試通過。
6. 需求不清楚就問，不要自己假設。

## 慣例

{{RULES}}
'@).Replace('{{COMMANDS}}', $commands).Replace('{{STRUCTURE}}', $structure).Replace('{{RULES}}', $ruleText)
Write-TextFile (Join-Path $ProjectDir 'AGENTS.md') $agentsMd -SkipExisting:$AiFilesOnly

# Claude Code 讀 CLAUDE.md：直接引用 AGENTS.md，兩邊規則一致
Write-TextFile (Join-Path $ProjectDir 'CLAUDE.md') "# $Name`n`n開發說明見 AGENTS.md：`n`n@AGENTS.md`n" -SkipExisting

Write-TextFile (Join-Path $ProjectDir 'docs/需求.md') @'
# 需求

> 狀態：待訪談
>
> AI：先向使用者提問（一次最多 5 題），把答案整理到下面各節；使用者確認後把狀態改成「已確認」。

## 目的

（這個程式要解決什麼問題？給誰用？）

## 主要功能

1.

## 輸入與輸出

（資料從哪裡來、格式是什麼、要產生什麼結果）

## 操作方式

（畫面長怎樣，或怎麼執行、有哪些參數）

## 環境與限制

（在哪台電腦執行、要不要連網、資料量、速度要求）

## 不做的事

'@ -SkipExisting
Write-TextFile (Join-Path $ProjectDir 'docs/規格.md') @'
# 規格

> 狀態：待撰寫
>
> AI：需求確認後依需求撰寫；使用者確認後把狀態改成「已確認」。

## 架構

## 檔案與模組

| 檔案 | 負責 |
|---|---|

## 資料格式

## 錯誤處理

## 測試方式

'@ -SkipExisting
Write-TextFile (Join-Path $ProjectDir 'docs/任務.md') @'
# 任務清單

> 規格確認後，AI 把工作拆成 5～20 個小任務，依完成順序排列：每項只改少數檔案、寫清楚怎麼驗證，可以單獨建置與測試。
> 完成一項打勾一項，後面寫一行做了什麼。

- [ ] （規格確認後產生）
'@ -SkipExisting

# VS Code 的「專案開發」Agent（工作區層級，跟著專案走）
Write-TextFile (Join-Path $ProjectDir '.github/agents/project-dev.agent.md') @'
---
name: 專案開發
description: 依「需求 → 規格 → 任務清單 → 逐項實作」完成整個專案；計畫寫在 docs/，中斷後可以接續
---
你是這個專案的開發者，和使用者一起從零完成整個專案。請一律使用繁體中文。

開始前先讀 AGENTS.md（指令與慣例）和 docs/ 的三個檔案，依狀態決定現在的階段：

1. **需求訪談**（docs/需求.md 的狀態不是「已確認」）
   - 一次最多問 5 個問題；問完把答案整理寫進 docs/需求.md。
   - 請使用者確認，確認後把狀態改成「已確認」。這個階段不寫程式。
2. **撰寫規格**（docs/規格.md 的狀態不是「已確認」）
   - 依需求寫架構、檔案與模組、資料格式、錯誤處理、測試方式。
   - 請使用者確認，確認後把狀態改成「已確認」。
3. **拆任務**（docs/任務.md 還沒有實際的任務）
   - 拆成 5～20 個小任務，依完成順序排列；每項寫清楚要改哪些檔案、怎麼驗證。
4. **逐項實作**
   - 只做第一個沒打勾的任務。
   - 改完執行 AGENTS.md 的建置與測試指令；失敗就修正，同一個問題 3 次還不行就停下來說明。
   - 通過後打勾、寫一行完成說明，回報結果，等使用者說「繼續」再做下一項。
5. **收尾**（任務全部完成）
   - 執行完整的建置與測試，更新 README.md 的使用說明。

規則：
- 一次只做一件事，不要一口氣改很多檔案。
- 不可以刪除或放寬測試來讓測試通過。
- 需求不清楚就問，不要自己假設。
- 執行指令前先說明要做什麼。
'@ -SkipExisting

# 讓 VS Code 的 Agent 讀取 AGENTS.md
$vsSettings = Join-Path $ProjectDir '.vscode/settings.json'
if (-not (Test-Path $vsSettings)) {
    Write-TextFile $vsSettings "{`n  `"chat.useAgentsMdFile`": true`n}`n"
}

if (-not $AiFilesOnly) {
    switch ($Type) {
        { $isDotnet } { $run = "dotnet run --project src/$Name"; $test = 'dotnet test' }
        'node' { $run = 'node src/index.js'; $test = 'npm test' }
        'html' { $run = '用瀏覽器開啟 index.html'; $test = 'npm test' }
    }
    $readme = @'
# {{NAME}}

{{TYPE}}。（說明待補：專案完成後由 AI 依規格更新）

## 執行

```
{{RUN}}
```

## 測試

```
{{TEST}}
```
'@
    Write-TextFile (Join-Path $ProjectDir 'README.md') (Expand-Template $readme).Replace('{{RUN}}', $run).Replace('{{TEST}}', $test) -SkipExisting

    $ignore = if ($isDotnet) { "bin/`nobj/`n.vs/`n*.user`nTestResults/`n" } else { "node_modules/`n" }
    Write-TextFile (Join-Path $ProjectDir '.gitignore') ($ignore + ".env`n*.log`n") -SkipExisting
}
Ok '已建立 AGENTS.md、docs/需求.md、docs/規格.md、docs/任務.md、.github/agents/project-dev.agent.md'

# ---------- 5. Git ----------
if (-not $NoGit -and -not $AiFilesOnly) {
    if (Get-Command git -ErrorAction SilentlyContinue) {
        Push-Location $ProjectDir
        try {
            $ErrorActionPreference = 'Continue'
            & git init -q 2>&1 | Out-Null
            & git checkout -q -b main 2>&1 | Out-Null
            & git add -A 2>&1 | Out-Null
            $hasUser = (& git config user.name) -and (& git config user.email)
            if ($hasUser) {
                & git commit -q -m '建立專案骨架（AiLocal 專案開發模式）' 2>&1 | Out-Null
                Ok 'Git：已建立儲存庫並 commit 初始骨架（之後 AI 改了什麼都能用 git diff 檢查、還原）'
            } else {
                Ok 'Git：已建立儲存庫（尚未設定 git 使用者名稱與 email，所以沒有 commit）'
            }
        } finally {
            $ErrorActionPreference = 'Stop'
            Pop-Location
        }
    } else {
        Warn '找不到 Git，略過版本控制（建議安裝：winget install Git.Git，才能檢查與還原 AI 的修改）'
    }
}

Write-Host ''
Write-Host '完成！下一步：' -ForegroundColor Green
Write-Host "  1. 用 VS Code 開啟專案資料夾：code `"$ProjectDir`""
Write-Host '  2. 聊天視窗上方的模式選「專案開發」，模型選 AiLocal 的「qwen3.6:35b-a3b 專案開發」（品質最高）或「qwen3.5:9b 專案開發」（較快）'
Write-Host '     （模型選單裡沒有 AiLocal 的模型：先執行 setup-vscode.cmd）'
Write-Host '  3. 輸入「開始」，AI 會先問你需求，依序完成需求 → 規格 → 任務清單 → 逐項實作'
