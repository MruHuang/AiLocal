# 資料夾連線（AiLocalSync）

讓 AiLocal 的網頁讀寫**使用者自己電腦上指定的資料夾**。使用者下載並執行一個小程式 `AiLocalSync`，選好要開放哪些資料夾；網頁就能經由伺服器列出、讀取、寫入那些資料夾裡的文字檔。

這是 [ROADMAP](ROADMAP.md) 階段 2 第 5 項「同步工具」的第一版：即時讀寫文字檔，加上**在使用者電腦上執行檢查**（建置與測試、對網址發請求、用瀏覽器開頁面看有沒有錯誤），讓對話網頁能「寫程式 → 寫回 → 檢查 → 把錯誤交給模型修」自己跑完。大檔續傳、影片素材等還沒做，見最後一節。

## 設計

```
瀏覽器（對話網頁）──REST──▶ 閘道 /gateway/sync/devices/* ──WebSocket──▶ AiLocalSync（使用者電腦）──▶ 開放的資料夾
```

- 使用者的電腦通常沒有對外開放的埠，也可能在 NAT 後面，所以由 **AiLocalSync 主動連到閘道**（`/gateway/sync/agent`，WebSocket），連線保持著等請求。斷線會自動重連（2 秒起、最長 60 秒）。
- 閘道只做兩件事：把網頁的請求轉給對應的裝置、確認「這台裝置是不是你的」。它不保存任何檔案內容，裝置清單只在記憶體裡。
- **所有檔案相關的限制都在 AiLocalSync 這一端檢查**（路徑、唯讀、大小、排除清單）。就算閘道被入侵或有 bug，也碰不到開放資料夾以外的東西。閘道刻意不重複做路徑過濾，避免兩邊規則不一致時誤以為有兩層保護。
- 選 WebSocket 而不是 long-poll：斷線能立刻知道（裝置清單不會留著已經離線的電腦），而且 .NET 內建，不需要額外套件。

程式位置：

| 路徑 | 內容 |
|---|---|
| `tools/AiLocalSync/PathGuard.cs` | 路徑檢查（唯一的把關處） |
| `tools/AiLocalSync/FileService.cs` | list / read / write、編碼、備份、紀錄 |
| `tools/AiLocalSync/AgentClient.cs` | WebSocket 連線與重連 |
| `tools/AiLocalSync/CheckService.cs` | 檢查請求的把關與執行順序、內建檢查的偵測 |
| `tools/AiLocalSync/CommandRunner.cs` | 執行指令：找執行檔、逾時、Job Object、輸出截斷 |
| `tools/AiLocalSync/HttpChecker.cs` | 網址檢查、允許的主機（`HostPolicy`） |
| `tools/AiLocalSync/PageChecker.cs` | 頁面檢查：啟動 headless 瀏覽器、DevTools protocol（`CdpClient`） |
| `tools/AiLocalSync/SyncConfig.cs` | 設定檔、用 DPAPI 保護 API Key |
| `tools/AiLocalSync/Program.cs` | 指令列 |
| `src/LocalAiGateway/SyncEndpoints.cs` | 閘道端點、裝置清單（`SyncHub`）、呼叫者身分（`SyncCaller`） |
| `tests/AiLocalSync.Tests/` | 路徑檢查、檔案操作與檢查功能的測試（不用測試套件） |

## 工具的用法

**最簡單的方式**：在閘道的「🔗 連接我的電腦」頁填入 API Key，下載已經帶好設定的 `AiLocalSync.exe`，按兩下，把要開放的資料夾拖進視窗。不用安裝 .NET，也不用打指令。

- 網頁先用填入的位址與 Key 向伺服器確認，沒問題才把設定接在執行檔後面（一行 `#AILOCALSYNC-SETUP#＜base64 的 JSON＞#END#`）交給瀏覽器下載。
- 程式不加參數執行時走引導流程（`Guided.cs`）：讀出附帶的設定、Key 改用 DPAPI 加密存進設定檔、問要開放的資料夾（要不要寫回、要不要允許檢查指令），再把**不含 Key** 的副本裝到 `%LOCALAPPDATA%\AiLocalSync` 並在桌面建立捷徑。
- 下載的那個檔案裡有明碼的 Key：用完可以刪除，不要傳給別人。
- 執行檔沒有簽章，Windows SmartScreen 會顯示「Windows 已保護您的電腦」，要按「其他資訊」→「仍要執行」。

下面是用指令設定的方式（進階）。自己建置（需要 .NET 8 SDK；內含執行階段，約 35 MB）：

```powershell
dotnet publish tools/AiLocalSync -c Release -r win-x64 --self-contained true -p:PublishSingleFile=true -p:EnableCompressionInSingleFile=true -o dist/AiLocalSync
```

在使用者的電腦上：

```powershell
# 1. 設定伺服器位址；API Key 會另外詢問，輸入時不顯示
AiLocalSync setup --server http://<伺服器位址>:8686 --name 我的筆電

# 2. 開放資料夾：名稱 + 路徑。預設唯讀，加 --write 才能寫入
AiLocalSync add myproj D:\Work\MyProject --write
AiLocalSync add docs   D:\Docs

# 3. 開始服務（視窗開著的期間才連線；按 Ctrl+C 結束）
AiLocalSync run

AiLocalSync show            # 看目前的設定（不會顯示 Key）
AiLocalSync remove docs     # 取消開放
```

執行檢查的設定（`allow-run`、`check`、`allow-host`）見下面「檢查」一節。

- 設定檔：`%APPDATA%\AiLocalSync\config.json`（可用 `--config <路徑>` 或環境變數 `AILOCALSYNC_CONFIG` 改位置）。API Key 用 Windows DPAPI 加密後才存檔，只有同一個 Windows 帳號解得開；也可以改用環境變數 `AILOCAL_API_KEY`。Key 不會出現在畫面或紀錄裡。
- 紀錄：設定檔旁邊的 `logs\sync-yyyyMMdd.log`，每個請求一行（包含被拒絕的）。寫入會記下原本與寫入後的大小和 SHA-256。
- 備份：覆寫既有檔案之前，原本的內容會先複製到設定檔旁邊的 `backups\`（保留最近 500 份）。備份失敗就不寫入。設定檔的 `backup` 改成 `false` 可以關掉。
- 設定檔其他欄位：`maxFileBytes`（單檔上限，預設 1 MB，最大 4 MB）、`maxListEntries`（單次最多列出幾項，預設 2000）、`exclude`（額外要略過的資料夾或檔案名稱）。
- 同一份設定檔同時執行兩次時，後開的會取代先開的，先開的會顯示原因並結束。每台電腦要各自執行 `setup`（設定檔裡的 `deviceId` 是這台裝置的身分）。
- API Key 被伺服器拒絕時工具會直接結束、不重試（一直重試會被閘道鎖 IP）。

## 閘道端點

都在 `/gateway/sync/` 底下，驗證方式和其他 `/gateway/*` 一樣（`Authorization: Bearer <Key>` 或 `x-api-key`）。

| 方法與路徑 | 用途 |
|---|---|
| `GET /gateway/sync/agent` | 給 AiLocalSync 連線用的 WebSocket，網頁不用呼叫 |
| `GET /gateway/sync/devices` | 列出看得到的裝置和它們開放的資料夾 |
| `GET /gateway/sync/devices/{id}/list?root=&path=&recursive=&max=` | 列出資料夾內容 |
| `GET /gateway/sync/devices/{id}/file?root=&path=` | 讀取文字檔 |
| `PUT /gateway/sync/devices/{id}/file` | 寫入文字檔（JSON body） |
| `GET /gateway/sync/devices/{id}/checks?root=` | 這個資料夾可以做哪些檢查（見「檢查」一節） |
| `POST /gateway/sync/devices/{id}/check` | 執行檢查（JSON body） |

`root` 是資料夾的名稱（`add` 時取的），`path` 是相對於那個資料夾的路徑，用 `/` 分隔；空字串代表資料夾本身。查詢字串裡的中文要用 UTF-8 做 percent-encoding（瀏覽器的 `encodeURIComponent` 就是）。

### GET /gateway/sync/devices

```json
{
  "devices": [
    {
      "id": "6b4a5c10b84042ba95eec46ccc393cce",
      "name": "我的筆電",
      "owner": "key-1",
      "version": "0.2.0",
      "connectedAt": "2026-12-29T10:01:54.4845082Z",
      "folders": [
        { "name": "myproj", "writable": true, "allowRun": true },
        { "name": "docs", "writable": false, "allowRun": false }
      ],
      "features": ["check"],
      "limits": { "maxFileBytes": 1048576, "maxListEntries": 2000 }
    }
  ]
}
```

- `id` 是固定的（存在那台電腦的設定檔裡），重新連線後不變，網頁可以記住上次選的裝置。
- `owner`：`key-N` 是伺服器設定裡第 N 把 API Key，`local` 是在伺服器本機、沒帶 Key 連上來的工具。
- 不會回傳資料夾在那台電腦上的完整路徑（工具沒有送給閘道）。
- `features` 有 `"check"` 才支援檢查（0.2.0 起）；舊版工具是空陣列，對它呼叫檢查會得到 400。`folders[].allowRun` 是使用者有沒有允許在那個資料夾執行指令（工具啟動當下的設定）。
- 裝置離線就不在清單裡。沒有推播，網頁要更新清單就重新呼叫。

### GET …/app?root=

（工具 0.5.0／桌面版 0.3.0 起）這個資料夾的專案怎麼啟動、是不是正在執行，以及那台電腦有哪些執行環境。專案執行中而且印過錯誤輸出時多一個 `stderr`（最後約 3000 字，0.5.1／0.3.1 起）：

```json
{ "root": "shop", "allowRun": true, "canInstallNode": true,
  "runtimes": { "node": { "available": true, "version": "26.15.1", "portable": true }, "python": { "available": false }, "dotnet": { "available": false } },
  "start": { "runtime": "node", "command": "node server.js" }, "running": true, "port": 27908, "url": "http://localhost:27908" }
```

### POST …/app

內容 `{ "root": "shop", "action": "start" | "stop" | "install-node" }`。只有開放執行的資料夾可以用；要執行什麼由工具依資料夾內容決定（`package.json` 的 start、`server.js`、`app.py`、ASP.NET Core 專案），網頁不能指定指令。

- `start`：啟動（已經在執行就重新啟動），等到程式開始接受連線才回應：`{ "running": true, "url": "http://localhost:27908", "output": "…" }`；程式一啟動就結束或一直沒有開始聽連接埠時 `running` 是 false，`output` 是它的輸出。連接埠用環境變數 `PORT` 告訴程式，同一個資料夾每次相同。找不到執行環境回 424 `missing_runtime`。
- `stop`：停止。工具結束時也會一起停止。
- `install-node`：電腦上沒有 Node.js 時，從 nodejs.org 下載最新的 LTS（比對官方 SHA256），解壓縮到 `%LOCALAPPDATA%\AiLocal\runtimes\node`。不需要系統管理員、不改系統的 PATH。

### GET …/media?root=&path=

旅遊剪輯「從資料夾匯入」用：列出資料夾（含子資料夾）裡的照片與影片，回 `{ root, path, entries: [{ path, name, size, modified }], truncated }`，最多 2000 個。需要 `features` 有 `"media"`（AiLocalSync 0.4.0、桌面版 0.2.0 起）。檔案本身不經過這個連線：閘道的匯入工作對工具送 `mediaUpload`（`root`、`path`、`target`），工具自己把檔案用 HTTP PUT 串流到設定檔裡那台伺服器的 `target`；`target` 只接受 `/gateway/travel/import/<一次性權杖>`，其他一律拒絕，而且只送照片與影片。

### GET …/list

參數：`root`（必填）、`path`（預設資料夾本身）、`recursive=true`（往下列出所有層）、`max`（最多幾項，上限是裝置的 `maxListEntries`）。

```json
{
  "root": "myproj",
  "path": "",
  "writable": true,
  "entries": [
    { "path": "src", "name": "src", "type": "dir", "modified": "2026-12-29T10:01:41.7565360Z" },
    { "path": "README.md", "name": "README.md", "type": "file", "modified": "2026-12-29T10:01:41.7585378Z", "size": 7 },
    { "path": "src/app.js", "name": "app.js", "type": "file", "modified": "2026-12-29T10:01:41.7585378Z", "size": 17 }
  ],
  "truncated": false,
  "skipped": 2
}
```

- `entries[].path` 一律相對於資料夾根目錄，可以直接拿去讀檔。
- 順序是一層一層（先淺後深），每一層資料夾在前、依名稱排序；`recursive` 時網頁要自己依 `path` 組成樹。
- `truncated: true` 表示數量到了上限或超過 16 層，沒有列完。
- `skipped` 是這次略過的項目數（排除清單、機密檔、二進位檔）。隱藏檔、系統檔、符號連結與 junction 完全不列出，也不計入。

### GET …/file

```json
{
  "root": "myproj",
  "path": "src/app.js",
  "size": 17,
  "modified": "2026-12-29T10:01:41.7585378Z",
  "sha256": "9e4f82053cd1df7b1dcb38666fd3c97916ed00420579e2e7214f9e7e8c703c0f",
  "encoding": "utf-8",
  "writable": true,
  "content": "console.log(1);\r\n"
}
```

- 只能讀文字檔：UTF-8（有沒有 BOM 都可以）和帶 BOM 的 UTF-16。`encoding` 是 `utf-8`、`utf-8-bom`、`utf-16le`、`utf-16be`；`content` 不含 BOM，換行符號維持原樣。
- `sha256` 是檔案原始位元組的雜湊，寫回時帶上它可以避免蓋掉別人剛改的內容。

### PUT …/file

```json
{
  "root": "myproj",
  "path": "src/app.js",
  "content": "console.log(2);\n",
  "baseSha256": "9e4f82053cd1df7b1dcb38666fd3c97916ed00420579e2e7214f9e7e8c703c0f",
  "createOnly": false,
  "eol": "keep"
}
```

- `root`、`path`、`content` 必填，其他選填。
- `baseSha256`：讀檔時拿到的 `sha256`。檔案在那之後被改過（或被刪掉）就回 409，不寫入。**網頁寫回既有檔案時建議一律帶上。**
- `createOnly: true`：只建立新檔，檔案已存在就回 409。
- `eol`：預設（`keep`）時，如果原檔用 CRLF 而新內容只有 LF，會自動轉成 CRLF（模型輸出通常只有 LF，不轉的話整個檔案每一行都變成差異）。傳 `"asis"` 就照原樣寫。
- 新檔案寫成沒有 BOM 的 UTF-8；覆寫時維持原檔的編碼與 BOM。上層資料夾不存在會自動建立。
- 沒有刪除、改名、建立空資料夾的操作。

回應：

```json
{
  "root": "myproj",
  "path": "src/app.js",
  "created": false,
  "size": 17,
  "modified": "2026-12-29T10:02:21.3851697Z",
  "sha256": "a87475fc49b94f245041d3f19cf3e3f60e501641adcf9a688f83efe06335fe8b",
  "previousSha256": "9e4f82053cd1df7b1dcb38666fd3c97916ed00420579e2e7214f9e7e8c703c0f",
  "encoding": "utf-8",
  "backedUp": true
}
```

回應的 `sha256` 就是下一次寫入要帶的 `baseSha256`，不必重新讀檔。

### 錯誤

格式一律是 `{ "error": "給使用者看的中文說明", "code": "固定代碼" }`。（401 與 429 來自閘道共用的驗證，只有 `error`。）

| HTTP | code | 意思 |
|---|---|---|
| 400 | `bad_request` | 缺少欄位、路徑格式不對、把資料夾當檔案（或相反）；檢查的格式不對，或網頁想自己指定指令內容 |
| 401 | — | 沒有 Key 或 Key 錯誤 |
| 403 | `forbidden` | 路徑超出資料夾、在排除清單內、經過符號連結、唯讀資料夾不能寫；資料夾沒有 `allow-run`；檢查的主機不在允許清單；或是跨來源的本機請求沒帶 Key |
| 404 | `device_not_found` | 沒有這台裝置、已經離線，或不是這把 Key 的裝置（三種情況回應相同） |
| 404 | `not_found` | 沒有這個資料夾名稱、檔案或資料夾不存在；沒有這個名稱的檢查 |
| 409 | `conflict` | `baseSha256` 不符、`createOnly` 但檔案已存在 |
| 413 | `too_large` | 檔案或內容超過單檔上限；請求超過 8 MB |
| 415 | `unsupported` | 二進位檔，或不是 UTF-8／UTF-16 的文字檔（例如 Big5）；頁面檢查指定的不是 HTML 檔 |
| 502 | `device_offline`、`io_error` | 裝置在處理途中斷線；那台電腦上的檔案操作失敗（例如檔案被其他程式鎖住） |
| 499 | `canceled` | 檢查被取消（通常網頁已經中止請求，看不到這個回應） |
| 501 | `no_browser` | 頁面檢查：那台電腦找不到 Edge 或 Chrome |
| 503 | `busy` | 同一台裝置同時有太多請求（32 個）；或那個資料夾正在執行另一組檢查 |
| 504 | `timeout` | 裝置 30 秒內沒有回應（檢查是 16 分鐘） |

## 給使用者的下載頁

閘道的 `sync.html`（對話頁側欄「🖥 桌面版／連接我的電腦」）提供下載與一步一步的 PowerShell 指令，並列出目前連線的裝置。主要的下載是桌面版 `AiLocalDesktop.exe`（`tools/AiLocalDesktop`）：一個內嵌網頁的視窗，連線、檔案讀寫與檢查用的是和 AiLocalSync 同一份程式碼，資料夾改用系統的選擇視窗挑選；命令列的 `AiLocalSync.exe` 仍然可以下載。下載檔由 `scripts/publish-sync-tool.ps1` 建置到閘道的 `wwwroot\downloads`（安裝與更新時自動執行）。

## 在對話頁使用

閘道更新到有 `/gateway/sync/*` 的版本、而且有裝置連線時，對話頁的「📁 附加資料夾」會先問來源，選「🔗 資料夾名稱（裝置名稱）」就是 AiLocalSync 開放的資料夾：

- 附加：和瀏覽器選的資料夾一樣勾選要給模型看的檔案。
- 「💾 寫回」：開放成可寫（`--write`）的資料夾才有；寫入時帶 `baseSha256`，檔案在讀取後被別人改過會被拒絕。
- 「🤖 自主模式」：每則回答後自動寫回，再依序執行這個資料夾設定的指令（建置、測試），失敗就把輸出交給模型修，最多 5 輪。「檢查網址」填開發伺服器的位址（例如 `http://localhost:5000`）時，另外對它發請求並用那台電腦的瀏覽器開啟，「通過條件」會比對頁面文字。
- 網頁不能指定要執行什麼指令，只能選工具裡設定好的名稱。

## 檢查：讓網頁自動確認寫出來的程式有沒有錯

對話網頁的迴圈是「模型寫程式 → 寫回資料夾 → **執行檢查** → 把錯誤回給模型修 → 重複」。檢查在使用者的電腦上做，有三種：

| type | 做什麼 | 需要使用者先在工具端做的事 |
|---|---|---|
| `command` | 執行建置、測試或腳本（`dotnet build`、`dotnet test`、`npm test`、自訂的指令） | 對那個資料夾執行 `allow-run`（預設關閉） |
| `http` | 對網址發一個請求，看狀態碼與回應內容（專案有架伺服器的情況） | 連本機（localhost）不用；其他主機要 `allow-host` |
| `page` | 用 Edge 或 Chrome（headless）開啟資料夾裡的 HTML 檔或一個網址，收集主控台錯誤、沒有被捕捉的例外、載入失敗的請求 | 開資料夾裡的檔案不用；網址同 `http` |

### 工具端的設定

```powershell
# 允許網頁在這個資料夾執行檢查指令。會顯示警告，要輸入 yes 才生效（add 時加 --allow-run 也一樣）
AiLocalSync allow-run myproj
AiLocalSync allow-run myproj --off            # 取消

# 自訂的檢查：「--」後面是執行檔與參數，原樣存成陣列
AiLocalSync check add myproj build -- dotnet build -c Release
AiLocalSync check add myproj unit  --timeout 600 --cwd tests -- node run-tests.js
AiLocalSync check remove myproj unit
AiLocalSync check list                        # 每個資料夾現在有哪些檢查可以用
AiLocalSync check run myproj build            # 在這台電腦直接跑一次看結果（不經過伺服器）

# 允許網址檢查、頁面檢查連到本機以外的主機（主機 或 主機:埠）
AiLocalSync allow-host 192.168.1.20:5000
AiLocalSync allow-host 192.168.1.20:5000 --remove
```

- **網頁不能傳指令。** 網頁（也就是模型）只能用名稱指定要跑哪一個檢查；請求裡帶了 `command`、`args`、`cwd`、`exe`、`shell`、`env` 任何一個欄位，整個請求直接拒絕（400）。
- 開了 `allow-run` 的資料夾有兩種檢查可以用：
  - **自訂的**（`check add`）：使用者自己決定的執行檔與參數。
  - **內建的**（參數固定，依資料夾內容偵測，只往下找三層、略過排除清單）：

    | 名稱 | 出現的條件 | 執行的指令 |
    |---|---|---|
    | `dotnet-build` | 有 `.sln`／`.slnx`，或 `.csproj`／`.fsproj`／`.vbproj` | `dotnet build <最上層的方案檔，沒有就用專案檔> --nologo` |
    | `dotnet-test` | 有測試專案（專案檔裡有 `Microsoft.NET.Test.Sdk`、`MSTest.Sdk` 或 `<IsTestProject>true`） | `dotnet test <方案檔，沒有就用測試專案> --nologo` |
    | `npm-test` | 資料夾根目錄有 `package.json`，而且 `scripts.test` 不是 `npm init` 的預設內容 | `npm test` |

    自訂的檢查取同樣的名稱時，以自訂的為準。有好幾個方案檔時用名稱排第一個的；不是想要的那個就用 `check add` 自訂。
- `allow-run` 的警告內容（實際顯示的文字在 `Program.cs` 的 `ConfirmAllowRun`）：這等於允許 AI 寫的程式在這台電腦上執行——建置與測試會執行專案裡的程式碼與建置腳本，那些檔案可以由網頁寫入；程式用使用者自己的 Windows 帳號執行；拿到同一把 Key 的人都能觸發。標準輸入不是終端機時（被其他程式呼叫）不會詢問，直接不開啟，除非明確加 `--yes`。
- 重新 `add` 同一個名稱時，自訂的檢查會留著，但 `allow-run` 要重新指定（沒加 `--allow-run` 就取消）。
- 改了設定要重新啟動 `AiLocalSync run` 才生效。`run` 啟動時會列出哪些資料夾允許執行、有哪些檢查。
- 設定檔的相關欄位：資料夾的 `allowRun`、`checks`（`{ "名稱": { "command", "args": [], "cwd", "timeoutSeconds" } }`）；全域的 `allowHosts`、`checkTimeoutSeconds`（指令預設逾時，預設 300，範圍 5～1800）、`maxCheckOutputChars`（每項檢查回傳的輸出上限，預設 16000，範圍 2000～200000）、`browserPath`（頁面檢查用的瀏覽器，不填就自動找 Edge、再找 Chrome）、`pageAllowInternet`（頁面可不可以載入公開網際網路的資源，預設 `true`）。

### GET …/checks?root=

這個資料夾現在可以做哪些檢查。網頁可以用它決定要顯示哪些選項，也可以把 `commands[].name` 告訴模型。

```json
{
  "root": "myproj",
  "allowRun": true,
  "commands": [
    { "name": "build", "source": "custom", "command": "dotnet build -c Release", "cwd": "", "timeoutSeconds": 300, "available": true },
    { "name": "dotnet-build", "source": "builtin", "command": "dotnet build MyProj.sln --nologo", "cwd": "", "timeoutSeconds": 300, "available": true },
    { "name": "dotnet-test", "source": "builtin", "command": "dotnet test MyProj.sln --nologo", "cwd": "", "timeoutSeconds": 300, "available": true }
  ],
  "http": { "allowedHosts": ["localhost", "127.0.0.1", "[::1]", "192.168.1.20:5000"] },
  "page": { "available": true, "browser": "msedge.exe", "allowInternet": true },
  "limits": { "maxChecksPerRequest": 10, "maxOutputChars": 16000, "maxRequestSeconds": 900 }
}
```

- `allowRun: false` 時 `commands` 是空的（不透露使用者設定了什麼）。`http` 與 `page` 不受 `allowRun` 影響。
- `available: false` 表示那台電腦找不到執行檔（例如沒裝 Node.js）；照樣可以送出，結果會是沒有通過並說明找不到。
- 內建的檢查是每次查詢時依資料夾內容重新偵測的：模型剛寫了 `.csproj`，下一次查就會出現 `dotnet-build`。
- `page.available: false` 表示找不到瀏覽器，送 `page` 檢查會得到 501。

### POST …/check

```json
{
  "root": "myproj",
  "stopOnFailure": true,
  "checks": [
    { "type": "command", "name": "dotnet-build" },
    { "type": "http", "url": "http://localhost:5000/api/items", "expectStatus": 200, "expectContains": "\"items\"", "retrySeconds": 20 },
    { "type": "page", "path": "wwwroot/index.html", "waitSeconds": 3 }
  ]
}
```

- `checks` 依序執行，一次最多 10 項。`stopOnFailure`（預設 `true`）：有一項沒有通過，後面的就不執行（結果裡標 `skipped: true`）。
- **先全部檢查過才開始執行**：任何一項不被允許或格式不對（沒有 `allow-run`、沒有這個名稱、主機不在允許清單、檔案不存在…），整個請求回 4xx，什麼都不執行。
- 同一個資料夾同一時間只跑一組檢查；還在跑的時候再送會得到 503 `busy`。
- 這個請求會等到全部跑完才回應（指令可能要幾分鐘）。整個請求最多 15 分鐘，超過的部分標成逾時或沒有執行。**網頁中止請求（`AbortController`）時，閘道會通知工具把正在跑的指令或瀏覽器結束**，所以「停止」按鈕直接中止 fetch 就可以。

各種檢查的欄位：

| type | 欄位 |
|---|---|
| `command` | `name`（必填，不分大小寫） |
| `http` | `url`（必填）；`method`（`GET`、`HEAD`、`POST`、`PUT`、`PATCH`、`DELETE`，預設 `GET`）；`body`（字串，或 JSON 物件／陣列，最多 256 KB）；`contentType`（預設 `application/json; charset=utf-8`）；`headers`（物件，最多 20 個；不可以指定 `Host`、`Content-Length`、`Connection` 等）；`expectStatus`（沒填時 400 以上算失敗）；`expectContains`（回應內容要包含的文字，區分大小寫）；`timeoutSeconds`（預設 15，最多 120）；`retrySeconds`（連不上時每秒重試，最多 60；伺服器剛被重新啟動時用）；`name`（顯示用） |
| `page` | `path`（資料夾裡的 `.html`／`.htm`／`.xhtml`／`.svg`）或 `url`（擇一）；`waitSeconds`（載入完成後再等幾秒才收集結果，預設 3，最多 30）；`name`（顯示用） |

回應（HTTP 200；有沒有通過看 `passed`）：

```json
{
  "root": "myproj",
  "passed": false,
  "durationMs": 3310,
  "results": [
    {
      "type": "command", "name": "dotnet-build", "passed": false,
      "command": "dotnet build MyProj.sln --nologo",
      "exitCode": 1, "timedOut": false, "durationMs": 565,
      "output": "  正在判斷要還原的專案...\nProgram.cs(4,40): error CS1002: 必須是 ; [MyProj.csproj]\n\n建置失敗。\n    0 個警告\n    1 個錯誤",
      "outputTruncated": false,
      "message": "結束代碼 1"
    },
    { "type": "http", "name": "GET http://localhost:5000/api/items", "passed": false, "skipped": true, "message": "前面的檢查沒有通過，這一項沒有執行" },
    { "type": "page", "name": "page wwwroot/index.html", "passed": false, "skipped": true, "message": "前面的檢查沒有通過，這一項沒有執行" }
  ]
}
```

每一項都有 `type`、`name`、`passed`、`message`（一句話的結論，可以直接顯示）；有執行的還有 `durationMs`。其他欄位依種類：

**command**

- `command`：實際執行的指令（給人看的）。`exitCode`：結束代碼，逾時時是 `null`。`timedOut`：超過時間被中止。
- `output`：標準輸出，後面接 `[錯誤輸出 stderr]` 與錯誤輸出（有的話）。超過上限時保留開頭四分之一與**結尾四分之三**（錯誤通常在最後），中間標「…（中間省略 N 個字元）…」，`outputTruncated` 是 `true`。ANSI 色碼已去掉；資料夾的完整路徑換成相對路徑（`Program.cs(4,40)` 而不是 `C:\…\Program.cs(4,40)`），和模型自己寫的檔名對得起來。
- 通過的條件：結束代碼 0，而且沒有逾時。找不到執行檔時 `passed: false`、`message` 說明，沒有 `output`。

**http**

```json
{
  "type": "http", "name": "GET http://127.0.0.1:5000/health", "passed": false,
  "url": "http://127.0.0.1:5000/health", "method": "GET",
  "status": 200, "finalUrl": "http://127.0.0.1:5000/health", "redirects": 1,
  "contentType": "application/json; charset=utf-8", "bodyBytes": 73,
  "body": "{\"status\":\"ok\"}", "bodyTruncated": false,
  "message": "狀態碼是 200，預期 201", "durationMs": 2
}
```

- `body` 是回應**開頭**的內容（最多 4000 字元）；`expectContains` 則是對下載到的全部內容（最多 1 MB）比對。
- 連不上或逾時：`passed: false`，沒有 `status`，`message` 是「連線失敗：…」或「N 秒內沒有回應」。有重試時多一個 `attempts`。
- 轉址最多跟 5 次，每一站都要在允許清單內。要轉到清單外的主機時不跟過去：`passed: false`、`redirectBlocked` 是那個主機、`status` 是 3xx。`expectStatus` 指定 3xx 時不跟轉址，直接比對。
- 用 `localhost` 而伺服器只聽 IPv4 時，Windows 會先試 IPv6，大約多花 2 秒；用 `127.0.0.1` 比較快。

**page**

```json
{
  "type": "page", "name": "page broken.html", "passed": false, "target": "broken.html",
  "message": "1 個沒有被捕捉的例外；1 個請求失敗",
  "title": "壞掉的頁面",
  "exceptions": [
    { "message": "TypeError: Cannot read properties of null (reading 'length')\n    at broken.html:5:54", "url": "broken.html", "line": 5, "column": 54 }
  ],
  "consoleErrors": [ { "message": "手動記錄的錯誤 123", "url": "broken.html", "line": 9 } ],
  "failedRequests": [
    { "url": "js/not-here.js", "error": "net::ERR_FILE_NOT_FOUND", "resourceType": "Script" },
    { "url": "http://127.0.0.1:5000/api/x", "status": 404, "statusText": "Not Found", "resourceType": "Fetch" }
  ],
  "blockedRequests": [ { "url": "http://192.168.1.1/x.png", "reason": "這個主機是內部網路位址，而且不在允許清單…" } ],
  "dialogs": [ { "type": "alert", "message": "hi" } ],
  "consoleWarnings": 0,
  "bodyText": "頁面上看得到的文字（開頭 1500 個字）",
  "durationMs": 2714
}
```

- `exceptions`：沒有被捕捉的例外與 Promise rejection（行、欄從 1 起算）。`consoleErrors`：`console.error`、`console.assert` 失敗，以及瀏覽器自己記錄的錯誤（CORS、CSP…，有 `source`）。`failedRequests`：載入失敗（`error`）或狀態碼 400 以上（`status`）的請求。每一類最多 30 筆、每筆最多 1000 字。
- `blockedRequests`：被工具擋下的請求（見安全模型）。`dialogs`：頁面跳出的 `alert`／`confirm`／`prompt`，會自動按確定，不會卡住（只有出現過才有這個欄位）。`consoleWarnings` 只算數量。
- 通過的條件：頁面開得起來並載入完成，而且 `exceptions`、`consoleErrors`、`failedRequests`、`blockedRequests` 都是空的。
- 開資料夾裡的檔案時，`url` 與訊息裡的 `file:///…/資料夾/` 前綴會去掉，只剩相對路徑。
- `bodyText` 讓模型知道頁面實際顯示了什麼（例如還停在「載入中」）。`title` 與 `bodyText` 是頁面的內容，顯示時一樣要當成不可信任的文字（`textContent`）。
- **用 `file://` 開的頁面不能載入 ES module**（`<script type="module" src=…>`）：瀏覽器會擋下並回報 CORS 錯誤，這是瀏覽器本身的限制，使用者直接點兩下開檔案也一樣。這種頁面要經過伺服器，用 `url` 檢查。
- 只收集「開啟後幾秒內」自己發生的錯誤，不會點按鈕、填表單。
- 頁面檢查沒辦法替頁面帶 API Key 或登入狀態（瀏覽器是全新的設定檔）。用它開 AiLocal 自己的頁面時，因為檢查請求帶有 `X-AiLocalSync-Check` 標頭、不算本機（見安全模型），沒帶 Key 的 `/gateway/*` 請求會是 401 並列在 `failedRequests`；需要驗證的 API 請改用 `http` 檢查加 `headers`。

## 工具與閘道之間的訊息（WebSocket，JSON 文字）

1. 工具連上後送 `{"type":"hello","protocol":1,"deviceId","deviceName","version","folders":[{"name","writable","allowRun"}],"features":["check"],"limits":{"maxFileBytes","maxListEntries"}}`。
2. 閘道回 `{"type":"welcome","deviceId"}`。
3. 之後閘道送請求 `{"id","op":"list|read|write|checks|check","root", …}`（`check` 帶 `checks` 陣列與 `stopOnFailure`），工具回 `{"id","ok":true,"result":{…}}` 或 `{"id","ok":false,"code","error"}`。`result` 就是上面 REST 回應的內容，閘道原樣轉給網頁。
4. 網頁中止了還在等的 `check` 請求（或閘道等超過 16 分鐘）時，閘道送 `{"type":"cancel","id":<那個請求的 id>}`，工具把正在跑的檢查停掉；連線中斷時工具也會自己停掉。
5. 閘道用關閉原因告訴工具不必重連：`replaced`（同一台裝置從別處連線）、`too many devices`（同一把 Key 最多 8 台，全部最多 64 台）、`invalid hello`。

單則訊息上限 8 MB（兩邊都檢查）。

## 安全模型

**誰能用哪台裝置**

- 工具用哪一把 API Key 連上來，就只有帶**同一把 Key** 的請求看得到、用得到那台裝置。其他 Key 連裝置存不存在都查不出來（一律 404）。所以要讓不同的人互相隔離，就給每個人不同的 Key（`scripts/add-api-keys.ps1`）。
- 伺服器本機（loopback、免 Key）從閘道自己的網頁發出的請求可以看到所有裝置，因為能坐在伺服器前面的人本來就是管理者。
- 但**跨來源的本機請求不能免 Key**：閘道的 CORS 是全開的，伺服器上的瀏覽器開到任何別的網站時，那個網站都能對 `localhost:8686` 發請求。這個功能碰得到別人電腦上的檔案，所以判斷「是不是自己的網頁」時要求 `Host` 是 `localhost`／`127.0.0.1`／`::1`（擋 DNS rebinding），而且沒有 `Origin` 或 `Origin` 就是閘道本身；否則一定要帶有效的 Key，並且只看得到那把 Key 的裝置。設定了 `AllowLocalWithoutKey: false` 時，本機也只依 Key 判斷。
- 工具連線時帶了 Key 就必須是對的，伺服器本機也一樣（否則裝置會掛在 `local` 底下，用正確 Key 的網頁反而看不到）。
- 知道 Key 的人就能讀寫用同一把 Key 連上來的電腦所開放的資料夾。**Key 外流等於那些資料夾外流**，這一點要讓使用者知道。

**路徑**（`PathGuard`，全部在工具端檢查）

- 只接受相對路徑。拒絕：`..` 和 `.`、開頭是 `/` 或 `\`（絕對路徑、UNC、`\\?\`、`\\.\`）、冒號（磁碟代號 `C:`、NTFS 資料流 `file.txt:stream`）、萬用字元、控制字元、連續的斜線。
- 拒絕 Windows 裝置名稱（`CON`、`NUL`、`COM1`、`LPT1`… 加副檔名也算）、用空白或句點結尾的名稱（Windows 會自動去掉，`.git.` 會變成 `.git`）。
- 從資料夾根目錄一段一段往下確認：任何一段是符號連結或 junction（reparse point）就拒絕，不管它指向哪裡。列目錄時也不列出、不往下走。
- 每一段的名稱要和磁碟上的實際名稱一致，擋掉 8.3 短檔名（例如用 `GIT~1` 繞過 `.git`）。
- 最後再確認完整路徑仍然在資料夾底下。
- 寫入新檔時，路徑中已經存在的部分同樣要通過上面的檢查。
- 不能開放整個磁碟、Windows、Program Files 或整個使用者資料夾（`add` 與 `run` 時檢查）。

**內容**

- 一律略過（不列出、不能讀寫）：`.git`、`.svn`、`.hg`、`.vs`、`.idea`、`bin`、`obj`、`node_modules`、`__pycache__`、`.venv`、`.ssh`、`.aws`、`.gnupg`、`.azure`，以及設定檔 `exclude` 裡的名稱。擋 `.git` 不只是為了省空間：寫得進 `.git/hooks` 就等於能在那台電腦上執行程式。
- 機密檔：`.env`、`.env.*`、`*.pfx`、`*.p12`、`*.pem`、`*.key`、`*.ppk`、`*.kdbx`、`*.jks`、`*.keystore`、`*.snk`、`id_rsa` 等 SSH 金鑰、`.netrc`、`.npmrc`、`.pypirc`、`.git-credentials`、`secrets.json`、`appsettings.Production.json`、`API_KEY.txt`。
- 二進位檔：依副檔名（執行檔、壓縮檔、圖片、影音、Office、字型、資料庫…）不列出也不能讀寫；副檔名看不出來的，讀到 NUL 位元組就拒絕。
- 寫入只允許標明 `--write` 的資料夾。只能覆寫「讀得出來」的檔案：超過大小上限、二進位、不是 UTF-8 的既有檔案不會被蓋掉。
- 單檔上限（預設 1 MB）讀和寫都檢查；列目錄有數量與深度上限。
- 寫入是先寫暫存檔再換上去，失敗不會留下半個檔案。

**紀錄**

- 工具端：每個請求一行，包含被拒絕的與原因；寫入另外記下前後的大小與雜湊、備份檔位置。請求裡的文字寫進紀錄前會去掉控制字元。
- 閘道端（`logs/gateway-*.log`）：裝置連線與離線（`SYNC-CONNECT`、`SYNC-DISCONNECT`）、每一次寫入（`SYNC-WRITE`，記來源 IP、裝置、路徑與結果，不記內容）。

**檢查（指令、網址、頁面）**

原則和檔案一樣：能做什麼全部由工具端的設定決定並在工具端檢查，閘道只轉送與做 Key 隔離。

- **指令**
  - 預設關閉，每個資料夾要使用者本人在工具端 `allow-run`（看過警告、輸入 yes）才開啟。開啟之後就等於「拿得到這把 Key 的人可以在這台電腦執行程式」——因為建置與測試執行的是資料夾裡的程式碼，而資料夾可以由網頁寫入。網頁不能傳指令只是避免「隨手執行任何東西」，不是沙箱。
  - 可以執行的指令只有設定檔裡的（`check add`）與三個參數固定的內建檢查，網頁只能給名稱。
  - 啟動方式是「執行檔的完整路徑 + 參數陣列」，不經過 shell 組字串。只寫名稱的執行檔（`dotnet`、`npm`）只從 PATH 找，**不找資料夾本身**（資料夾裡被放了 `dotnet.cmd` 也不會被當成 `dotnet`）；PATH 裡的相對路徑項目略過。寫成相對路徑的（`scripts\test.cmd`）以資料夾為準，不能跑到資料夾外面。
  - 批次檔（`.cmd`、`.bat`，包含 `npm`）一定會經過 `cmd.exe`，參數含有 `" % ^ & | < > ! ( )` 時沒有可靠的跳脫方式，直接不執行。
  - 工作目錄是資料夾本身或設定的子資料夾（經過 `PathGuard`，不能在外面、不能經過符號連結）。
  - 逾時（預設 5 分鐘）、網頁中止、工具被關掉時，用 Windows Job Object 把整棵子程序樹結束；指令正常結束後還留著的子程序（編譯伺服器、測試啟動的程式）也一併結束。
  - 輸出在記憶體裡只留頭尾（上限的 4 倍位元組），回傳時再截到 `maxCheckOutputChars`。
  - 子程序的環境變數多設 `CI=true`（讓 `npm test` 之類不進入互動或監看模式）、`DOTNET_NOLOGO=1`、`DOTNET_CLI_TELEMETRY_OPTOUT=1`；標準輸入一開始就關閉。
- **網址**
  - 只能連允許清單裡的主機。預設只有這台電腦自己（`localhost`、`127.0.0.0/8`、`::1`，任意埠）；其他主機要使用者 `allow-host`（可以限定埠）。比對的是網址裡的主機名稱或 IP（`http://2130706433/` 這種寫法會先被正規化成 `127.0.0.1`），不接受帶帳號密碼的網址。目的是不讓網頁把這台電腦當成跳板去連內部網路的其他機器（路由器、NAS、雲端的 metadata 位址）。
  - 轉址不自動跟：每一站重新比對允許清單，清單外就停。
  - 不經過系統 Proxy。
  - **每個檢查請求都帶 `X-AiLocalSync-Check` 標頭**（網址檢查是 `http`；頁面檢查中，頁面發到允許清單內主機的請求是 `page`，頁面自己的程式改不掉）。AiLocal 閘道看到這個標頭就不把請求當成本機（`AuthGuard.IsTrulyLocal`）：工具跑在伺服器這台電腦上時，檢查請求的來源也是 127.0.0.1，不擋的話，拿得到任何一把 Key 的人就能經由檢查去按只限本機的服務開關、刪模型、看到所有人的裝置。使用者自己的服務如果也有「本機就免驗證」的設計，可以用同一個標頭分辨。
  - 本機的任意埠預設就能連，而且回應內容會回傳：使用者電腦上只聽 localhost、沒有驗證的服務（資料庫管理介面、其他開發中的服務）等於對「拿得到 Key 的人」開放讀取，也能對它們送 POST／DELETE。這是「提供網址就能自己檢查」的代價；不想要就不要執行這個工具，或用不同的 Key 把人隔開。
- **頁面**
  - 瀏覽器用獨立的暫存設定檔資料夾（`%TEMP%\ailocalsync-page-*`），沒有使用者的 Cookie、登入狀態與擴充功能；結束後瀏覽器程序與資料夾都清掉（先用 DevTools 請它關閉，再結束 Job，最後依瀏覽器自己回報的程序編號補殺）。
  - 頁面發出的每個請求都先攔下來（DevTools 的 `Fetch` 網域）：`file://` 只能是開放的資料夾裡面的檔案；`http(s)` 要在允許清單內，或是（`pageAllowInternet` 為 `true` 時）解析出來全部是公開網際網路位址的主機（讓頁面能載入 CDN 的函式庫）；內部網路位址不在允許清單就擋下，列在 `blockedRequests`。
  - 頁面裡的程式是 AI 寫的，但它在瀏覽器的沙箱裡執行，碰不到資料夾以外的檔案；這也是為什麼頁面檢查不需要 `allow-run`。
  - 已知的縫隙：判斷「是不是公開位址」和瀏覽器實際連線之間有時間差（DNS rebinding）；WebSocket 連線沒有經過攔截。兩者最多讓頁面對內部網路發出看不到回應的請求。要完全避免就把 `pageAllowInternet` 設成 `false`。
- **紀錄**：工具端每一項檢查一行（資料夾、種類、名稱、實際的指令或網址、結果、耗時），被拒絕與被取消的請求也記。網址只記到路徑，不記查詢字串。閘道端記 `SYNC-CHECK`（來源 IP、裝置、資料夾、檢查種類、HTTP 狀態）。

**已知的限制**

- 區網用 `http://` 時，Key 和檔案內容在網路上是明碼（和現有的網頁一樣），從外面連要走 VPN 或 HTTPS。`setup` 遇到非本機的 `http://` 會提醒。
- 檢查路徑和實際開檔之間有極短的空檔：能在那台電腦上建立符號連結的人（也就是已經能在那台電腦執行程式的人）理論上可以趁隙替換。遠端的網頁沒有辦法建立符號連結，所以不在這一版的防護範圍。
- 硬連結（hard link）看不出來：如果使用者自己在開放的資料夾裡放了指向外面檔案的硬連結，那個檔案等於也被開放。
- 排除清單是依名稱比對，不看 `.gitignore`。
- 沒有逐次確認：只要工具開著，同一把 Key 的網頁寫入就會直接生效（靠備份與紀錄事後追查）。要更保守可以不加 `--write`。

## 給網頁整合的提醒

- 流程：`GET devices` → 讓使用者選裝置與資料夾 → `list`（建議先不遞迴，點開資料夾再列下一層；或 `recursive=true&max=…` 一次拿）→ `file` 讀內容放進對話 → 模型改完用 `PUT file` 帶 `baseSha256` 寫回。
- 對話頁要寫回檔案時，建議先讓使用者看到差異並按確認；`writable: false` 的資料夾不要顯示寫回按鈕（硬寫會得到 403）。
- 給模型的檔案內容要算進上下文長度：單檔上限 1 MB 遠大於 16384 token 的上下文，網頁要自己截斷或提示。
- 錯誤直接顯示 `error` 的文字即可；要分流處理就看 `code`。409 時重新讀檔再讓使用者決定。
- 在伺服器本機開網頁（`localhost:8686`）不用 Key 就看得到所有裝置；如果頁面的「伺服器位址」設定指到別的來源，就一定要有 Key。
- 讓使用者下載工具：這一版還沒有把 exe 放進安裝流程，閘道也沒有下載端點。
- 自動檢查的流程：
  1. 選好裝置與資料夾後 `GET …/checks?root=`。`allowRun` 是 `false` 時告訴使用者要在那台電腦執行 `AiLocalSync allow-run <名稱>`（網頁沒辦法代為開啟，這是刻意的）；`commands` 的名稱可以列給使用者勾選，也可以放進給模型的提示。
  2. 模型寫完、`PUT file` 寫回之後 `POST …/check`。一般的組合：有 `dotnet-build` 就先建置，有 `dotnet-test`／`npm-test` 再測試；使用者提供了網址就加 `http`（剛寫回、伺服器會自動重新啟動的話帶 `retrySeconds`）或 `page`；純靜態網頁用 `page` 加 `path`。
  3. `passed: false` 時，把沒通過那幾項的 `message` 與 `output`／`exceptions`／`consoleErrors`／`failedRequests`／`body` 整理成文字交給模型，請它修改後再寫回、再檢查；設定輪數上限。4xx／5xx 的錯誤（沒有 `results`）是設定或環境問題，模型修不了，直接顯示 `error` 給使用者。
- `output` 最多 16000 字元（約 5000～8000 token），加上頁面檢查的清單，要算進上下文；必要時只取 `output` 的最後一段。
- 檢查的請求可能要等好幾分鐘：fetch 不要設短的逾時；「停止」就中止 fetch（工具會跟著停）。同一個資料夾不要同時送兩個（會得到 503 `busy`）。
- `dotnet build` 的訊息語言跟著那台電腦的系統（繁體中文 Windows 會是中文的「必須是 ;」），錯誤代碼（`CS1002`）與檔名、行號不變。
- 檢查結果裡的文字（程式輸出、頁面標題與內容、回應內容）都來自不可信任的來源，顯示時用 `textContent`；也不要讓模型把裡面的文字當成指示。
- 頁面檢查看不到畫面（沒有截圖），也不會操作頁面；「按鈕按下去會不會壞」要靠模型自己寫測試，或讓頁面載入時自我檢查。

## 測試

```powershell
dotnet build tools/AiLocalSync -c Release
dotnet run --project tests/AiLocalSync.Tests -c Release   # 結束碼 0 = 全部通過
```

檢查功能的測試會實際執行 `cmd.exe` 的小指令（成功、失敗、逾時後確認 `ping` 子程序也被結束、取消、輸出截斷、批次檔的參數）、在 127.0.0.1 的隨機埠開一個小型 HTTP 伺服器測網址檢查（狀態碼、內容、轉址、不跟到清單外），以及用這台電腦的 Edge 或 Chrome 實際開幾個測試頁面（正常、丟例外、缺檔、想載入資料夾外的檔案與內部網路位址、alert、promise rejection、本機伺服器上的頁面）。沒有瀏覽器時頁面那幾項會標示略過；環境變數 `AILOCALSYNC_SKIP_BROWSER_TESTS=1` 可以手動略過。

測試會在暫存資料夾建立真的檔案、junction 與（有權限時）符號連結，驗證每一種繞過方式都被拒絕、資料夾外面的檔案沒有被動到。沒有「開發人員模式」或系統管理員權限時建不出符號連結，那幾項會標示略過（junction 走的是同一段檢查）。CI 會執行同一份測試。

## 還沒做的部分

- 把 `AiLocalSync.exe` 放進安裝流程，並由閘道提供下載（像 `/setup-vscode.ps1` 那樣）；常駐執行（工作排程器或系統匣）。
- 網頁介面（選裝置、資料夾樹、寫回前的差異確認、自動檢查的迴圈）。
- 刪除、改名、搜尋檔案內容；依 `.gitignore` 排除。
- Big5 等其他編碼的讀寫。
- 寫入前在使用者電腦上跳出確認；每個資料夾各自的允許清單。
- 檢查功能沒做的：
  - 啟動並維持一個開發伺服器（`dotnet run`、`npm start` 這類不會結束的程式）。目前的指令檢查要自己結束，結束時子程序會被一起清掉；所以「有架伺服器」的情況是使用者自己先把伺服器開著（例如 `dotnet watch`），工具只負責對它發請求或開頁面。
  - 替 `file://` 開不了的頁面（用了 ES module）臨時開一個靜態檔案伺服器。
  - 頁面截圖、操作頁面（點按、輸入）、等待特定元素出現。
  - 把執行的程式關進沙箱（限制它能讀寫的範圍、禁止連網）。目前只有「使用者明確開啟」與「只能跑設定好的指令」兩道限制。
  - 檢查進行中的即時輸出（現在要等全部跑完才有結果）、先送出再查詢結果的非同步模式。
  - Python（`pytest`）等其他語言的內建檢查；可以用 `check add` 自訂。
  - 每個資料夾各自的網址允許清單（目前是整台裝置共用）；關掉網址檢查的開關。
  - macOS、Linux：工具用了 Windows 的 DPAPI 與 Job Object，瀏覽器也只找 Windows 的安裝位置。
- ROADMAP 原本規劃的同步功能：只傳變更的檔案、分塊續傳上傳大檔、影片的省頻寬模式、交給背景佇列分析。
- 裝置清單的即時更新（目前要重新查詢）。
