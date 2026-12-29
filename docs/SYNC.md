# 資料夾連線（AiLocalSync）

讓 AiLocal 的網頁讀寫**使用者自己電腦上指定的資料夾**。使用者下載並執行一個小程式 `AiLocalSync`，選好要開放哪些資料夾；網頁就能經由伺服器列出、讀取、寫入那些資料夾裡的文字檔。

這是 [ROADMAP](ROADMAP.md) 階段 2 第 5 項「同步工具」的第一版，目前只做「即時讀寫文字檔」。大檔續傳、影片素材等還沒做，見最後一節。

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
| `tools/AiLocalSync/SyncConfig.cs` | 設定檔、用 DPAPI 保護 API Key |
| `tools/AiLocalSync/Program.cs` | 指令列 |
| `src/LocalAiGateway/SyncEndpoints.cs` | 閘道端點、裝置清單（`SyncHub`）、呼叫者身分（`SyncCaller`） |
| `tests/AiLocalSync.Tests/` | 路徑檢查與檔案操作的測試（不用測試套件） |

## 工具的用法

建置成單一執行檔（需要 .NET 8 SDK；使用者電腦要有 .NET 8 Runtime，或把 `--self-contained` 改成 `true`）：

```powershell
dotnet publish tools/AiLocalSync -c Release -r win-x64 --self-contained false -p:PublishSingleFile=true -o dist/AiLocalSync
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

`root` 是資料夾的名稱（`add` 時取的），`path` 是相對於那個資料夾的路徑，用 `/` 分隔；空字串代表資料夾本身。查詢字串裡的中文要用 UTF-8 做 percent-encoding（瀏覽器的 `encodeURIComponent` 就是）。

### GET /gateway/sync/devices

```json
{
  "devices": [
    {
      "id": "6b4a5c10b84042ba95eec46ccc393cce",
      "name": "我的筆電",
      "owner": "key-1",
      "version": "0.1.0",
      "connectedAt": "2026-12-29T10:01:54.4845082Z",
      "folders": [
        { "name": "myproj", "writable": true },
        { "name": "docs", "writable": false }
      ],
      "limits": { "maxFileBytes": 1048576, "maxListEntries": 2000 }
    }
  ]
}
```

- `id` 是固定的（存在那台電腦的設定檔裡），重新連線後不變，網頁可以記住上次選的裝置。
- `owner`：`key-N` 是伺服器設定裡第 N 把 API Key，`local` 是在伺服器本機、沒帶 Key 連上來的工具。
- 不會回傳資料夾在那台電腦上的完整路徑（工具沒有送給閘道）。
- 裝置離線就不在清單裡。沒有推播，網頁要更新清單就重新呼叫。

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
| 400 | `bad_request` | 缺少欄位、路徑格式不對、把資料夾當檔案（或相反） |
| 401 | — | 沒有 Key 或 Key 錯誤 |
| 403 | `forbidden` | 路徑超出資料夾、在排除清單內、經過符號連結、唯讀資料夾不能寫；或是跨來源的本機請求沒帶 Key |
| 404 | `device_not_found` | 沒有這台裝置、已經離線，或不是這把 Key 的裝置（三種情況回應相同） |
| 404 | `not_found` | 沒有這個資料夾名稱、檔案或資料夾不存在 |
| 409 | `conflict` | `baseSha256` 不符、`createOnly` 但檔案已存在 |
| 413 | `too_large` | 檔案或內容超過單檔上限；請求超過 8 MB |
| 415 | `unsupported` | 二進位檔，或不是 UTF-8／UTF-16 的文字檔（例如 Big5） |
| 502 | `device_offline`、`io_error` | 裝置在處理途中斷線；那台電腦上的檔案操作失敗（例如檔案被其他程式鎖住） |
| 503 | `busy` | 同一台裝置同時有太多請求（32 個） |
| 504 | `timeout` | 裝置 30 秒內沒有回應 |

## 工具與閘道之間的訊息（WebSocket，JSON 文字）

1. 工具連上後送 `{"type":"hello","protocol":1,"deviceId","deviceName","version","folders":[{"name","writable"}],"limits":{"maxFileBytes","maxListEntries"}}`。
2. 閘道回 `{"type":"welcome","deviceId"}`。
3. 之後閘道送請求 `{"id","op":"list|read|write","root","path", …}`，工具回 `{"id","ok":true,"result":{…}}` 或 `{"id","ok":false,"code","error"}`。`result` 就是上面 REST 回應的內容，閘道原樣轉給網頁。
4. 閘道用關閉原因告訴工具不必重連：`replaced`（同一台裝置從別處連線）、`too many devices`（同一把 Key 最多 8 台，全部最多 64 台）、`invalid hello`。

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

## 測試

```powershell
dotnet build tools/AiLocalSync -c Release
dotnet run --project tests/AiLocalSync.Tests -c Release   # 結束碼 0 = 全部通過
```

測試會在暫存資料夾建立真的檔案、junction 與（有權限時）符號連結，驗證每一種繞過方式都被拒絕、資料夾外面的檔案沒有被動到。沒有「開發人員模式」或系統管理員權限時建不出符號連結，那幾項會標示略過（junction 走的是同一段檢查）。CI 會執行同一份測試。

## 還沒做的部分

- 把 `AiLocalSync.exe` 放進安裝流程，並由閘道提供下載（像 `/setup-vscode.ps1` 那樣）；常駐執行（工作排程器或系統匣）。
- 網頁介面（選裝置、資料夾樹、寫回前的差異確認）。
- 刪除、改名、搜尋檔案內容；依 `.gitignore` 排除。
- Big5 等其他編碼的讀寫。
- 寫入前在使用者電腦上跳出確認；每個資料夾各自的允許清單。
- ROADMAP 原本規劃的同步功能：只傳變更的檔案、分塊續傳上傳大檔、影片的省頻寬模式、交給背景佇列分析。
- 裝置清單的即時更新（目前要重新查詢）。
