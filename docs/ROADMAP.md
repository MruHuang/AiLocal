# AiLocal 發展規劃

更新：2026-12-24。這份文件列出接下來要做的功能與順序，伺服器上的 Claude Code 可以照著做。每完成一個階段，就更新這份文件和 `CLAUDE.md` 的「目前進度」。

## 使用情境（已確認）

- 伺服器在遠端，**一律從外面連進去**，會用電腦、筆電和手機。
- 影片來源：雲端、自己的電腦、外接硬碟都有可能。
- 程式碼來源：GitHub、公司內部 Git、自己電腦上的資料夾，全部都要支援。
- 分工：
  - 開新專案用「專案開發模式」（本地模型在 VS Code 依需求 → 規格 → 任務逐項實作）；本地模型做不來的任務改用 Claude Code。
  - 本地 AI 另外負責兩類工作：資料不能外流的，以及量大、可以慢慢跑的（影片分析、專案分析）。
  - 自動補完也用本地 AI。
- 專案類型以 C#（主控台、Windows 服務、Windows 小工具）和 Node.js 為主，也會有不用伺服器的原生 HTML 工具。

## 伺服器硬體

| 項目 | 規格 |
|---|---|
| 顯示卡 | RTX 4070 SUPER，12GB（2026-12-24 在伺服器上確認） |
| CPU | Ryzen 7 9800X3D，8 核，有內顯 |
| 系統記憶體 | 32GB（2026-12-24 在伺服器上確認；系統顯示 31GB，其餘保留給內顯） |

模型分工，以 12GB 顯示卡、32GB 記憶體為準：

| 用途 | 模型 | 說明 |
|---|---|---|
| 對話、看畫面、統計、專案分析摘要 | qwen3.5:9b | 整個放在顯示卡 |
| Agent 寫程式 | qwen3.6:35b-a3b | 約一半放在系統記憶體。記憶體只有 16GB 時不會安裝，改用 qwen3.5:9b |
| 推理、工具呼叫的第二選擇 | gpt-oss:20b | 需要 24GB 以上的系統記憶體 |
| 交叉比對、看圖 | gemma4:12b-it-qat | |
| 語音轉文字 | gemma4:e2b | 階段 3 新增，中文效果要實測 |
| 建立索引 | qwen3-embedding:0.6b | |
| 自動補完 | qwen2.5-coder:1.5b-base | |

硬體造成的設計限制：

- **一次只能載入一個中型模型。** 12GB 顯示記憶體放不下兩個，換模型就要重新載入，每次要等幾秒。所以：
  - 背景工作要依模型分批。例如先把所有影片的語音轉完，再一起看畫面。
  - 背景工作要避開有人在用對話的時段。
- **不用 27b 之類的密集模型。** 它放不進 12GB，有三分之一要在 CPU 上跑，會比 35b-a3b 還慢。
- **記憶體只有 16GB 時，建議加到 32GB。** 加記憶體比換顯示卡划算。
- **較新的模型目前都不適合這台。** 2026-12-24 查核 Ollama 模型庫，清單上的版本都存在，大小與 `models.json` 相符。最近一兩週新出的兩個模型都太大：
  - qwen3.8:27b：17.7GB 的密集模型，放不進 12GB 顯示卡，會很慢。
  - qwen4:35b-a3b：37GB。記憶體加到 64GB 之後，可以考慮拿它當 Agent 模型。
- **9b 等級的替代模型差距很小，暫不更換。**
  - mimo-v2.6:9b：以 Qwen3.5-9B 微調，MIT 授權，官方的寫程式分數只比主力高約 1 分。
  - 選用的 ornith-1.5:9b 授權沒有標示；如果要換成授權清楚的模型，可以改用 mimo-v2.6:9b。

## 階段 0：外部連線安全（最優先）

現況的問題：

- 閘道直接用公網 IP 加 http 開放，API Key 和傳輸內容都是明碼。
- `irm | iex` 從 http 下載腳本後直接執行，傳輸途中可能被竄改。
- 後面還要加上檔案上傳、程式碼分析和 MCP，所以一定要先處理連線安全。

做法：

1. 伺服器和所有用戶端（電腦、筆電、手機）都安裝 **Tailscale**。
   - 它以 WireGuard 為基礎建立私人網路，不用在路由器上開連接埠。
   - 想完全自架，可以改用 WireGuard。
2. 在路由器上取消 8686 的連接埠轉送，用戶端改連 Tailscale 位址。
3. 建議用 `tailscale serve` 提供 https 和正式憑證。瀏覽器的剪貼簿等功能，在非本機的 http 網址上不能用。
4. 安裝程式新增 `-AllowFrom` 參數，讓 Windows 防火牆的 8686 規則只允許指定來源。預設是本機網段和 Tailscale 的 `100.64.0.0/10`。
5. 換一組新的 API Key。到了階段 5，改成每台裝置各用一把。

驗收：

- 從外部網路直接連「公網 IP:8686」，連不上。
- 透過 Tailscale，三個網頁和 VS Code 都能正常使用。

## 階段 1：開發工具

1. **升級到 .NET 10。** .NET 8 已在 2026-11-10 停止支援，要在加入大量新程式之前先升級。範圍包括 csproj、`install.ps1` 的 SDK 下載和 CI。
2. **VS Code 改用內建 Agent。（已完成 2026-12-24）** VS Code 1.122 以上可用，不必登入 GitHub。
   - `setup-vscode.ps1` 在 `%APPDATA%\Code\User\chatLanguageModels.json`（有 Insiders 也一起寫）加入「AiLocal」群組：
     - `vendor` 是 `customendpoint`，`apiType` 是 `chat-completions`，網址是閘道的 `/v1/chat/completions`。
     - 依伺服器 `/api/show` 的 capabilities 填 `toolCalling`、`vision`、`thinking`；`contextWindow` 用模型實際的 num_ctx。
     - API Key 直接寫入；檔案裡其他群組保留，舊檔先備份；檔案有註解（不是標準 JSON）時不修改，提示改用「Chat: Manage Language Models」手動加入。
   - 欄位是對照 VS Code 1.151 內建 Copilot 擴充的設定結構確認的；官方說明：https://code.visualstudio.com/docs/agent-customization/model-providers
   - VS Code 內建功能不能用本地模型做自動補完，所以 Continue 只保留自動補完。
   - 待追蹤：VS Code 的 Agent 執行架構有改版計畫（Local harness 預計 2027-02 移除），VS Code 大版本更新後要確認 Custom Endpoint 模型和自訂 Agent 還能用。
3. **建立 Agent 專用的模型版本。（已完成 2026-12-24）**
   - 做法：用 Modelfile 建立，內容是 `FROM` 原模型加上 `PARAMETER num_ctx`。新版本和原模型共用檔案，不會多佔硬碟。
   - 原因：OpenAI 和 Anthropic 相容的 API 無法從用戶端指定上下文長度，只能這樣在伺服器端設定。
   - `models.json` 的 `agentVariants`，由安裝程式在伺服器本機建立（閘道會擋掉從遠端呼叫的 `/api/create`），每次安裝都重建：
     - `qwen3.6:35b-a3b-agent`：32768。
     - `qwen3.5:9b-agent`：65536；載入後看 `/api/ps`，沒有整個放進顯示卡就改成 `fallbackNumCtx` 的 32768。
   - 待實機確認：兩個版本在伺服器（RTX 4070 SUPER 12GB）上的實際速度與 `ollama ps` 的 GPU 比例。
4. **Claude Code 接本地模型（選用）。**
   - Ollama 支援 Anthropic Messages API，閘道也已經會轉送 `/v1/messages`。
   - 提供一個啟動腳本，只在當下的視窗設定 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`、`ANTHROPIC_MODEL`。不要寫進 `~/.claude/settings.json`，否則平常用的 Claude Code 也會被改接到本地模型。
   - 文件要寫清楚：Anthropic 官方不支援 Claude Code 接非 Claude 的模型。

驗收：

- 在 VS Code 的 Agent 模式用 qwen3.6:35b-a3b，能讀檔、改檔、執行終端機指令，完成一個小任務。
- 自動補完照常運作。

## 專案開發模式

使用者要求「專門開發完整專案的模式」，兩種都要：先做 VS Code 版，再做伺服器背景版。流程相同：需求訪談 → 規格 → 任務清單 → 逐項實作（每項都建置和測試）。計畫寫在專案的 `docs/`，中斷後可以接續。

### VS Code 版（已完成 2026-12-24）

- `scripts/new-project.ps1`（`new-project.cmd`）在使用者的電腦建立專案：

  | 類型 | 內容 |
  |---|---|
  | `console` | 方案、主控台專案、xUnit 測試 |
  | `service` | Worker 專案加 `AddWindowsService`（套件版本跟範本的 Hosting 一致）、xUnit 測試 |
  | `winforms` | WinForms、`<名稱>.Core` 類別庫（邏輯放這裡才好測）、xUnit 測試 |
  | `node` | ES module、`node --test`，沒有相依套件 |
  | `html` | 傳統 `<script>`（`file://` 不能用 ES module）、`js/core.js` 只露出 `AppCore`、`node --test` |

- 每個專案都會產生：
  - `AGENTS.md`：建置與測試指令、專案結構、開發流程、依類型的慣例。
  - `CLAUDE.md`：引用 `@AGENTS.md`，Claude Code 和 VS Code 規則一致。
  - `docs/需求.md`、`docs/規格.md`、`docs/任務.md`：用「狀態：待訪談／已確認」標記進度。
  - `.github/agents/project-dev.agent.md`：VS Code 的自訂 Agent「專案開發」。
  - `.vscode/settings.json`：`chat.useAgentsMdFile`。
  - 有設定 git 的 `user.name`、`user.email` 時，自動建立第一個 commit。
- `-AiFilesOnly` 只替既有專案加上 AI 檔案（依 csproj、package.json、index.html 判斷類型），已存在的檔案不覆蓋。
- 已在 Windows PowerShell 5.1 測過五種類型：建置 0 警告、測試通過、HTML 從 `file://` 開啟正常。

待實機確認：

- 用 qwen3.6:35b-a3b-agent 實際跑一個小專案，看需求訪談、規格、任務拆分的品質，以及每項任務能不能自己建置測試通過；必要時調整 `project-dev.agent.md` 和 `AGENTS.md` 的提示詞。

### 伺服器背景版（階段 2 完成後）

在網頁描述需求，伺服器自己寫程式、建置、修錯，可以整晚跑；完成後下載 zip 或推到 Git。手機也能看進度。

- 依賴階段 2 的背景工作佇列、SQLite、Git 來源連接。
- 流程和 VS Code 版相同，也使用同一套 `AGENTS.md` 和 `docs/` 檔案，兩邊可以互相接手。
- 需求訪談和規格確認在網頁上一問一答；確認後才開始背景實作。
- 每項任務：模型以工具呼叫讀檔、改檔、執行建置與測試 → 通過就 commit → 下一項。同一個問題失敗 3 次就停下來等使用者。
- 安全：
  - 建置與測試在獨立的低權限 Windows 帳號、獨立資料夾執行，限制時間與磁碟用量。
  - 只允許 `AGENTS.md` 列出的建置與測試指令，不能任意執行指令。
  - 推到 Git 只推到新分支，不直接推 main。
- 伺服器需要 .NET SDK（閘道已經在用）和 Node.js 可攜版（安裝程式新增）。
- 顯示卡一次只放得下一個中型模型，背景開發要避開有人在用對話的時段，或和影片分析輪流。
- 網頁：新增「專案開發」頁，顯示任務清單、每項的 diff 和建置結果，可以暫停、繼續、退回上一項。

## 階段 2：共用基礎（影片和專案分析都會用到）

1. **資料庫**
   - 素材庫和專案索引改用 SQLite（Microsoft.Data.Sqlite），因為資料量會到數萬筆，JSON 檔不適合。
   - 向量直接存成 BLOB，在記憶體裡計算相似度，不另外安裝向量資料庫。
   - 旅遊專案維持現有的 JSON 格式。
2. **背景工作佇列**（把 `Travel/TravelJobs.cs` 的做法改成通用版）
   - 工作存在資料庫裡，服務重啟後可以接續。
   - 用檔案內容的雜湊值（SHA-256）判斷，已經做過的工作不重做。
   - 依模型分批執行，減少重新載入。
   - 依時段調整：
     - 可設定全速時段，例如 23:00 到 07:00。
     - 其他時間，要一段時間沒有對話請求才開始跑；有人開始對話就暫停。
     - 為此，閘道要記錄最後一次有人透過 `/v1` 或 `/api` 互動的時間。
   - 網頁上可以看進度，也可以暫停、取消、調整優先順序。
3. **分塊續傳上傳 API**
   - 原因：從外面上傳大檔一定會遇到斷線。
   - 流程：
     1. 建立上傳。
     2. 分塊上傳，每塊 8 到 32MB。
     3. 可以隨時查詢伺服器已經收到多少。
     4. 完成時比對 SHA-256。
   - 網頁上傳也改用這個 API。
4. **來源管理**

   | 來源 | 做法 |
   |---|---|
   | 伺服器上的資料夾、外接硬碟 | 監看資料夾，定期掃描並搭配 FileSystemWatcher。外接硬碟用磁碟區序號識別，換了磁碟代號也認得。硬碟拔掉時，素材標示「原檔離線」，但分析結果和預覽檔照樣可以用 |
   | 雲端 | 在伺服器裝該雲端的同步程式（Google Drive、OneDrive、iCloud、Dropbox），把同步資料夾加成來源。沒有同步程式或需要排程時，改用 rclone。Google 相簿的 API 已經限制第三方讀取，只能用 Google Takeout 匯出，或用 Picker（使用者每次手動挑選） |
   | 自己的電腦 | 用同步工具（第 5 項） |
   | Git | 由伺服器 clone（見階段 4） |

5. **同步工具 `tools/AiLocalSync`**（Windows，.NET 單一執行檔）
   - 第一版已經做了「即時讀寫文字檔」（工具主動連到閘道，網頁經 `/gateway/sync/*` 讀寫開放的資料夾），見 [SYNC.md](SYNC.md)。下面是還沒做的同步上傳功能。
   - 設定要同步的資料夾，以及類型是影片還是程式碼。
   - 只傳新增或變更的檔案，使用分塊續傳 API。可以交給工作排程器定時執行。
   - 程式碼依 `.gitignore` 排除檔案，另外固定排除 bin、obj、node_modules、.git、.env、*.pfx 等。
   - 影片的「省頻寬模式」：先在用戶端轉成 540p 預覽檔，上傳給伺服器分析；剪輯時，只上傳真正被選中片段的原檔。
6. **服務帳號**
   - 問題：閘道服務目前用 LocalSystem 執行，讀不到 NAS、網路磁碟，也讀不到其他使用者的雲端同步資料夾。
   - 做法：改用專用的本機帳號執行服務，或另外替來源資料夾授權。

驗收：

- 用同步工具從外部上傳一支 2GB 的影片，中途斷網，重新執行後能從中斷處接續。
- 外接硬碟換了磁碟代號，系統仍認得。

## 階段 3：影片素材庫

每支影片在背景依序處理：

1. 用 ffprobe 讀取影片資訊，再讀拍攝時間和 GPS（沿用 `ExifReader`）。
2. 產生 540p 預覽檔（用 NVENC 編碼）和縮圖。
3. **切鏡頭**：用 FFmpeg 場景偵測（`scdet` 或 `select='gt(scene,0.3)'`）。鏡頭太長時，再依時間補切。
4. **看畫面**：每個鏡頭取 1 到 3 張畫面給 qwen3.5:9b，產生描述、評分和標籤。提示詞和 JSON schema 沿用 `TravelService.Analyze.cs`。
5. **聽聲音**：
   - 用 FFmpeg 轉成 16kHz 單聲道 WAV。
   - 送到 Ollama 的 `/v1/audio/transcriptions`，參數為 gemma4:e2b、`response_format=verbose_json`、`language=zh`，取得分段文字和時間。
   - 中文效果不好時，改用 whisper.cpp。
6. 依拍攝時間的間隔和 GPS，自動分成「哪一天、哪個地點」。
7. 用 qwen3-embedding 為畫面描述和語音文字建立索引。

網頁：

- **素材庫頁**
  - 依日期、地點、標籤瀏覽。
  - 用自然語言搜尋，例如「海邊夕陽」「小孩在笑」。
  - 顯示分析進度，以及原檔是否在線。
- **旅遊剪輯**
  - 新增「從素材庫挑」，可以依日期範圍、地點或搜尋結果建立專案。後面的腳本和輸出流程沿用現有功能。
  - 輸出時如果原檔不在線，提示使用者接上硬碟，或用同步工具上傳。
- 語音文字可以直接轉成字幕檔（SRT）。

驗收：

- 接上一個有 100 支影片的資料夾，一個晚上跑完。
- 搜尋「海邊」，找得到對應的鏡頭。
- 從搜尋結果建立旅遊剪輯並成功輸出。

## 階段 4：專案分析

程式碼來源：

- **GitHub 和公司內部 Git**（GitLab、Gitea、Azure DevOps 等使用 https 的 Git）
  - 由伺服器執行 `git clone --depth 1`。
  - 唯讀 token 用 DPAPI 加密存放。
  - 由安裝程式下載可攜式的 MinGit。
  - 伺服器連不到公司內部 Git 時，改用同步工具從自己的電腦上傳。
- **上傳 zip**，或用同步工具上傳。

分析流程（在背景佇列執行）：

1. **盤點檔案**：依副檔名判斷語言。略過自動產生的檔案、壓縮過的 JS（*.min.js）、第三方套件和二進位檔。
2. **切段**：
   - C# 和 VB.NET 依類別和方法切。
   - JavaScript 依函式切。
   - ASPX 依區塊切。
   - 無法判斷時，約 200 行切一段，前後段落有重疊。
3. **遮蔽機密**：連線字串、密碼、金鑰要先遮蔽，才送給模型和存檔。這些項目列入風險清單，但只寫位置，不寫內容。
4. **逐層摘要**：
   - 每一段先產生摘要。JSON schema 包括用途、主要函式、使用的資料表、呼叫的 API 和風險。
   - 再依序彙整成檔案摘要、資料夾或模組摘要，最後是整體架構。
5. **產出繁體中文規格文件**（Markdown，可以下載），內容包括：
   - 架構說明。
   - 模組和相依關係。
   - 資料表和 API 清單。
   - 風險，例如寫死在程式裡的密碼、用字串串接的 SQL、沒有驗證的輸入。
6. **問答和更新**：
   - 建立索引供問答使用，回答要附上檔名和行號。
   - 重新分析時，只處理有變更的檔案。

網頁：新增「專案分析」頁，提供新增來源、看進度、看文件和問答。

驗收：

- 分析一個中型的 ASP.NET WebForms 專案，從產出的規格文件中抽查 10 個檔案，描述都正確。
- 問答能指出正確的檔案和行號。

## 階段 5：對外整合

已先完成的部分（2026-12-27～28，在伺服器上開發）：

- `api-guide.html`：給其他程式看的串接說明，各語言範例與測試連線。
- 統計分析 API `POST /gateway/stats/analyze`。
- `scripts/add-api-keys.cmd`：一次新增幾組 Key（每把 Key 還不能設名稱與權限，見下面第 2 項）。

1. **MCP 伺服器**
   - 路徑 `/mcp`，使用 Streamable HTTP，以官方 C# SDK 實作。
   - 提供的工具：素材搜尋、建立旅遊剪輯、專案問答、統計分析、查詢工作進度。
   - 驗證方式沿用 API Key。
   - VS Code Agent、Claude Code、Continue 都能呼叫。
2. **多把 API Key**
   - `Gateway:ApiKeys` 改成每把 Key 可設定名稱、權限範圍（chat、travel、media、projects、admin），也可以停用。
   - 相容現有的字串陣列寫法。
   - 網頁上可以管理，僅限本機或有 admin 權限的 Key。
3. **使用紀錄**：每次請求記錄金鑰名稱、模型、token 數和耗時。token 數取自 Ollama 回應裡的 `prompt_eval_count` 和 `eval_count`。
4. **API 文件**：提供 OpenAPI／Swagger 頁面，列出閘道自己的 API（給人看的說明已有 `api-guide.html`）。
5. **Anthropic 相容的 `/v1/messages`**：實際測試，並加上 C# 和 JS 範例。
6. **語音轉文字 API**：放寬 `/v1/audio/transcriptions` 的上傳上限（閘道目前是 100MB）。
7. **.NET 範例**改用 Microsoft.Extensions.AI（`IChatClient`）。

## 待確認

- 使用哪些雲端服務：Google Drive、Google 相簿、OneDrive、iCloud、Dropbox？
- 伺服器硬碟和外接硬碟的容量，以及伺服器和用戶端的上傳頻寬。
- 伺服器連不連得到公司內部的 Git。
- VPN 要用 Tailscale，還是自架 WireGuard。
- 專案開發模式用本地模型的實際品質（見「專案開發模式」的待實機確認）。
