# AiLocal — 給 Claude Code 的專案說明

Claude Code 每次開啟本專案都會自動讀這份檔案。內容是架構、慣例、測試方式，以及目前進度與下一步，換一台電腦也能接續工作。使用者以繁體中文溝通。

## 專案概要

Windows 一鍵安裝的本地 LLM 伺服器，給 .NET 與網頁前端開發使用：

- **Ollama** 免安裝版：`C:\AiLocal\ollama`，排程 `AiLocal-Ollama`，只聽 `127.0.0.1:11434`；參數在 `start-ollama.cmd`（上下文 16384、KV q8_0、最多同時載入 3 個模型）。
- **閘道** `src/LocalAiGateway`（.NET 8，Windows 服務 `LocalAiGateway`，`:8686`）：API Key 驗證（本機可免 Key）、錯誤次數鎖定、CORS、轉送 `/v1/*` 與 `/api/*` 到 Ollama、提供網頁、聯網搜尋、服務開關。
- **網頁** `wwwroot`：對話 `index.html`、旅遊剪輯 `travel.html`、統計分析 `stats.html`、VS Code 連線教學 `guide.html`、API 串接說明 `api-guide.html`；可以安裝成 App（`manifest.webmanifest`）。
- **安裝** `install.ps1`（`install.cmd` 以系統管理員執行）、`uninstall.ps1`、`scripts/setup-vscode.ps1`（VS Code 內建 Agent 的模型設定 `chatLanguageModels.json`，以及做自動補完的 Continue 設定；閘道也在 `/setup-vscode.ps1` 提供下載）。
- **免 UAC 更新正式服務** `scripts/update-server.ps1`（2026-12-29，使用者要求：遠端時也要能直接修正，並同意這兩種做法）：
  - `-WebOnly`：只改 `wwwroot` 時用。把有變動的檔案複製到 `C:\AiLocal\gateway\wwwroot`（使用者帳號可寫），不重啟服務，重新整理網頁就生效。
  - 不加參數：C# 有改時用。觸發排程工作 `AiLocal-UpdateGateway`（`install.ps1` 建立，以安裝者帳號、最高權限執行 `update-gateway.ps1`）：先建置到 `C:\AiLocal\.update-build`，成功才停服務、換檔、啟動、檢查 `/health`；進度在 `C:\AiLocal\update.log`，最後一行是 `RESULT: OK` 或 `RESULT: FAILED …`。只有安裝者登入時才能執行。
  - 模型、FFmpeg、防火牆、API Key、VS Code 設定仍然要使用者跑 `install.cmd`。更新完照樣要在 :8686 實測。
- **新增 API Key** `scripts/add-api-keys.cmd`（呼叫 `add-api-keys.ps1`，需要系統管理員）：在設定檔的 `Gateway.ApiKeys` 後面加幾組（預設 3，`-Count` 可改），保留原有的並重新啟動閘道；新的 Key 只顯示在視窗裡。Claude 讀不到設定檔，要使用者自己執行。
- **API Key 管理頁** `wwwroot/keys.html` + `keys.js`、`KeyEndpoints.cs`（2026-12-30，使用者要求：在伺服器本機直接產生、查看 Key，並記下給誰用）：對話頁側欄的「🔑 API Key 管理」只在本機出現。`/gateway/keys`（GET 列出含完整 Key、POST 產生、PUT `{n}` 改備註、DELETE `{n}` 停用）只接受 `IsTrulyLocal`、Host 是 localhost／loopback、而且 `Origin`／`Sec-Fetch-Site` 是本站的請求——CORS 對所有來源開放，不擋的話伺服器上的瀏覽器開到別的網站，那個網站就讀得到全部的 Key。閘道（SYSTEM）直接改 `appsettings.Production.json` 的 `Gateway.ApiKeys` 並換掉記憶體裡的陣列，立即生效、不用重啟；覆寫原檔而不是先寫暫存檔，設定檔的權限才不會變。備註在 `C:\AiLocal\gateway\api-key-notes.json`（以 Key 的 SHA-256 前 24 碼為索引，不含 Key）。停用是把那一格清成空字串：「第幾把 Key」是資料夾連線與運作狀態分辨使用者的依據，中途遞補會讓後面的人看到別人的裝置；`install.ps1`、`add-api-keys.ps1` 重寫設定檔時會濾掉空的（那時服務會重啟，裝置重新連線）。「最後使用」只存在記憶體。測試閘道實測：產生後立刻能用、停用後 401、其他區段保留、重啟後備註還在；帶 `X-Forwarded-For`、外站 `Origin`、別的 Host、`Sec-Fetch-Site: cross-site` 都回 403。
- **啟動專案與免安裝 Node.js**（2026-12-30，使用者要求：「完全不會寫程式的小白也可以輕鬆安裝跟使用」，不限制語言——Node.js、Python、.NET 都可以；C# 主要是分析既有程式用）：`tools/AiLocalSync/AppService.cs`（工具 0.5.0、桌面版 0.3.0，功能 `app`）。
  - `Runtimes`：實際執行 `--version` 偵測 Node.js、Python、.NET SDK（Windows 沒裝 Python 時 PATH 裡也有一個開 Microsoft Store 的 `python.exe`，所以不能只看檔案在不在）。都沒有時下載免安裝版 Node.js：從 `nodejs.org/dist/index.json` 挑最新的 LTS（22 以上，才有不用旗標的 `node:sqlite`），比對 `SHASUMS256.txt` 後解壓縮到 `%LOCALAPPDATA%\AiLocal\runtimes\node`，只接在這個程式自己的 PATH 最後面（不用系統管理員、不改系統設定，電腦本來有 Node.js 就用原本的）。測試用 `AILOCAL_RUNTIMES_DIR` 改位置。
  - `AppService`（op：`appInfo`、`appStart`、`appStop`、`runtimeInstall`；只有開放執行的資料夾能用）：怎麼啟動由 `DetectStart` 依資料夾內容決定，網頁不能指定指令——`package.json` 的 `start`（是「node 檔名」時直接執行 node，其餘走 `npm start`；有 dependencies 而沒有 `node_modules` 先 `npm install`）、`server.js`、`app.py`／`server.py`／`main.py`、ASP.NET Core 專案（`dotnet run`）。沒有 package.json 時不認 `app.js`、`index.js`（很可能是給瀏覽器的）。連接埠由資料夾路徑算出來（20000～39999，被佔用才換），用環境變數 `PORT`（.NET 是 `ASPNETCORE_URLS`）告訴程式，所以同一個專案的網址固定；程式沒照 `PORT` 時從輸出找它說的連接埠。執行中的專案記在 static 清單（桌面版換資料夾會重建連線），程式結束時由 Job Object 一起結束。
  - 閘道 `GET／POST /gateway/sync/devices/{id}/app`（`action`：start、stop、install-node；找不到執行環境回 424 `missing_runtime`）。
  - 代理模式：`agentPrompt` 接上 `chat-core.js` 的 `stackAdvice`（依那台電腦有的環境建議技術；不用外部套件與資料庫伺服器，資料庫用 SQLite，網頁放 `public`，伺服器聽 `PORT`；Node.js 低於 22.13 時改存 JSON 檔）。`session.check` 發現是有伺服器的專案時先啟動（改過程式就重新啟動），再對那個網址做網址檢查與頁面檢查；啟動失敗把輸出送回模型。這種專案不做沙箱頁面檢查（沙箱裡的 fetch 連不到 API）。沒有 Node.js 時 `syncStartApp` 會先下載再啟動，不另外問（桌面版選權限的說明裡有寫）。
  - 對話頁的資料夾列（`appControls`）：「▶ 啟動專案」、「🌐 開啟 localhost:埠」、「■ 停止」，不用經過 AI。網址是使用者那台電腦的 localhost，從別台電腦的瀏覽器點了開不起來。
  - 2026-12-30 在測試閘道實測（這台本來就沒有 Node.js 與 Python）：命令列工具下載 Node.js 26.15.1 約 5 秒、啟動手寫的 `server.js`（`node:sqlite`）0.4 秒、網址與頁面檢查通過、停止後連不上。桌面版加真的 qwen3.5:9b，空資料夾，只說「我完全不會寫程式，想要一個簡單的記帳網站…」：125 秒完成，中途兩次啟動失敗、兩次頁面有例外都自己修掉，最後檢查通過；實際新增兩筆、停止再啟動後資料還在、連接埠不變。模型產生的頁面用 `alert` 提示（headless 測試會卡住）而且把輸入直接接進 innerHTML，所以指引裡加了一句用 textContent。沒測：Python 與 .NET 的啟動、真的權限詢問視窗、公司網路擋 nodejs.org 的情況、從正式服務下載的新版執行檔。
  - **需要安裝套件的 Node.js 專案**（2026-12-30 晚上，使用者要求實測；工具 0.5.1、桌面版 0.3.1）：`dependencies` 或 `devDependencies` 有東西就先 `npm install`（沒有 start 指令、靠 `server.js` 啟動的也一樣）。裝成功後在 `node_modules/.ailocal-installed` 記下套件清單的雜湊，之後套件有變才重裝；`node_modules` 裡沒有任何「裝完了」的記號（上次裝到一半失敗）會重裝；使用者自己用 npm／yarn／pnpm 裝好的不動。安裝失敗時 `InstallFailureHint` 把常見原因換成一句話（要編譯的套件、連不到 npm、套件不存在）。這台沒有 Python 與 C++ 編譯工具，`better-sqlite3` 在 Node.js 26 沒有預編好的檔案就會裝失敗——新手的電腦也一樣，所以指引要模型改用 `node:sqlite`。
  - 指引（`stackAdvice`）原本寫「不要 express」，實測使用者明講「請用 express」模型也不用；改成「使用者點名套件就照用，沒點名才只用內建功能」。
  - **要編譯的語言只用來查閱既有程式，新專案用不用編譯的**（2026-12-31，使用者決定：「編譯相關的程式都以查閱邏輯為主，其它不用編譯的才使用到新開發專案上面」）：`stackAdvice` 的新專案只選 Node.js 或 Python（那台電腦只有 .NET SDK 時也是下載 Node.js），不再列 .NET 的做法；使用者指定用 C# 這類語言開新專案時，模型先不建檔、回覆建議並問一次，堅持才照做。資料夾裡有編譯式專案檔（`.sln`、`.csproj`、`pom.xml`、`go.mod`、`Cargo.toml`、`CMakeLists.txt`…）時，`agentPrompt` 改放 `compiledProjectNote`（不放 `stackAdvice`）：以讀程式、說明邏輯為主，使用者沒明講不改檔，明講才改並照樣檢查。工具端的 `DetectStart` 沒動，既有的 ASP.NET Core 專案仍然可以啟動。直接對 qwen3.5:9b 實測四種情況：問邏輯只讀檔、明講要改才 `edit_file`、只有 .NET 的電腦做記帳網站寫的是 `server.js`、「請用 C# 做…」先回覆建議（第一版的句子寫「先說明…堅持才照做」模型直接說要建 C# 專案，改成「這一次先不要建立任何檔案，只回覆一段話」才照做）。沒在桌面版裡整個流程跑過。
  - 頁面檢查不把瀏覽器自己要的 `/favicon.ico` 404 當成問題（`PageChecker.IsBrowserFavicon`；原本每個沒放圖示的網站都被判未通過）。
  - 伺服器印出的錯誤會送回模型：`appInfo` 在執行中多回 `stderr`，`agent.js` 檢查完用 `serverErrorNote` 看裡面有沒有例外或 Traceback，有就算檢查沒過（同一份只報一次）。起因：模型寫的 express 少了 `express.json()`，送出留言回 500，但頁面載入正常所以檢查通過，使用者回報後模型再檢查一次還是說沒問題。
  - 實測（測試閘道、命令列工具）：express 3 秒裝好並啟動；vite（只有 devDependencies、`npm start`、不照 PORT）從輸出找到 5173，停止時連同 npm 底下的 node 一起結束；之後加套件會重裝；不存在的套件與要編譯的套件都回看得懂的說明。桌面版加真的 qwen3.5:9b「請用 express 做留言板」：第一次模型加了 better-sqlite3 → 安裝失敗 → 它自己改成 node:sqlite → 通過（49～59 秒）；送出留言、停止再啟動後資料還在。沒測：很大的專案（安裝上限 5 分鐘）、yarn／pnpm 的專案、需要先 build 的框架（Next.js 等）。
- **專案開發模式** `scripts/new-project.ps1`：在使用者的電腦建立專案骨架與 AI 開發檔案（`AGENTS.md`、`docs/需求｜規格｜任務.md`、VS Code 自訂 Agent「專案開發」），類型 console、service、winforms、node、html。
- **模型目錄** `models.json`：`role`（main、autocomplete、embed、coder-max、general、reasoning、coder）決定網頁、旅遊剪輯、統計分析與 VS Code 的預設模型；`minRamGB` 讓安裝程式略過記憶體不夠的模型；`retired` 是被取代的舊模型（只提示 `ollama rm`，不自動刪）；`agentVariants` 是安裝時用 Modelfile 建立的大上下文版本（`-agent`，給 VS Code Agent 與專案開發）；Ollama 低於 `minOllamaVersion` 時安裝程式會自動更新。

## 主要檔案

| 路徑 | 內容 |
|---|---|
| `src/LocalAiGateway/Program.cs` | 啟動、驗證（`AuthGuard`）、轉送 Ollama、靜態檔（`Cache-Control: no-cache`）、聯網搜尋（`WebTools`）、服務開關（`PowerControl`）、`/setup-vscode.ps1` |
| `CatalogEndpoints.cs`、`OllamaApi.cs` | `/gateway/catalog`（models.json）、`/gateway/models`（已安裝模型與 capabilities）；呼叫 Ollama 的共用程式 |
| `Travel/TravelEndpoints.cs` | `/gateway/travel/*` API；素材與成品經 `/travel-media/*`（HMAC token） |
| `Travel/TravelStore.cs`、`TravelJobs.cs` | 專案存成 JSON；分析、腳本、輸出在背景工作執行（可取消） |
| `Travel/TravelService.*.cs` | Media（上傳、ffprobe、縮圖、EXIF）、Analyze（看圖模型評分）、Plan（AI 或依分數排腳本）、Render（FFmpeg 輸出） |
| `Travel/FfmpegTools.cs`、`ExifReader.cs` | 執行 FFmpeg、偵測 NVENC、讀取照片拍攝時間與方向 |
| `wwwroot/common.js` | 頁面共用模組：設定、API、`streamChat`（原生 `/api/chat`，可控制 `think`、可帶 `tools`）、模型挑選、導覽列與「安裝 App」按鈕 |
| `wwwroot/app.js` | 對話頁：圖片附件、思考切換、聯網搜尋的工具呼叫迴圈、服務開關 |
| `wwwroot/chat-core.js` | 對話頁的純函式（無 DOM）：取出回答裡的程式碼區塊與檔名、打包 zip、估算 token、修剪太長的對話；測試是 `tests/chat-core.test.mjs` |
| `wwwroot/stats-core.js` | 統計引擎（純函式、無 DOM）：表格解析、統計、自動摘要、給 AI 的提示 |
| `wwwroot/stats-api.js`、`StatsEndpoints.cs` | API 的統計分析模式 `POST /gateway/stats/analyze`：閘道用 Jint 在伺服器端執行 `stats-api.js`（它呼叫 `stats-core.js`），再請模型寫報告 |
| `tests/stats-core.test.mjs`、`tests/stats-api.test.mjs` | 統計引擎與統計 API 的單元測試（不需套件） |
| `scripts/setup-vscode.ps1` | 依伺服器 `/api/show` 的 capabilities 與 num_ctx 寫入 VS Code Custom Endpoint（AiLocal 群組）與 Continue 設定 |
| `scripts/new-project.ps1` | 專案開發模式的專案產生器；`AGENTS.md` 與 `project-dev.agent.md` 的提示詞在這個檔案裡 |
| `src/LocalAiGateway/SyncEndpoints.cs` | 資料夾連線：`/gateway/sync/*`，把網頁的讀寫請求轉給使用者電腦上的 AiLocalSync（WebSocket）；裝置依 API Key 隔離 |
| `tools/AiLocalSync`、`tests/AiLocalSync.Tests` | 在使用者電腦執行的工具（開放指定資料夾給網頁讀寫）與它的測試；路徑檢查在 `PathGuard.cs`，檢查功能在 `CheckService.cs`（`CommandRunner.cs` 執行指令、`HttpChecker.cs` 對網址發請求、`PageChecker.cs` 用 headless Edge／Chrome 開頁面）。說明見 `docs/SYNC.md` |
| `ActivityEndpoints.cs` | 運作狀態 `GET /gateway/activity`：`ActivityTracker` 記下經過閘道的模型請求（`Proxy` 與 `OllamaApi.ChatAsync`），`GpuMonitor` 用 nvidia-smi 讀顯示卡（快取 2 秒），加上 Ollama `/api/ps` 的已載入模型 |
| `wwwroot/sync.html`、`sync.js`、`scripts/publish-sync-tool.ps1` | 「🔗 連接我的電腦」頁（對話頁側欄）。使用者要求「最簡單的操作」（2026-12-29）：填 Key → 網頁先向伺服器確認 Key → 下載已經帶好設定的 `AiLocalSync.exe` → 按兩下 → 把資料夾拖進視窗。做法是網頁把 `#AILOCALSYNC-SETUP#＜base64 JSON＞#END#`（伺服器位址、Key）接在執行檔後面，程式不加參數執行時走 `Guided.cs` 的引導流程：讀出設定（Key 改存 DPAPI）、問資料夾、把不含 Key 的副本裝到 `%LOCALAPPDATA%\AiLocalSync` 並建立桌面捷徑。執行檔是內含 .NET 執行階段的單一檔案（約 35 MB，使用者不用裝任何東西；沒有簽章，SmartScreen 會警告）。PowerShell 指令的做法收在頁面的「進階」。下載檔 `wwwroot\downloads\AiLocalSync.exe`（加 `AiLocalSync.json`：版本、大小、SHA256）不在 repo 裡，由 `publish-sync-tool.ps1` 建置；`install.ps1`、`update-gateway.ps1` 會呼叫它，`update-server.ps1 -WebOnly` 在下載檔不存在或工具原始碼比較新時也會重建。工具的 CLI 有改要同步更新這一頁 |
| `wwwroot/sync-folder.js` | 對話頁連到 AiLocalSync：列出裝置開放的資料夾、讀寫檔案、執行檢查（`/gateway/sync/*`） |
| `tools/AiLocalDesktop`、`wwwroot/desktop.html`、`desktop.js` | 桌面版（WinForms + WebView2，`AiLocalDesktop.exe`）：視窗裡開伺服器的網頁，背景用和 AiLocalSync 相同的連線（直接編入 `tools/AiLocalSync` 的原始檔，`SyncHost.cs` 是共用的建立程式）開放使用者選的資料夾。見下面「桌面版與代理模式」 |
| `wwwroot/agent.js` | 代理模式：給模型的檔案工具（`list_files`、`read_file`、`search_text`、`edit_file`、`write_file`、`run_checks`）與檢查；純函式在 `chat-core.js`（`resolveToolPath`、`applyEdit`、`textToolCall`、`trimToolResults`…，有單元測試） |
| `docs/ROADMAP.md` | 接下來的功能規劃與順序（階段 0～5、專案開發模式）、伺服器硬體與模型分工 |

## 開發慣例

- 介面文字與文件用繁體中文。
- 這個 repo 是公開的：伺服器 IP、API Key、帳密、token 一律不寫進檔案或 commit（伺服器的位址記在 Claude 的本機記憶，不在這裡）。
- 前端用原生 ES module，不用框架、不加全域變數；使用者資料用 `textContent` 或 `escapeHtml`，Markdown 一律經 DOMPurify。圖表是自繪 SVG：有鍵盤操作與表格檢視，配色在 `style.css` 的 `--chart-*`（淺色、深色各一組）。
- `.ps1` 必須是 **UTF-8 含 BOM**，而且要能在 Windows PowerShell 5.1 執行；`.cmd`、`.ps1` 由 `.gitattributes` 在 checkout 時轉成 CRLF。
- 統計數字一律由 `stats-core.js` 計算，AI 只負責解讀與撰寫報告。改了統計引擎就跑單元測試。
- 旅遊剪輯的成品畫質（`TravelSettings.Quality`，2026-12-30 使用者要求預設每分鐘約 60 MB）：`standard`（預設，影片上限 7.8 Mbps）、`small`（3.8 Mbps，約 30 MB/分）、`high`（固定畫質不限流量，原本的做法）。上限只套在成品那一次編碼：交叉溶接是串接那一步；直接切換／黑場淡入淡出原本是各段直接接起來，有上限時改成整支再編一次——只對各段分別設上限壓不住（每段幾秒，實測還是 74 MB/分）。用高雜訊的測試影片實測（NVENC）：一般 57～61、小檔案 28、高畫質 109～143 MB/分。
- 旅遊剪輯的 FFmpeg 參數在 `TravelService.Render.cs`：有 NVIDIA 時用 `h264_nvenc`（驅動 610 以上），失敗自動改用 `libx264`。FFmpeg 9.x 已移除 `-filter_complex_script`，濾鏡字串直接放在 `-filter_complex`。
- 提示詞：看畫面在 `TravelService.Analyze.cs`、剪輯腳本在 `TravelService.Plan.cs`、統計報告是 `stats-core.js` 的 `REPORT_SYSTEM_PROMPT`、聯網搜尋是 `app.js` 的 `webPrompt()`。
- 伺服器設定在 `C:\AiLocal\gateway\appsettings.Production.json`（`Gateway`、`Travel` 區段）；安裝程式會合併並保留既有內容（包含多組 API Key）。

## 閘道的附加功能

**聯網搜尋**（對話頁的「🌐 聯網搜尋」；使用者要求由伺服器自己抓，不用第三方 API）

- `POST /gateway/web/search`（抓 DuckDuckGo HTML 結果頁，不是正式 API，日後可能失效）、`POST /gateway/web/fetch`（下載網頁轉純文字，優先取 `<main>/<article>`）。
- `web` HttpClient 的 ConnectCallback 會擋內部網路位址（SSRF 防護）。
- **搜尋被限制時的處理**（`WebSearch.cs`，2026-12-31，使用者回報「搜尋 3 次就被限制」）：DuckDuckGo 對這台伺服器的位址很嚴，實測連續查兩三次就回 202 的驗證頁，被擋的期間再去查只會擋更久（每 20 秒試一次，5 分鐘後還擋著），`html` 與 `lite` 兩個網址一起擋。做法：同樣的關鍵字 15 分鐘內用快取；兩次查詢至少隔 3 秒（全部使用者共用一個閘門，排隊超過 12 秒就走備援）；被擋後停用 5 分鐘（連續被擋加倍，最多 30 分鐘），期間完全不碰它；被擋、連不上或沒有結果時改用備援——Bing 新聞的 RSS（`/news/search?format=rss`，有摘要，連結的 `url=` 參數是原文、讀得到）、維基百科的搜尋 API（要用說得出自己是誰的 User-Agent，冒充瀏覽器會 429；查之前先拿掉「是什麼」這類問句的字）、Google 新聞的 RSS（只有標題、來源、日期；連結是要 JavaScript 的轉址頁，`web/fetch` 遇到 `news.google.com` 先用 `ResolveGoogleNewsAsync` 換成原文網址再讀——從轉址頁讀出 `data-n-a-sg`、`data-n-a-ts`，向它的 `batchexecute` 問網址，和那一頁自己的腳本做的事一樣；不是公開文件裡的介面，格式改了會回「沒辦法換成原文網址」）。排序：Bing 新聞、Google 新聞（同一則不重複），兩邊加起來不到 4 則才拿掉後面的關鍵字再查 Bing 新聞；前四則新聞後面接最多兩筆維基百科，而且只留條目名稱和關鍵字互相包含、或摘要裡有第一個關鍵字的（百科是全文搜尋，「小宇宋念宇 2026 跨年…」會找到不相干的人）。實測被擋後靜置 12 分鐘再查還是擋著，所以那天實際上都走備援。回應多了 `engine`、`cached`、`note`；有 `note` 時 `app.js` 把它放在工具結果最前面並在步驟上標「備援來源」，搜尋失敗的工具結果會叫模型不要馬上換關鍵字重試。用到備援時 `app.js` 的 `doSearch(query, true)` 會順便讀前兩則的內文附在工具結果後面（每則 5000 字）：使用者實測回報「還是不行」——qwen3.5:9b 拿到只有標題的結果，去讀了一個當時讀不到的 Google 新聞連結就放棄；改成連結讀得到之後，它又常常不讀原文、憑標題或記憶回答（把小宇說成 5566 的成員）。自動讀之後同一題答出台南與屏東里港兩場，和新聞原文一致。試過不能當備援的：Bing（中文關鍵字常回不相關的結果，用真的瀏覽器查也一樣）、Brave（429）、Mojeek（403）、Startpage（要先算驗證）、Yahoo（500）、Google（要 JavaScript）。備援只有新聞與百科，查不到一般網頁（技術文件、官方網站），使用者也說「感覺很不可靠」；要穩定只能用有金鑰的正式搜尋 API（2026-12-31 查到：Tavily 每月 1,000 次免費、不用信用卡；Brave 改成每月 5 美元額度、要綁卡；Google Custom Search JSON API 2027-01-01 停止）。使用者決定不用任何搜尋 API（2026-12-31），維持現在的做法。使用者另外提議「開 Google 操作瀏覽器去查」，也試了、沒有採用：在登入的工作階段手動啟動 headless Edge 查 Google 是正常的（結果連結是 `google.com/goto?url=<加密>`，對它發請求會 302 到原文），但由閘道程式啟動同樣參數的瀏覽器，第一次查就被導到 `/sorry` 的人工驗證頁（換了連線方式也一樣）；要過就得去調整瀏覽器躲 Google 的機器人偵測，這個不做，而且正式服務是 SYSTEM 帳號，只會更容易被擋。那段程式沒有留在 repo。替代做法：搜尋失敗或用備援時，步驟旁邊有「🔎 自己用 Google 查」連結（使用者自己的瀏覽器），找到網址貼回對話，模型用 `web_fetch` 讀（讀網頁不受搜尋限制影響）。測試時注意：每啟動一次測試閘道，第一次搜尋就會碰 DuckDuckGo 一次。
- `app.js` 用原生 `/api/chat` 的 `tools` 跑工具呼叫迴圈（最多 4 輪），工具結果以 `{role:'tool', tool_name, content}` 回給模型。
- 四種後備：模型把工具呼叫寫成內文 JSON 時另外解析（`TEXT_TOOL_CALL`）；模型沒有 `tools` 能力、或 Ollama 回 400「does not support tools」時改走「先搜尋、讀前兩個網頁再回答」；模型沒查就回「無法上網」（`WEB_REFUSAL`）也改走這個流程；問題本身是會變動的事（最新版本、今天天氣、近期新聞，`WEB_FRESH`）而模型沒查就回答，同樣改走這個流程。
- qwen3.5:9b 單獨測試會呼叫工具，但套上「.NET 專家」角色後，問 .NET／Node.js 最新版本甚至今天天氣都會直接編答案（2026-12-24 實測 7 題對 4 題；改提示詞後 5 題，所以才加 `WEB_FRESH`）。要調整時先直接對 Ollama `/api/chat` 送同一組 system prompt 與 `tools`，看有沒有回 `tool_calls`。

**APP 模式（可安裝的網頁 App）**

- `wwwroot/manifest.webmanifest` 加上 `icons/`（192、512、maskable 512、apple-touch-icon 180；用 headless Edge 把 favicon 的 SVG 截圖成 PNG，改圖示要四張一起重做），四個頁面的 `<head>` 都有 manifest、apple-touch-icon 與 theme-color。
- `common.js` 的 `setupInstall()` 在導覽列右邊加「📲 安裝 App」：有 `beforeinstallprompt`（只有 HTTPS 或 localhost 才會觸發）就直接跳安裝視窗，否則用 `installGuide()` 顯示該瀏覽器的手動步驟；已經以 App 開啟（`display-mode: standalone`）時不顯示按鈕。
- 沒有 service worker：功能都需要連到伺服器，而且區網是 HTTP，註冊不了。所以區網網址不會出現瀏覽器自己的安裝提示，只能手動「加入主畫面」。
- 手機寬度（720px 以下）對話頁的側欄是抽屜（`app.js` 的 `setSidebar`）：預設收合，選對話、點內容區或按 Esc 會收起來；輸入框字級固定 16px，避免 iOS 自動放大。

**對話頁：長對話與程式碼下載**（2026-12-29，起因是使用者回報「回答的程式碼會中斷」）

- 原因是上下文寫滿：對話頁每次都送出整段對話，`ollama.log` 裡 `new prompt ... task.n_tokens` 已到 6.4 萬（64K 的 `-agent` 模型），回答只剩幾百 token 的空間就被截斷（`truncated = 1`）。以後有人回報「回答中斷」先查這兩行。
- `sendMessage` 用 `fitHistory` 修剪：預算是上下文減掉留給回答的空間（`replyReserve`，上下文的四成，3000～12000），超過時一次降到預算的六成（`chat.skip` 記住起點，之後幾輪開頭不變，Ollama 的前文快取才用得上）。上下文長度取自 `/api/ps` 的 `context_length`，模型還沒載入時用模型目錄的 `agentVariants` 或預設 16384。
- token 估算用模型回報的 `prompt_eval_count` 校正（`chat.scale`）；實測它是整段提示的長度，命中快取時也一樣。qwen3.5:9b 實測中文每字 0.60 token、程式碼 4.2 字元、英文 5.1 字元一個 token。
- 回答的 `done_reason` 是 `length` 時顯示截斷提示與「▶ 繼續」（送出 `CONTINUE_TEXT`）。
- **上下文依模型固定加大、不夠就加大重跑、放滿就濃縮**（2026-12-30，使用者要求「不中斷模型思考才是第一要素」）：
  - `models.json` 的 `chatNumCtx`（對話頁與統計頁每次請求帶的 `options.num_ctx`）與 `chatMaxNumCtx`（最多加大到多少；`-agent` 版本是 `agentVariants` 的 `maxNumCtx`）。數字是在這張顯示卡上量的：9b 64K 6.4 GB、128K 7.8 GB 都整個放得進去；gemma4 64K 7.0 GB；gpt-oss:20b 與 35b 本來就放不下，開大後速度差不多（68、54 tok/s）；deepseek-r1:14b 開到 32K 會掉出顯示卡、速度減半，所以不設。大家都帶同一個數字，Ollama 才不會輪流重載；9b 的 64K 和 `9b-agent` 共用同一份載入。
  - 回答被截斷（`done_reason: length`）時不顯示「▶ 繼續」，而是把上下文加倍、整則重新產生（`GrowContext`，最多 `MAX_GROW` 3 次，記在 `chat.ctx[模型]`）；已經是上限時才自動接續（`MAX_AUTO_CONTINUE` 2 次），再不行才顯示「▶ 繼續」。開「思考」時留給回答的空間是六成（`replyReserve(ctx, think)`）。單一則訊息就超過上限時送出前先問。
  - 上下文已經是上限、用量超過八成時，把較早的訊息濃縮成摘要（`compactCut`、`summaryChunks`、`SUMMARY_SYSTEM_PROMPT`；存在 `chat.summary`、`chat.summaryUpTo`），之後送出的是「摘要 + 之後的訊息」，畫面上的對話不變。使用者原本提的是「濃縮後自動開新對話」，改成留在同一個對話，效果相同而且看得到原文。一次放不下要分批接著前一份摘要整理：第一版只留後段，實測使用者一開始交代的代號與日期不見了，模型就自己編。
  - 模型目錄 `/gateway/catalog` 要回 `Cache-Control: no-cache`，網頁讀的時候也加時間參數：沒有快取標頭時瀏覽器會沿用舊的目錄，新欄位讀不到（實測遇到）。
  - 伺服器端的呼叫（統計 API、旅遊剪輯的 `OllamaApi.ChatAsync`）用 `CatalogNumCtx`；外部程式走 `/v1` 的不會帶，仍是 16K。
  - 2026-12-30 實測（測試閘道把 9b 設成 4K／上限 16K）：長文在 4K 截斷 → 自動加大到 8K 重新產生、回答完整；12 則長對話濃縮後仍答得出最前面交代的三件事。沒測：加大到上限後的自動接續、代理模式裡的截斷、手機。
- 回答下方的「⬇ 下載程式碼」：一個檔案直接下載，多個打包成 zip（自己寫的不壓縮 zip，不用函式庫）；最後一則回答另有「整個對話的程式碼」，同檔名取最後一次的版本。檔名從圍欄資訊、區塊前一行或第一行註解找；追問時模型常只貼程式碼不寫檔名，`inferNames` 會依提問提到的檔名或唯一同副檔名的已知檔案推斷，其餘叫 `code-N.副檔名`；沒有檔名的指令與輸出區塊（bash、text…）不算檔案。

**對話頁：附加資料夾與寫回**（`wwwroot/folder.js`，2026-12-29）

- 「📁 附加資料夾」：選資料夾後列出可附加的文字檔讓使用者勾選（顯示估計 token 與模型放得下的量），另外可附上整個資料夾的路徑清單。篩選規則在 `chat-core.js`（`folderSkipReason`、`IGNORED_DIRS`：略過 bin、obj、node_modules、.git、二進位檔、lock 檔、超過 512KB 的檔案）。
- 兩種讀法：Chrome／Edge 在 https 或 localhost 用 `showDirectoryPicker`（拿到資料夾控制代碼）；其他情況（區網 http、Firefox、Safari）用 `<input webkitdirectory>`，只能讀。
- 「💾 寫回」只在拿得到控制代碼時出現：回答裡檔名明確（含 `inferNames` 推斷的）而且沒被截斷的檔案，先列出新增或覆寫讓使用者確認，才用 `createWritable` 寫入。控制代碼只存在這次開啟的頁面（`state.folder`），重新整理後要再附加一次。
- 測試方法：headless Edge 裡把 `window.showDirectoryPicker` 換成回傳 OPFS（`navigator.storage.getDirectory()`）的資料夾，就能不經過選擇視窗實測讀寫。
- 第三種做法（使用者下載程式開放資料夾，其他電腦也能寫回）另外開發中，見 `docs/` 與 ROADMAP 階段 2 的 AiLocalSync。

**對話頁：自主模式**（2026-12-29，使用者要求「能自主開發並檢查」；`app.js` 的 `autoStep`、`folder.js`、`chat-core.js`）

- 附加資料夾且拿得到控制代碼（伺服器本機的 Chrome／Edge）後出現「🤖 自主模式」。開啟後每則回答結束：不經確認把檔案寫回（覆寫前備份到資料夾裡的 `.ailocal-backup/<時間>/`）→ 開啟 `index.html` 與這次改的 HTML 檢查 → 有問題就把錯誤清單自動送給模型修，最多 `MAX_AUTO_ROUNDS`（5）輪。
- 檢查方式：`buildCheckPage` 把頁面做成單一文件（樣式、腳本內嵌，ES 模組連同 import 包成 `data:` 網址並加 `sourceURL`），放進 `sandbox="allow-scripts"` 的隱藏 iframe（沒有 allow-same-origin，實測讀不到本站的 localStorage 與 parent），最前面注入的腳本收集 `error`、`unhandledrejection`、`console.error`、載入失敗，用 `postMessage` 回報。
- 「通過條件」欄位（`unmetExpectations`）：頁面上必須出現、或加 `!` 不可以出現的文字。**一定要提醒使用者填**：2026-12-29 實測，沒有條件時 qwen3.5:9b 把壞掉的 `app.js` 整個換成一個無關的 export，頁面不再報錯就被判定通過，功能其實沒了；填了 `!--` 之後同一題兩個錯誤都修對。
- **接上 AiLocalSync**（2026-12-29，`sync-folder.js`）：「📁 附加資料夾」發現有裝置連線時先問來源（瀏覽器選擇，或某台電腦開放的資料夾）。選 AiLocalSync 的資料夾時，任何電腦、任何瀏覽器都能寫回；自主模式除了沙箱頁面檢查，還會請工具執行 `planSyncChecks` 排出的檢查：開放執行（`--allow-run`）的資料夾跑建置→測試→其他指令，填了「檢查網址」就再對那個網址發請求並用那台電腦的瀏覽器開啟。閘道沒有 `/gateway/sync/*`（舊版回 404）或沒有裝置時，直接走瀏覽器選擇，和以前一樣。
- 寫回時的檔名整理（都是 qwen3.5:9b 實測遇到的）：模型在檔名前多寫一層不存在的資料夾（把資料夾名稱當子資料夾，`Calc/Program.cs`）時對回已有的檔案（`alignToFolder`）；同一則回答把同一個檔案貼兩次時寫回最後一份，不另存 `檔名-2`（`dupOf`）；請模型修正的訊息會列出這一輪新增與覆寫了哪些檔案，因為模型亂取檔名（`Calc_Program.cs`）多出來的檔案會讓建置一直失敗而它自己不知道。
- 2026-12-29 在測試閘道實測（真的 qwen3.5:9b、C# 主控台專案）：附加 → 改功能 → 寫回 → `dotnet-build` 通過；建置失敗時錯誤訊息會送回模型。網址檢查測了 200、404、連不上與中止。沒測：`dotnet-test`、`npm-test`、從另一台電腦連線、正式服務（閘道還沒更新）。
- 2026-12-29 晚上安裝後在 :8686 全功能實測通過（頁面、API、對話、聯網搜尋、統計、旅遊剪輯 NVENC、服務開關、兩種自主模式、免 UAC 更新 8 秒完成）。下載頁的指令用 PowerShell 5.1 照著跑過（下載、setup、add、run、裝置出現在清單）；`--allow-run` 的確認不接受管線輸入，一定要在終端機輸入 yes 或加 `--yes`。
- 引導流程的測試方式：`AILOCALSYNC_GUIDED=1` 讓導向的輸入也走引導流程，`AILOCALSYNC_INSTALL_DIR`、`AILOCALSYNC_DESKTOP_DIR`、`AILOCALSYNC_CONFIG` 把安裝位置、捷徑與設定檔改到暫存資料夾（不設的話會動到真正的桌面）。2026-12-29 實測：PATH 裡沒有 dotnet 也能執行；輸入提早結束時要報錯結束（原本會無窮迴圈重問，紀錄檔幾秒內長到 2 GB）。真的用滑鼠按兩下、SmartScreen 的畫面沒辦法自動測。
- 限制：只看頁面剛載入後的狀態（不會點按鈕）；頁面用 `fetch` 讀本地檔案、模組互相 import、圖片等資源不支援；腳本有無窮迴圈可能讓整個分頁卡住。建置、執行程式、連到開發伺服器的檢查要靠 AiLocalSync 的檢查功能（見 `docs/SYNC.md`）。

**桌面版與代理模式**（2026-12-30，起因：使用者試了 AiLocalSync 的命令列視窗，覺得「拖資料夾進去」做不到、步驟太多，而且還要回網頁勾檔案；要求「桌面的版本包含網站全功能並且可以直接操作檔案跟讀取，不用使用者自己選」）

- 桌面版 `AiLocalDesktop.exe`：「連接我的電腦」頁的主要下載（和 AiLocalSync 一樣由網頁把伺服器位址與 Key 接在執行檔後面）。按兩下 → 套用設定（Key 存 DPAPI，設定檔 `%APPDATA%\AiLocalDesktop\config.json`，和 AiLocalSync 分開、各有裝置代號）→ 把不含 Key 的副本裝到 `%LOCALAPPDATA%\AiLocal\AiLocal.exe` 並建立桌面捷徑「AiLocal」→ 開視窗。視窗先開 `desktop.html`（把 Key 寫進網頁設定）再進對話頁；非伺服器的網址交給預設瀏覽器。
- 頁面和程式用 `window.chrome.webview.postMessage` 溝通（`desktop.js`；`MainForm.cs` 只回應伺服器來源的最上層頁面，因為 hello 的回覆裡有 Key）：`hello`、`pickFolder`（系統的資料夾選擇視窗 + 權限詢問：只讀寫，或讀寫加建置測試）、`removeFolder`。選好後程式重新連線（資料夾清單在連線時送出），連上才回覆。
- 對話頁在桌面版裡：按鈕變成「📁 專案資料夾」，不出現勾選檔案的視窗；上次的資料夾（`localStorage` 的 `ailocal.desktop.folder`）啟動時自動接回；有同名加 `-agent` 的模型就自動改用（讀檔需要大上下文）。
- 代理模式（`state.agent.on`；桌面版一律開啟，瀏覽器選 AiLocalSync 的資料夾時預設開啟、可用「🧠 AI 自己讀寫」關掉改回勾選檔案）：`sendMessage` 的 `agentRun` 把工具交給模型，一次回答最多 `MAX_AGENT_ROUNDS`（30）輪；模型改過檔案卻沒呼叫 `run_checks` 就結束時自動檢查，沒過把錯誤送回去再修，最多 `MAX_AGENT_FIXES`（3）次。工具結果只留在這一次回答裡，放不下時最早的結果換成一行說明（`trimToolResults`）；回答存檔時只留最後的文字，下一輪用 `agentNote` 告訴模型上一輪讀過、改過哪些檔案。
- 2026-12-30 使用者實測回報「選最強的模型一直失敗」：不是顯示卡不夠，是 `qwen3.6:35b-a3b` 預設 16K 上下文，檔案清單的工具結果一放不下就被省略，模型於是一直重複 `list_files`（`ollama.log` 的 `task.n_tokens` 在 6 千與 1.3 萬之間來回），另外還會說「已建立檔案」卻只把內容貼在回答裡。對策：選模型時有 `-agent` 版本就自動改用（`preferAgentModel`）；同樣的工具與參數連續呼叫時第二次起不執行、連續兩次就不再給工具（`session.repeats`）；聲稱改了檔案卻沒有寫入時提醒一次（`claimsFileChange`）；上下文小於 24K 時檔案清單只列 60／100 筆；桌面版把資料夾在使用者電腦上的位置告訴模型（`sync.localPath`）。
- 啟動時接回上次的資料夾要先等背景連線（桌面程式的 `ready` 操作，0.1.1 起；舊版程式由網頁重試幾次）。
- 檔案內容是 AI 讀的時候才經過閘道送給模型，伺服器不存；使用者問「是不是上傳到伺服器」時照這樣說明。
- 2026-12-30 在測試閘道實測（真的 qwen3.5:9b-agent、桌面程式用 `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=…` 讓 DevTools protocol 連進視窗操作）：靜態網頁改錯（讀 2 檔、改 1 處、檢查通過，20 秒）、C# 專案加功能（改 2 檔、`dotnet-build` 通過，11 秒）、重開後自動接回資料夾、模擬下載後第一次啟動（PATH 沒有 dotnet 也能跑）。測試用的環境變數：`AILOCALDESKTOP_CONFIG`、`AILOCALDESKTOP_PICK`（不跳選擇視窗，直接用這個路徑）、`AILOCALDESKTOP_PICK_RUN=1`、`AILOCALSYNC_INSTALL_DIR`、`AILOCALSYNC_DESKTOP_DIR`。真的資料夾選擇視窗、權限詢問視窗、SmartScreen、沒有 WebView2 Runtime 的電腦沒辦法自動測。

**運作狀態**（2026-12-29，起因：兩個使用者同時用不同模型，顯示卡放不下，兩邊都跑不動而看不出原因）

- 每個頁面導覽列右邊的指示（`common.js` 的 `setupActivity`，每 5 秒問一次 `/gateway/activity`，分頁在背景時不問）：GPU 使用率、記憶體、幾個人使用中；綠＝閒置、黃＝有人在用、紅＝不同模型同時運作或模型沒有整個放進顯示卡。按一下展開面板：顯示卡、正在使用（你／其他使用者、模型、秒數）、已載入的模型。
- 對話頁輸入框上方的提醒（`app.js` 的 `renderActivityHint`）：別人正在用不同的模型時警告並提供「改用 X」按鈕；用同一個模型時說明要排隊。判斷在 `chat-core.js` 的 `activityAdvice`（有單元測試），向量模型不算。
- 「是不是同一個人」用「第幾把 Key＋來源位址」判斷，只存在記憶體；回應只有 `mine` 真假值，不透露 Key 或位址。模型名稱從請求內容前 16 KB 找 `"model"` 欄位（不解析整份 JSON，對話可能帶圖片）。
- **禮讓排隊**（2026-12-29，使用者要求「讓使用者選擇自己要不要強制排隊」）：預設只提醒，不強制；每個使用者可以自己開啟（對話頁的設定，或提醒旁邊的勾選，存在 `settings.queue`）。開啟後請求帶 `X-AiLocal-Queue: 1`，閘道的 `ActivityTracker.BeginQueuedAsync` 在「別的使用者正在用不同的模型對話」時先不轉送，每 0.5 秒看一次，對方結束才開始（最多等 10 分鐘，之後照樣開始）；排隊中的請求在 `/gateway/activity` 是 `state: "queued"`，不算「正在使用」。同一個模型、自己的其他請求、向量與自動補完都不用等。沒開的人照舊，Ollama 放不下時會自己把模型卸載或分到 CPU。測試閘道實測：B 等 A 的 gemma4 結束才開始；排隊中取消會從清單消失。
- **大模型強制排隊**（2026-12-30，使用者要求「有人在使用 20B 跟 35B 的模型，其他使用者就必須強制排隊」）：`models.json` 標 `"exclusive": true` 的模型（`gpt-oss:20b`、`qwen3.6:35b-a3b`，連同 `-agent` 版本）有人在用時，其他使用者用不同模型的對話請求不管有沒有開「禮讓排隊」都要等（`BeginQueuedAsync` 的 `voluntary: false`，`MustWait`）；向量、自動補完、同一個模型、自己的請求不用等，上限同樣 10 分鐘。反過來不成立：別人在用 9b 時，要用大模型的人不用等。對話頁的提醒會說明「必須排隊」。測試閘道實測：A 用 gpt-oss:20b 時 B 的 9b 請求顯示 queued，A 結束才開始。
- **背景工作讓給使用者**（2026-12-30，使用者要求：旅遊剪輯最花時間但不急，有人要用時先暫停，沒人用再接續）：旅遊剪輯的看畫面與排腳本用 `OllamaApi.ChatAsync(..., background: true)` → `ActivityTracker.BeginBackgroundAsync`：有任何使用者的對話請求在進行或排隊、或剛結束不到 15 秒（`BackgroundIdleGrace`，代理模式一輪接一輪）時先等，沒有上限（工作可以取消）；正在看的那一段不會被打斷，下一段開始前再讓。等待時工作訊息是「暫停中…」（`job.Update(-1, …)` 只換訊息）；每段素材分析完就存檔，所以暫停時已完成的部分看得到。`/gateway/activity` 的項目多了 `background`，網頁不把它算成「有人在用」，使用者的請求也不用等它（`MustWait` 略過）。輸出影片（FFmpeg）不經過這個機制。統計 API 的報告（呼叫的人在等）不算背景，只遵守大模型強制排隊。逾時從真的開始才算。測試閘道實測：6 張圖分析到第 2 張時另一位使用者發問 → 暫停 → 對方結束約 15 秒後接續 → 全部完成。
- **旅遊剪輯：從資料夾匯入**（2026-12-30，使用者要求「可以指定資料夾再讓模型自主慢慢讀」；`Travel/TravelService.Import.cs`、`tools/AiLocalSync/MediaService.cs`）：旅遊剪輯頁「1. 素材」的「從我的電腦的資料夾匯入」。桌面版按鈕直接跳資料夾選擇視窗（`pickFolder` 帶 `readOnly: true`：不問權限、開放成唯讀）；瀏覽器列出連線中的電腦開放的資料夾。`POST /gateway/travel/projects/{id}/import`（`device`、`root`、`path`、`model`、`analyze`）啟動背景工作 `import`：請工具 `mediaList` 列出照片與影片（含子資料夾，最多 500 個）→ 一個一個發一次性權杖、請工具 `mediaUpload`，工具自己用 HTTP 把檔案串流 PUT 到 `/gateway/travel/import/{token}`（影片太大，不走 WebSocket；工具只接受這個格式的目的地、只送到設定檔裡的伺服器、只送照片與影片）→ 每收到一個就看畫面（背景工作，會讓給使用者）。檔名與大小都相同的算已匯入，所以中斷後再按一次是接著做；裝置斷線會等 5 分鐘重連。需要工具有 `media` 功能（AiLocalSync 0.4.0、桌面版 0.2.0），舊版要重新下載。原始資料夾只讀不改。實測（測試閘道、合成素材）：命令列工具與桌面版各跑一次，4 個檔案（含子資料夾）匯入並分析、第二次全部略過、匯入中另一位使用者發問時暫停再接續。沒測：真的幾 GB 的影片、跨網路的上傳速度、斷線重連。
- **旅遊剪輯與上下文、素材量**（2026-12-30 使用者問「素材太多會不會上下文不夠」）：不會。看畫面是每段素材各自的請求，送的是縮到長邊 640 的畫面（和原始解析度無關）；影片約每 5 秒一張、最多 `MaxFramesPerClip`（60）張，每 `FramesPerBatch`（10）張一批、各是獨立請求（實測一批約 1,600 token）；排腳本只送文字清單，最多 80 個候選片段。成品固定 1080p。實測：130 秒影片 26 張分 3 批、PNG 與 JPG 照片混在一起分析並排出腳本。HEIC 照片仍沒測過。
- 選的模型比顯示卡記憶體大（模型檔超過顯示卡的九成，這台是 `qwen3.6:35b-a3b`、`gpt-oss:20b`）而且沒有別人在用時，同一個位置顯示提醒與「改用主力模型」按鈕（`chat-core.js` 的 `heavyModelNote`；2026-12-30 使用者同意加上）。
- 只看得到經過閘道的請求；直接打 `127.0.0.1:11434` 的不會出現在「正在使用」，但已載入的模型與 GPU 數字還是準的。

**服務開關（遊戲模式）**

- `GET /gateway/power`；`POST /gateway/power/{pause|resume|unload}`（只限 localhost）。網頁上的開關一律打目前開啟的網址，不用設定裡的伺服器位址。
- 暫停 = 寫入 `C:\AiLocal\gateway\paused.flag` + 停用並結束 `AiLocal-Ollama` 排程工作 + 結束 ollama 程序；閘道對 `/v1`、`/api`、`/gateway/models` 回應 503。重新開機也維持暫停。
- 如果網頁打不開但需要恢復：刪除 `paused.flag`，再用系統管理員身分執行 `schtasks /Change /TN AiLocal-Ollama /ENABLE` 和 `schtasks /Run /TN AiLocal-Ollama`。

**VS Code 連線教學** `guide.html`：依 `/gateway/catalog` 與 `/gateway/models` 產生一行指令與手動設定的 YAML。`/setup-vscode.ps1` 會去掉 BOM 再提供腳本，其他電腦用 `& ([scriptblock]::Create((irm ...)))` 執行（這種執行方式沒有 `$PSScriptRoot`）。

**API 串接說明** `api-guide.html` + `api-guide.js`（對話頁側欄的「🔌 API 串接說明」）：給要呼叫模型的其他程式看的。依填入的位址、Key、模型產生 curl／PowerShell／C#（OpenAI SDK、HttpClient）／Python／JavaScript 範例，「測試連線」會從瀏覽器打 `/v1/chat/completions`；另有端點表、常用做法與錯誤碼。和 `guide.html` 共用 `style.css` 的 `.guide` 樣式。改範例時注意：沒填 Key 的示意文字必須是 ASCII（標頭放中文，fetch 與 HttpClient 會丟例外）；PowerShell 5.1 的內容要先轉 UTF-8 位元組；閘道的行為有改（驗證、錯誤碼、上限）要同步更新這一頁的說明。2026-12-27 用模擬 Ollama 實際執行過 Python 以外的每個範例（這台沒有 Python）。

**統計分析：多表、聯網、追問**（2026-12-29，使用者要求；網頁 `stats.js` 與 API 共用 `stats-core.js` 的同一組函式）

- 多表模式：網頁勾「多表模式」後新資料是加入而不是取代（`state.tables`，最多 8 張；一次選多個檔案、Excel 多張工作表都各算一張），畫面一次看一張。報告用 `MULTI_REPORT_SYSTEM_PROMPT` 與 `buildMultiPrompt`（放不下時每張表附的原始資料從 24 期降到 12、6、0）；`crossCorrelations` 算不同表的指標之間的相關（同頻率、共同期間至少 6 期）。API 是 `tables: [{ name, csv | rows }]`，回 `kind: "multi"`。
- 兩個都有長期趨勢的指標，水準值的 r 很容易到 1.00，qwen3.5:9b 實測會寫成「強烈因果」，所以提示詞要求看「變動 r」，建議追問也挑變動 r 最高的那一對。
- 聯網查名詞（網頁的「🌐 聯網查名詞與背景」、API 的 `web: true`）：先請模型用 `LOOKUP_SYSTEM_PROMPT` 挑最多 3 個關鍵字（`parseQueries`，沒照格式就用 `fallbackQueries`）→ 閘道搜尋、讀第一個網頁 → `webContext` 整理成附在提示後面的參考資料與來源編號。不用工具呼叫迴圈（9b 在這種長提示下不穩）。DuckDuckGo 連續查幾次就會暫時限流（實測時遇到），所以每次搜尋間隔 0.8 秒，失敗時報告照寫並說明原因（API 的 `webError`）。
- 追問：網頁本來就有（報告下方），這次加上 `suggestQuestions` 產生的建議問題；API 用 `history`（之前的問答）加 `question`，資料要重送。

**API 的統計分析模式** `POST /gateway/stats/analyze`（`StatsEndpoints.cs`；說明在 `api-guide.html` 的「統計分析模式」）

- 輸入：JSON（`csv` 或 `rows`，多表用 `tables`，另有 `web`、`history`、`report`、`question`、`model`、`transpose`、`unit`、`delimiter`），或直接送 CSV 文字（`Content-Type: text/*`，選項放網址參數；UTF-8、UTF-16、Big5 都可以）。上限 20 MB、40 萬個儲存格。
- 輸出：統計量（`series[].stats` 或 `measures[].stats`）、`summary`（每個指標一句話，和網頁的「重點摘要」相同）、`report`（模型寫的 Markdown）。資料無法分析回 422；報告產生不了（暫停、Ollama 連不上、逾時）仍回 200，`report` 是 null、原因在 `reportError`。
- 計算不另外用 C# 重寫：閘道用 Jint（JS 直譯器）載入 `wwwroot/stats-api.js`，每個請求一個新的 Engine（30 秒逾時、同時最多 2 個）。Jint 的 `LimitMemory` 算的是累計配置量，不是同時佔用量，所以設得很寬。
- **`stats-core.js` 不能用 `toLocaleString`、`Intl` 這類各引擎結果不同的功能**（Jint 的四捨五入和 V8 不一樣）；`fmt` 因此改成自己對最短十進位字串進位。改了引擎後，除了跑兩個單元測試，最好再比對一次閘道與 Node 的輸出（2026-12-27 用時間序列、類別、20,000 列三份資料比對，JSON 逐字相同）。
- 預設模型依模型目錄的角色順序：main、reasoning、general、coder-max、coder。

**驗證與鎖定**：只有 loopback（localhost / 127.0.0.1）算本機、可免 Key；在伺服器上用區網位址開網頁也需要 Key。帶錯 Key 10 次鎖定該 IP 15 分鐘（紀錄在記憶體，重啟服務就清除），沒帶 Key 不計入。

## 建置與測試

```powershell
dotnet build src/LocalAiGateway -c Release
dotnet build samples/csharp -c Release
dotnet build tools/AiLocalSync -c Release
dotnet build tools/AiLocalDesktop -c Release
dotnet run --project tests/AiLocalSync.Tests -c Release
node tests/stats-core.test.mjs
node tests/stats-api.test.mjs
node tests/chat-core.test.mjs
Get-ChildItem src/LocalAiGateway/wwwroot -Filter *.js | ForEach-Object { node --check $_.FullName }
```

CI（`.github/workflows/build.yml`）在 push 到 main 與 PR 時執行上面這些檢查，並用 Windows PowerShell 解析所有 `.ps1`。

2026-12 的旅遊剪輯與統計分析是在沒有 Ollama 與 NVIDIA 的開發機上驗證的：用 Python 標準函式庫寫的模擬 Ollama（回應 `/api/tags`、`/api/show`、`/api/chat`）、發行到暫存資料夾的閘道（環境變數 `Gateway__OllamaUrl`、`Travel__WorkDirectory`、`Travel__FfmpegPath`），再以 DevTools protocol 操作 headless Edge 實測三個頁面。這些測試腳本沒有放進專案；在伺服器上可以直接用真的 Ollama 測。

## 伺服器（使用者桌機，這個 repo 的工作目錄就在伺服器上）

- 硬體：NVIDIA RTX 4070 SUPER 12GB（另有 AMD 內顯，Ollama 會自動略過）、Ryzen 7 9800X3D、實際安裝記憶體 32 GB（系統顯示 31 GB）。
- 沒有安裝 `gh` CLI、Node.js 和系統層級的 .NET SDK；安裝程式把 .NET 8 SDK 放在 `C:\AiLocal\.dotnet-sdk`，本機建置用 `C:\AiLocal\.dotnet-sdk\dotnet.exe`。JS 檢查可以借用 VS Code 內附的 Node：設定環境變數 `ELECTRON_RUN_AS_NODE=1` 後，用 `%LOCALAPPDATA%\Programs\Microsoft VS Code\Code.exe` 代替 `node`（ES module 的語法檢查要寫成 `--input-type=module --check < 檔案`）；CI 也會跑同樣的檢查。
- 要實測網頁但不想動到正式服務時：把閘道發行到暫存資料夾，設定環境變數 `Urls=http://127.0.0.1:8687`、`Travel__WorkDirectory`、`DOTNET_ROOT=C:\AiLocal\.dotnet-sdk` 後執行，它會連到同一個 Ollama。不要在測試用的閘道按「暫停 AI」，那會把正式的 Ollama 也停掉。
- GitHub 帳號 MruHuang。
- 防火牆：對所有網路類型開放 TCP 8686（使用者的選擇）。
- `appsettings.Production.json` 有多組 API Key（第一組同 `API_KEY.txt`）；這兩個檔案只有系統管理員和 SYSTEM 能讀取。

**接手時先確認目前狀態**（下面的進度可能已經過時）：

```powershell
Get-Content C:\AiLocal\install.log -Tail 30 -Encoding UTF8   # 會印出 API Key，不要貼到任何地方
Get-Service LocalAiGateway
Invoke-RestMethod http://localhost:8686/health
Invoke-RestMethod http://localhost:8686/gateway/models | select name, sizeGB
```

注意事項：

- `install.ps1` 需要系統管理員權限，執行時會跳出 UAC 視窗，必須由使用者按「是」；提升權限後在另一個視窗執行，Claude 看不到畫面，只能從 `C:\AiLocal\install.log` 追蹤進度。
- 用一般權限執行 `Get-ScheduledTask AiLocal-Ollama` 會顯示找不到，因為那是 SYSTEM 層級的排程工作，不代表沒建立。
- Ollama 下載模型時會先預留完整大小的 `-partial` 檔案，從檔案大小看不出進度；要看下載進度請改量網路流量。
- `install.log` 裡 Ollama 剛啟動時出現的「作業已逾時」是重試過程，不是錯誤。
- FFmpeg 下載（`install.ps1` 的 `Get-FfmpegZipUrl`）：來源是 GitHub 的 `FFmpeg-Builds/FFmpeg-Builds`。`latest` 這個 release 標籤有時不存在（2026-12-24 晚上 API 與下載都回 404），所以找不到時改抓最近一次 `autobuild-*` release 裡的正式版分支（檔名帶 commit，例如 `ffmpeg-n9.1-58-g…-win64-gpl-9.1.zip`），SHA256 清單也用同一個 release 的。
- PowerShell 5.1 的 `$x = try { (Invoke-WebRequest …).Content } catch { … }` 會把 `byte[]` 拆成 `object[]`（`if` 也一樣），要在區塊裡直接指定變數；FFmpeg 的 SHA256 清單是 `application/octet-stream`，舊寫法會因此比對不到檔名而略過驗證（2026-12-24 實測後修正）。
- 用 PowerShell 5.1 手動改設定檔 JSON 時，`Get-Content` 讀到的字串帶有 PSPath 等屬性，`ConvertTo-Json` 會把它序列化成物件；要先 `.Trim()` 轉成純字串，或直接手寫 JSON。
- 閘道紀錄裡出現伺服器自己公網 IP 的 401，通常是使用者用外網網址開網頁、沒帶 Key。
- 出問題時看 `C:\AiLocal\install.log`、`C:\AiLocal\ollama.log`、`C:\AiLocal\gateway\logs`。

## 目前進度（2026-12-24）

已完成：

- 模型更新：qwen3.5:9b（主力，看得懂圖片）、qwen3.6:35b-a3b、gemma4:12b-it-qat、gpt-oss:20b、qwen3-embedding:0.6b；自動補完維持 qwen2.5-coder:1.5b-base（較新的模型在 Ollama 上不支援 FIM）。
- 旅遊剪輯與統計分析兩個頁面；對話頁支援圖片與截圖、思考模式切換、統計分析師角色、每則回答的「複製」。
- 安裝程式：FFmpeg 下載與 SHA256 驗證、Ollama 版本檢查、設定檔合併（保留所有 Key）；以實際安裝的記憶體容量（`Win32_PhysicalMemory`）判斷要裝哪些模型；解除安裝預設保留旅遊專案（加 `-RemoveTravel` 才刪）。
- 2026-12-24 把伺服器上開發的功能（聯網搜尋、服務開關、VS Code 連線教學、沒帶 Key 不計入鎖定、回應補 `charset=utf-8`）與 GitHub 上的新版（新模型、旅遊剪輯、統計分析、`common.js` 模組化）合併：對話頁改用原生 `/api/chat` 後，聯網搜尋改寫成原生工具呼叫格式；教學頁改依模型目錄產生設定。
- 2026-12-28 專案開發模式（VS Code 版，在開發機用模擬 Ollama 測過，還沒在伺服器實測）：`new-project.ps1`；`setup-vscode.ps1` 另外寫入 VS Code 內建 Agent 的模型設定；安裝程式建立 `-agent` 模型版本（9b 放不進顯示卡時自動從 64K 降到 32K）；網頁的模型選單把 `-agent` 版本標成「專案開發用」。README 補回專家角色（.NET、前端、SQL、統計、一般助理）的說明。

**接下來的功能與順序在 [docs/ROADMAP.md](docs/ROADMAP.md)**：階段 0 外部連線安全 → 1 開發工具（.NET 10；VS Code 內建 Agent 與 Agent 專用模型版本已完成）→ 2 共用基礎（背景佇列、來源連接、續傳上傳、同步工具）→ 3 影片素材庫 → 4 專案分析 → 5 MCP 與 API 整合。專案開發模式的伺服器背景版排在階段 2 之後。

- 2026-12-24 APP 模式（可安裝的網頁 App、手機版面）；聯網搜尋加上 `WEB_FRESH` 後備。用測試閘道（8687）加真的 Ollama 實測過：四個頁面、qwen3.5:9b 對話（約 73 tok/s）、聯網搜尋、manifest 可安裝。

待辦（伺服器實機確認）：

1. （已完成，2026-12-24 22:37）正式服務已更新到新版並裝好 FFmpeg n9.1：`/gateway/travel/status` 回 `available:true`、`nvenc:true`、`zscale:true`；直接用 `h264_nvenc` 編一段 2 秒測試影片成功。在 :8686 實測過四個頁面、manifest 可安裝、qwen3.5:9b 對話（約 80 tok/s）與聯網搜尋。服務開關（暫停／啟動）這次沒有按。之後要重裝時，`install.cmd` 的 UAC 要使用者本人按（Claude 代為啟動會被取消）。
2. 旅遊剪輯用真實影片跑一次 ①～④：確認 NVENC 硬體編碼（側欄顯示的編碼方式）、FFmpeg 9.1 正式版、iPhone HEIC 照片能不能讀。
3. 用真實模型檢查品質：qwen3.5:9b 看畫面的描述與評分、剪輯腳本 JSON 是否穩定、統計報告內容；聯網搜尋查到資料後的回答仍會出錯（例如把 .NET 10 的發布年份寫錯），可以試試開「思考」或改用 gpt-oss:20b。
4. 用手機實際安裝 App（iPhone Safari、Android Chrome 各一次），確認圖示、抽屜側欄與鍵盤彈出時的版面。
5. 其他電腦重新執行教學頁的一行指令，讓 Continue 改用新模型（程式碼索引換成 qwen3-embedding:0.6b 後會重建索引）。
6. 舊模型：`qwen2.5-coder:14b`、`qwen3:14b` 已在 2026-12-27 移除。`deepseek-r1:14b` 使用者決定先保留，不要主動建議刪除。`nomic-embed-text` 等其他電腦都重新執行教學頁指令（第 5 項）之後再問使用者要不要移除。
7. 專案開發模式（2026-12-28 加入）：
   - 2026-12-28 伺服器實測（用 `install.ps1` 裡同一段程式建立，還沒重跑 `install.cmd`）：`qwen3.5:9b-agent` 64K 整個放進顯示卡（`/api/ps` 顯示 6.4 GB 全在 VRAM），約 76 tok/s；`qwen3.6:35b-a3b-agent` 32K 約四成在顯示卡（22.7 GB 中 9.2 GB），約 65 tok/s，載入約 25 秒，兩個不會同時留在記憶體。`setup-vscode.ps1` 對 :8686 產生的兩份設定正確；`new-project.ps1` 的 html、console 類型可建立（console 的測試通過），這台沒有 Node.js 所以 node 類型會停在提示訊息。還沒做的是在 VS Code 裡實際用「專案開發」模式跑一個專案。
   - 伺服器：`git pull` 後由使用者重跑 `install.cmd`，確認 `install.log` 有建立 `qwen3.6:35b-a3b-agent`、`qwen3.5:9b-agent`，記下 9b 是 64K 還是 32K（qwen3.6:35b-a3b 沒裝的話先 `ollama pull`）；用 `ollama ps` 看兩個版本的 GPU 比例與速度。
   - 用戶端：重跑教學頁的一行指令（現在也會寫入 VS Code 內建 Agent 的模型），再執行 `new-project.cmd`（需要本專案的檔案），用「專案開發」模式跑一個小專案，看需求訪談、規格、任務拆分與逐項實作的品質；必要時調整 `new-project.ps1` 裡的提示詞。
