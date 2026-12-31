# AiLocal — 本地 AI 模型伺服器

在自己的 Windows 電腦（建議 NVIDIA RTX 12GB 以上）架設本地大型語言模型，專為 **.NET（C# / VB.NET / ASP.NET）** 與 **網頁前端（HTML / JS）** 開發使用，完整支援繁體中文。

- 一鍵安裝，不需手動安裝或設定伺服器
- 多模型切換：Qwen 3.5 / 3.6、Gemma 4、GPT-OSS（2026 年 12 月更新）
- 網頁聊天介面：串流回覆、程式碼標色、附加檔案與截圖（模型看得懂圖片）、思考模式切換、對話紀錄
- **聯網搜尋**：模型可以自己上網搜尋、讀取網頁後再回答（由伺服器抓取，不需第三方 API）
- **服務開關（遊戲模式）**：一鍵暫停 AI、完全釋放顯示卡，玩遊戲後再一鍵恢復
- **專家角色**：.NET / C# 專家、網頁前端（HTML / JS / CSS）專家、SQL / 資料庫專家、統計分析師、一般中文助理，也可以自訂
- **旅遊剪輯**：上傳旅遊影片與照片，AI 看畫面、挑片段、排順序、寫字幕，輸出 YouTube / Shorts / Reels 影片
- **統計分析**：上傳 CSV / Excel 或貼上表格，程式精確計算年增率、趨勢、季節性、異常值與相關係數，再由 AI 撰寫分析報告
- **專案開發模式**：一個指令建立 C# 主控台／Windows 服務／Windows 小工具、Node.js、原生 HTML 專案，AI 在 VS Code 依「需求 → 規格 → 任務清單 → 逐項實作」帶你完成整個專案
- VS Code 內建 Agent（讀檔、改檔、執行指令）＋ 打字自動補完（Continue 擴充）
- OpenAI 相容 API，C# / JS 程式可直接呼叫
- API Key 驗證，可從區網或外網連線

```
VS Code（Agent／Continue）───────┐
網頁（對話／旅遊剪輯／統計分析）─┼─> AiLocal 閘道 :8686 ──> Ollama 127.0.0.1:11434 ──> 模型 (GPU)
你的 .NET / JS 程式 ─────────────┘   (API Key、CORS、紀錄)  (只限本機，不對外)
                                     └─> FFmpeg（旅遊剪輯轉檔，可用 NVIDIA 硬體編碼）
```

## 安裝

1. 安裝最新 NVIDIA 顯示卡驅動程式（旅遊剪輯的硬體編碼需要 610 版以上）。
2. 下載本專案：`git clone https://github.com/MruHuang/AiLocal.git`，或在 GitHub 點 **Code → Download ZIP** 後解壓縮。
3. **雙擊 `install.cmd`**，出現系統管理員權限提示時按「是」。

安裝程式會自動完成以下步驟：

| 步驟 | 內容 |
|---|---|
| Ollama | 下載免安裝版到 `C:\AiLocal\ollama`，設定開機自動啟動（不需登入）；版本低於 `models.json` 要求的 0.30.5 時自動更新 |
| 模型 | 依 `models.json` 下載，並依系統記憶體大小自動略過跑不動的模型 |
| 專案開發版本 | 建立上下文較大的 Agent 專用版本：`qwen3.6:35b-a3b-agent`（32K）、`qwen3.5:9b-agent`（64K，顯示卡放不下時改 32K）。不另外佔硬碟空間 |
| FFmpeg | 下載 FFmpeg 最新穩定版（目前 9.1，GitHub FFmpeg-Builds 的 GPL 版）到 `C:\AiLocal\ffmpeg`，並以官方 SHA256 校驗 |
| 閘道 | 自動下載 .NET 8 SDK（只放在 `C:\AiLocal`）並建置，註冊為 Windows 服務 `LocalAiGateway` |
| 安全 | 產生隨機 API Key，存放於 `C:\AiLocal\API_KEY.txt` |
| 防火牆 | 只開放 TCP 8686 |
| VS Code | 把模型加進 VS Code 內建 Agent 的模型選單，並安裝 Continue 擴充做自動補完（原設定會先備份） |

預設模型全部下載約 **53 GB**，第一次安裝依網速需要 30 分鐘到數小時。中途中斷的話，重新執行 `install.cmd` 即可接續，已下載的模型不會重新下載。

### 進階參數（PowerShell）

```powershell
.\install.ps1 -InstallDir D:\AiLocal       # 改安裝位置（路徑請勿含中文）
.\install.ps1 -Port 9000                   # 改連接埠
.\install.ps1 -TravelDir E:\Travel         # 旅遊剪輯的素材與成品放到空間較大的磁碟
.\install.ps1 -SkipModels                  # 只更新程式
.\install.ps1 -UpdateOllama                # 更新 Ollama
.\install.ps1 -UpdateFfmpeg                # 更新 FFmpeg
.\install.ps1 -SkipFfmpeg                  # 不安裝 FFmpeg（不使用旅遊剪輯）
.\install.ps1 -SkipVSCode                  # 不設定 VS Code
.\install.ps1 -WithTailscale               # 加裝 Tailscale（外網連線建議用法）
.\install.ps1 -Models qwen3.5:9b,qwen2.5-coder:1.5b-base   # 只裝指定模型
```

**更新**：`git pull` 後重新執行 `install.cmd`。模型、API Key 與旅遊剪輯的專案都會保留。
從舊版更新時：
- Ollama 會自動更新到 0.30.5 以上（新模型需要）。Ollama 0.40 之後第一次啟動會在背景轉換已下載的模型並暫留備份，這段期間需要額外的磁碟空間。
- 舊模型不會自動刪除；安裝結束時會列出已被取代的模型與 `ollama rm` 指令，確認不需要再刪。

**移除**：雙擊 `uninstall.cmd`，模型會保留；要連模型一起刪除，請執行 `uninstall.ps1 -RemoveAll`。旅遊剪輯的專案（上傳的影片與成品）一律保留，要一併刪除請再加 `-RemoveTravel`。

## 模型說明（RTX 4070 SUPER 12GB）

模型清單在 [models.json](models.json)，`role` 決定網頁、旅遊剪輯、統計分析與 VS Code 預設使用哪個模型。

| 模型 | 角色 | 用途 | 大小 | 系統記憶體 |
|---|---|---|---|---|
| **qwen3.5:9b** | **主力** | .NET / 網頁程式、中文問答、統計分析，也看得懂圖片；完全放進 GPU，速度最快 | 6.6 GB | 16 GB 以上 |
| qwen2.5-coder:1.5b-base | 自動補完 | VS Code 打字時的自動補完 | 1 GB | 8 GB 以上 |
| qwen3-embedding:0.6b | 專案索引 | VS Code `@codebase` 程式碼索引，中文檢索較準 | 0.6 GB | 8 GB 以上 |
| qwen3.6:35b-a3b | 最高品質 | 品質最高的程式模型（MoE，約一半放系統記憶體，速度中等），看得懂圖片 | 23 GB | 32 GB 以上 |
| gemma4:12b-it-qat | 一般問答 | Google Gemma 4，中文問答與看圖，可和主力模型交叉比對 | 7.2 GB | 16 GB 以上 |
| gpt-oss:20b | 推理 | OpenAI 開源模型，推理能力強（中文較弱，部分放系統記憶體） | 14 GB | 24 GB 以上 |
| ornith-1.5:9b | 程式（選用） | 以 Qwen3.5-9B 微調的程式模型；預設不安裝，授權未標示，商用前請先確認 | 6.6 GB | 16 GB 以上 |

- **看圖**：qwen3.5、qwen3.6、gemma4 支援圖片，模型選單以 🖼 標示。網頁對話可附加或直接貼上截圖；旅遊剪輯用它們看畫面。
- **思考模式**：qwen3.5、qwen3.6、gpt-oss 可以先思考再回答，網頁上方的「思考」勾選可切換（預設關閉，回答較快）。
- **自動補完**維持 qwen2.5-coder:1.5b-base：Ollama 上較新的模型都不支援 VS Code 補完需要的 FIM 格式。
- **專案索引**改用 qwen3-embedding:0.6b 後，Continue 會重建索引，第一次使用 `@codebase` 會比較慢。
- **專案開發版本**（`-agent` 結尾）：和原模型是同一個檔案，只把上下文從 16K 開大，讓 Agent 能一次讀進多個檔案。清單在 `models.json` 的 `agentVariants`。

舊模型的替代對照（從舊版更新時參考）：

| 舊模型 | 改用 |
|---|---|
| qwen2.5-coder:14b、qwen3:14b、deepseek-r1:14b | qwen3.5:9b |
| qwen3-coder:30b | qwen3.6:35b-a3b |
| llama3.1:8b | gemma4:12b-it-qat |
| nomic-embed-text | qwen3-embedding:0.6b |

新增模型：在伺服器上執行 `ollama pull <模型名稱>`，網頁介面與 API 會自動列出。
移除模型：執行 `ollama rm <模型名稱>`。

## 使用方式

### 1. 網頁介面（對話）
- 伺服器本機：開啟 `http://localhost:8686`，不需要 API Key。
- 其他電腦：開啟 `http://<伺服器IP>:8686`，點 **⚙ 設定** 輸入 API Key。
- 上方可切換**模型**、**角色**（.NET 專家／前端專家／SQL 專家／統計分析師／一般助理／自訂）與**思考**模式。
- 可附加程式檔，也可附加圖片或直接貼上截圖（Ctrl+V），請 AI 看錯誤畫面或版面。
- **🌐 聯網搜尋**：勾選後模型可以上網查資料再回答（最新版本、新聞、天氣等）。由伺服器自己搜尋（DuckDuckGo；它暫時限制查詢時改用 Google 新聞的標題與維基百科，範圍比較窄）與讀取網頁，不需要帳號或第三方 API Key；回答上方會列出搜尋與讀取過的網頁。支援工具呼叫的模型（qwen3.5、qwen3.6、gpt-oss 等）會自己判斷何時搜尋；不會用工具的模型，或問的是「最新版本、今天天氣、近期新聞」這類會變動的事而模型卻沒有查時，改由伺服器先搜尋再回答。伺服器只會讀取公開網址，不會存取區網或本機位址。
- **服務開關（遊戲模式）**：在伺服器本機開啟網頁時，左側會出現開關。
  - **⏸ 暫停 AI**：卸載模型並停止 Ollama，完全釋放顯示卡；暫停期間其他電腦的請求會收到「已暫停」，重新開機也維持暫停。
  - **▶ 啟動 AI**：約 5～30 秒恢復。
  - **釋放顯示卡記憶體**：只把模型移出顯示卡，服務繼續運作（模型閒置一段時間也會自動釋放）。
- 頂端選單切換到「旅遊剪輯」與「統計分析」。

- **📁 附加資料夾**：選一個專案資料夾，勾選要給 AI 看的程式檔（自動略過 bin、obj、node_modules、圖片等）。在伺服器本機用 Chrome 或 Edge 開啟時，回答下方還會出現「💾 寫回」，確認後把 AI 改好的檔案直接寫進那個資料夾；其他電腦用區網網址時只能讀取，改好的檔案用下載的。
- **運作狀態**：每個頁面右上角顯示顯示卡使用率、記憶體與幾個人使用中，按一下看誰在用哪個模型。別人正在用不同的模型時，對話頁會提醒並建議改用同一個（兩個模型同時跑會互搶顯示卡）；也可以勾選「禮讓排隊」，讓自己的訊息等對方結束才開始。有人正在用放不進顯示卡的大模型（`gpt-oss:20b`、`qwen3.6:35b-a3b`）時，其他人用別的模型一律要等他結束（最多 10 分鐘）。旅遊剪輯可以直接指定電腦上的資料夾（桌面版，或 AiLocalSync 開放的資料夾），伺服器在背景把裡面的照片與影片一個一個讀進來並分析，不用手動上傳。旅遊剪輯的 AI 分析是背景工作：有人在對話時自動暫停，沒人用了再接續，已分析的素材不會重做。
- **給不會寫程式的人**：在桌面版選一個空資料夾，直接說想要什麼（例如「簡單的記帳網站」）。AI 會依這台電腦有的環境選技術（Node.js、Python、.NET 都可以，也可以自己指定），資料庫用內建的 SQLite；電腦上什麼都沒裝時自動下載免安裝的 Node.js（不用系統管理員、不改系統設定）。寫完會自己啟動、開網頁檢查，之後按「▶ 啟動專案」「🌐 開啟」就能用。
- **🖥 桌面版**：對話頁側欄的「🖥 桌面版／連接我的電腦」：填入 API Key、下載已帶好設定的 `AiLocalDesktop.exe`、按兩下就是一個有網站全部功能的視窗（不用安裝 .NET；需要 Windows 內建的 WebView2）。按「📁 專案資料夾」選好專案後，直接用對話交代工作，AI 會自己看檔案清單、讀檔、修改並執行檢查（建置、測試、開啟網頁），不用勾選或貼上檔案；有錯自己再修。修改前的內容會自動備份。
- **🔗 AiLocalSync 的資料夾**（想繼續用瀏覽器時）：同一頁可以改下載命令列的小程式：填入 API Key、下載已帶好設定的 EXE、按兩下、把資料夾拖進視窗就完成（不用安裝 .NET）。使用者在自己的電腦執行 AiLocalSync 開放資料夾後，「附加資料夾」會多出這個來源；任何電腦都能寫回，自主模式還能在那台電腦上建置、測試、檢查指定的網址（見 [docs/SYNC.md](docs/SYNC.md)）。
- **🤖 自主模式**（附加資料夾後、在伺服器本機出現）：AI 回答後自動把檔案寫回資料夾、開啟網頁檢查有沒有錯誤，有錯就自動請 AI 修正，最多 5 輪。旁邊的「通過條件」可以填頁面上必須出現（或加 `!` 不可以出現）的文字；建議一定要填，否則只要頁面不報錯就算通過。覆寫前的內容會備份在資料夾的 `.ailocal-backup`。
- **程式碼下載**：回答裡有程式碼時，下方會出現「⬇ 下載程式碼」（多個檔案打包成 zip，保留回答裡寫的資料夾）；最後一則回答另有「整個對話的程式碼」，同一個檔名取最後一次的版本。
- **長對話**：對話長到超過模型一次能處理的長度時，最早的訊息不再送給模型（回答下方會註明），避免回答寫到一半中斷；對話頁會依模型用比較大的上下文（qwen3.5:9b 是 64K，設定在 `models.json` 的 `chatNumCtx`）；回答還是被截斷時，會自動把上下文加大、整則重新產生，到上限才接續或顯示「▶ 繼續」。對話長到連最大的上下文都快放滿時，較早的內容會自動濃縮成摘要再繼續，畫面上的對話不變。

### 2. 旅遊剪輯（`http://localhost:8686/travel.html`）
1. 按「＋ 新專案」，把旅遊影片、照片拖進來；可另外選一首背景音樂（請使用有授權的音樂）。手機直式影片、HDR 影片、照片的 EXIF 方向都會自動處理。
2. **影片設定**：畫面比例（16:9 YouTube／9:16 Shorts、Reels、TikTok／1:1）、目標長度、剪輯節奏、轉場、每張照片秒數、現場聲音與音樂音量、字幕與片頭標題。
3. **AI 剪輯**，依序按：
   - ① **AI 看畫面**：每段素材抽幾張畫面，交給看得懂圖片的模型描述內容並評分。
   - ② **產生剪輯腳本**：AI 挑出精彩片段、安排順序、寫字幕，並產生影片說明與 Hashtag。也可以選「不用 AI」，依畫面分數自動挑選。
   - ③ **快速預覽**：低解析度先看節奏。
   - ④ **輸出影片**：1080p MP4，另附 SRT 字幕檔。
4. **剪輯腳本**可以手動調整每一段的開始／結束秒數、字幕、順序，也可以增刪片段，儲存後再輸出。

- 素材與成品存放在 `C:\AiLocal\travel\<專案>`（安裝時可用 `-TravelDir` 改位置）。
- 有 NVIDIA 顯示卡時使用 NVENC 硬體編碼（驅動 610 版以上），否則自動改用 CPU（較慢）。左下角會顯示目前的編碼方式與可用空間。
- iPhone 的 HEIC 照片如果讀不進來，請先轉成 JPG（或在 iPhone「設定 → 相機 → 格式」選「最相容」）。

### 3. 統計分析（`http://localhost:8686/stats.html`）
1. 上傳 CSV / Excel（.xlsx、.xls、.ods），或從 Excel 複製表格後貼上；可以先按「載入範例資料」體驗。
2. 自動辨識常見的統計表格式：民國年（113年1月、113.01）、季、半年、日期、表格上方的標題與「單位：」、下方的資料來源與附註、兩層表頭、年與月分在兩欄、期間在表頭（自動行列互換）、長格式資料、合計列。
3. 程式精確計算（不經 AI，不會算錯）：
   - 最新值、較上期、較去年同期（比率類用「百分點」）、年複合成長率、線性趨勢、連續上升／下降
   - 季節指數（移動平均比率法）、異常變動（穩健 z 分數；季節性明顯時改看年增率，並標出基期效應）
   - 指標之間的相關係數（水準值與每期變動）；類別資料的排名、占比、前三名占比與 HHI
4. 圖表：折線圖（單位不同時可切換「指數化」比較走勢）、年增率長條圖、類別排名圖；可用滑鼠或鍵盤左右鍵逐期檢視，也都有表格檢視。
5. **AI 分析報告**：把計算結果交給本機模型撰寫報告（重點摘要、各指標分析、異常與轉折、可能原因、後續追蹤），可以追問（報告下方有依統計結果產生的建議問題）、複製或下載 Markdown。
6. **多表模式**：勾選後可以加入最多 8 張表（多個檔案、Excel 的多張工作表，或一張一張貼上），上方的分頁切換要看哪一張；報告會綜合全部的表，並另外計算「跨表相關係數」（用共同的期間對齊）。
7. **聯網查名詞與背景**：勾選後，寫報告或回答追問前會先上網查資料裡的專有名詞、指標定義與背景，報告裡標示來源編號並附上連結。數字仍然只用程式算的。

> 資料只在你的瀏覽器與伺服器之間傳送。讀取 Excel 的元件第一次使用時會從 cdn.sheetjs.com 下載；沒有網路時請在 Excel 另存成 CSV 再上傳。

### 4. VS Code
伺服器本機在安裝時已自動設定。其他電腦請開啟網頁介面左側的 **📖 VS Code 連線教學**（`http://<伺服器IP>:8686/guide.html`），輸入 API Key 後複製一行 PowerShell 指令執行即可，不需要下載本專案；或雙擊 `scripts\setup-vscode.cmd`，輸入伺服器位址與 API Key。完成後重新開啟 VS Code；伺服器新增模型後，再執行一次就會更新。

**內建 Agent（VS Code 1.122 以上）**：讓 AI 直接操作專案。
- 用「檔案 → 開啟資料夾」開啟整個專案，AI 才看得到其他檔案。
- 開啟聊天視窗（`Ctrl+Alt+I`），下方的模型選單會出現 **AiLocal** 群組。
- 模式選 **Agent** 時，AI 會自己讀檔、搜尋、修改程式、執行終端機指令；改檔和執行指令前會先問你。
- Agent 建議選「… 專案開發」的模型，上下文較大，能一次讀進比較多檔案。一般問答選 qwen3.5:9b 就好。
- 本地模型比雲端大模型小很多，適合範圍明確的工作，例如「改這個函式」「幫這個類別補測試」「這個錯誤是什麼原因」；一次交代一件事，效果最好。

**Continue（打字自動補完、側欄對話）**：

| 操作 | 功能 |
|---|---|
| 打字時 | 自動補完建議，按 `Tab` 接受 |
| 左側欄 Continue 圖示 | 開啟 Continue 對話視窗，上方下拉選單可切換模型 |
| 選取程式碼後按 `Ctrl+L` | 把程式碼帶入 Continue 對話詢問 |
| 對話中輸入 `@codebase` | 詢問整個專案的程式碼 |

> Continue 官方已停止開發（最後版本 2.0.0），目前仍可正常使用；VS Code 內建功能不支援用本地模型做打字補完，所以補完繼續用 Continue。
> 設定檔：內建 Agent 是 `%APPDATA%\Code\User\chatLanguageModels.json`（只改 AiLocal 群組，其他設定保留），Continue 是 `%USERPROFILE%\.continue\config.yaml`。重新執行 `setup-vscode.cmd` 會依伺服器上實際安裝的模型重寫，舊檔會先備份。

### 5. 專案開發模式
從零做一個完整的小型專案：AI 先問需求、寫規格、拆成小任務，再一項一項實作，每做完一項就建置和測試。計畫都寫在專案的 `docs/` 裡，隔天或換一台電腦都能接著做。

1. 在要寫程式的電腦執行過「VS Code 連線教學」的指令或 `scripts\setup-vscode.cmd`（只需要一次）。
2. 雙擊 `scripts\new-project.cmd`，選類型、輸入專案名稱與位置（預設 `%USERPROFILE%\source\repos`）：

   | 類型 | 建立的內容 | 需要 |
   |---|---|---|
   | C# 主控台程式 | 方案、主控台專案、xUnit 測試專案 | .NET SDK 8 以上 |
   | C# Windows 服務 | Worker 專案（已加上 Windows 服務支援，也能直接用主控台執行）、測試專案 | .NET SDK 8 以上 |
   | C# Windows 小工具 | WinForms 視窗程式、放邏輯的類別庫（方便測試）、測試專案 | .NET SDK 8 以上 |
   | Node.js 工具 | 命令列程式、`node --test` 測試，不用安裝任何套件 | Node.js 20 以上 |
   | 原生 HTML 工具 | 直接開啟 `index.html` 就能用（不用伺服器）、邏輯與畫面分開、`node --test` 測試 | 測試需要 Node.js 20 以上 |

3. 用 VS Code 開啟專案資料夾，聊天視窗的模式選 **專案開發**，模型選「qwen3.6:35b-a3b 專案開發」（品質最高）或「qwen3.5:9b 專案開發」（較快）。
4. 輸入「開始」。AI 會依 `docs/` 的進度決定下一步：

   | 階段 | AI 做的事 | 你要做的事 |
   |---|---|---|
   | 需求訪談 | 一次問最多 5 個問題，整理成 `docs/需求.md` | 回答問題，確認需求 |
   | 撰寫規格 | 寫架構、檔案分工、資料格式、測試方式到 `docs/規格.md` | 確認規格 |
   | 拆任務 | 拆成 5～20 個小任務寫進 `docs/任務.md` | 看一下順序 |
   | 逐項實作 | 做一項、建置測試、打勾，然後停下來回報 | 看結果，說「繼續」 |

- 專案裡的 `AGENTS.md` 寫了建置與測試指令、開發流程和程式慣例，VS Code Agent 和 Claude Code（專案的 `CLAUDE.md` 會引用它）都會照著做。可以依自己的習慣修改。
- 既有專案也能用：`scripts\new-project.ps1 -AiFilesOnly -Path <專案資料夾>`，只加上 AI 開發用的檔案，不動原本的程式。
- 有安裝 git 而且設定過 `user.name`、`user.email` 時，會自動建立第一個 commit；之後建議每完成一項任務就 commit 一次，AI 改壞了可以退回。
- 本地模型遇到比較難的任務可能卡住（同一個問題修 3 次不成功會停下來說明）。這時可以把任務拆得更小，或改用 Claude Code 處理那一項，再切回本地模型繼續。

### 6. 程式呼叫（OpenAI 相容）
完整說明在網頁介面左側的 **🔌 API 串接說明**（`http://<伺服器IP>:8686/api-guide.html`）：填入位址、Key、選模型後，會產生可以直接複製的 curl、PowerShell、C#、Python、JavaScript 範例，並可以當場測試連線；另外列出所有端點、常用做法（串流、關閉思考、傳圖片、轉向量）與錯誤碼。重點如下：

- Base URL：`http://<伺服器>:8686/v1`（OpenAI 相容）；Ollama 原生介面是 `http://<伺服器>:8686/api`
- API Key：`C:\AiLocal\API_KEY.txt` 的內容，放在標頭 `Authorization: Bearer <Key>`（也接受 `x-api-key`）；程式與伺服器在同一台電腦、用 `localhost` 連線時不需要 Key
- 改了程式之後更新伺服器，不必重跑完整安裝：`scripts\update-server.ps1 -WebOnly`（只改網頁）或 `scripts\update-server.ps1`（閘道程式有改；用安裝時建立的排程工作 `AiLocal-UpdateGateway`，不會跳 UAC）。
- 管理 Key（產生、查看、備註給誰用、停用）：在伺服器這台電腦開啟 `http://localhost:8686/keys.html`（對話頁側欄的「🔑 API Key 管理」），變更立即生效；只有本機能開。
- 要給不同程式或不同人各自的 Key：按兩下 `scripts\add-api-keys.cmd`（預設新增 3 組，原有的保留；會重新啟動閘道，新的 Key 只顯示在視窗裡）。
- 逾時請設 5～10 分鐘（模型第一次載入要十幾秒，長回答更久）；伺服器暫停 AI 時會回 503
- 每個模型一次處理一個請求，上下文上限 16,384 tokens（`-agent` 結尾的專案開發版本是 32K～64K）
- 範例：[samples/csharp](samples/csharp)（OpenAI SDK 與 HttpClient 兩種寫法）、[samples/js](samples/js)（原生 fetch 串流）

```bash
curl http://localhost:8686/v1/chat/completions -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" \
  -d "{\"model\":\"qwen3.5:9b\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
```

qwen3.5 預設會先思考再回答。需要快速回應時，可改用 Ollama 原生 API 並加上 `"think": false`：

```bash
curl http://localhost:8686/api/chat -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" \
  -d "{\"model\":\"qwen3.5:9b\",\"think\":false,\"stream\":false,\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
```

**統計分析模式**：把表格資料（CSV，或 JSON 的二維陣列）送到 `POST /gateway/stats/analyze`，一次拿回程式算好的統計量、每個指標一句話的摘要，以及模型寫的分析報告。計算用的是和「統計分析」頁面同一套引擎，數字和網頁上看到的一樣；加上 `?report=false` 就只回統計量、不用到模型。

```bash
curl http://localhost:8686/gateway/stats/analyze -H "Authorization: Bearer <API_KEY>" -H "Content-Type: text/csv" --data-binary @data.csv
```

欄位說明與各語言範例在「API 串接說明」頁面的「統計分析模式」一節。

### 7. 安裝成 App（手機、平板與桌面）
網頁可以安裝成 App：有自己的圖示與視窗、不顯示網址列，手機上左側的對話清單會改成可收合的抽屜。按右上角的 **📲 安裝 App**，瀏覽器支援時會直接跳出安裝視窗，否則會顯示該瀏覽器的操作步驟：

| 裝置 | 做法 |
|---|---|
| iPhone／iPad（Safari） | 分享 → **加入主畫面** |
| Android（Chrome） | ⋮ → **加到主畫面**（或「安裝應用程式」） |
| 電腦 Edge | ⋯ → 應用程式 → **將此網站安裝為應用程式** |
| 電腦 Chrome | ⋮ → 投放、儲存及分享 → **將網頁安裝為應用程式** |

- App 只是網頁的外殼，仍然要連得到伺服器（同一個區網，或透過 Tailscale）；伺服器關機或暫停 AI 時無法使用。
- 用 `http://<伺服器IP>:8686` 這種未加密網址時，瀏覽器不會主動跳出安裝提示，但照上表手動加入主畫面一樣可以用。
- iPhone 上加入主畫面的 App 與 Safari 的資料是分開的，第一次開啟要在 **⚙ 設定** 重新輸入 API Key。

## 外網連線

**方案 A：Tailscale（建議）**
- 安裝時加上 `-WithTailscale`，在伺服器與外出用的電腦都登入同一個 Tailscale 帳號。
- 連線位址改用 Tailscale 提供的 IP（`100.x.x.x`），例如 `http://100.x.x.x:8686`。
- 連線經過加密，也不需要在路由器設定轉發。

**方案 B：路由器轉發連接埠**
- 在路由器把外部 TCP 8686 轉發到伺服器的區網 IP。
- ⚠️ 這個方式走 HTTP，**API Key 與上傳的影片都沒有加密**，只建議短期或測試使用。
- 閘道會封鎖同一個 IP 連續 10 次錯誤的嘗試，鎖定 15 分鐘。
- 下載與刪除模型等管理功能只允許在伺服器本機操作。

## 疑難排解

| 狀況 | 檢查方式 |
|---|---|
| 網頁打不開 | `Get-Service LocalAiGateway` 確認服務是否為 Running；閘道紀錄在 `C:\AiLocal\gateway\logs` |
| 回應「無法連線到 Ollama」 | 查看 `C:\AiLocal\ollama.log`；在「工作排程器」確認 `AiLocal-Ollama` 正在執行 |
| 回答很慢 | 執行 `ollama ps` 查看 GPU 使用比例。低於 100% 表示模型太大，部分在系統記憶體跑 |
| VS Code 模型選單沒有 AiLocal | 確認 VS Code 是 1.122 以上，重新執行 `setup-vscode.cmd` 後重開 VS Code；畫面提示 `chatLanguageModels.json` 不是標準 JSON 時，改用「Chat: Manage Language Models」手動加入 Custom Endpoint |
| 沒有「專案開發」模式或「… 專案開發」模型 | 模式：用 VS Code 開啟的是專案資料夾（裡面要有 `.github/agents/project-dev.agent.md`）。模型：在伺服器重新執行 `install.cmd` 建立 `-agent` 版本，再執行一次 `setup-vscode.cmd` |
| Agent 只回文字、不動手改檔 | 模式要選 Agent 或專案開發（不是 Ask）；模型要選 AiLocal 群組裡的（都支援工具呼叫）；還是不動手就換「… 專案開發」模型，並把要改的檔案和內容講具體 |
| 旅遊剪輯顯示找不到 FFmpeg | 執行 `.\install.ps1 -SkipModels -UpdateFfmpeg`，或在設定檔的 `Travel.FfmpegPath` 指定 ffmpeg.exe |
| 輸出影片很慢 | 左下角顯示「編碼：CPU」時，把 NVIDIA 驅動更新到 610 版以上即可改用硬體編碼 |
| 「AI 看畫面」失敗 | 看畫面的模型要支援圖片（選單中有 🖼 標示的模型） |
| Excel 讀不進來 | 瀏覽器需要能連到 cdn.sheetjs.com；或在 Excel 另存成 CSV（UTF-8 或 Big5 都可以） |
| 健康檢查 | 開啟 `http://localhost:8686/health` |
| 安裝紀錄 | `C:\AiLocal\install.log` |

## 設定檔

`C:\AiLocal\gateway\appsettings.Production.json`，修改後重新啟動服務：`Restart-Service LocalAiGateway`。

```json
{
  "Urls": "http://0.0.0.0:8686",
  "Gateway": {
    "ApiKeys": ["sk-local-xxx", "可以放多組，分給不同電腦"],
    "AllowLocalWithoutKey": true,
    "AllowedOrigins": ["*"]
  },
  "Travel": {
    "WorkDirectory": "C:\\AiLocal\\travel",
    "FfmpegPath": "",
    "FontFile": "",
    "TitleFontFile": "",
    "MaxUploadMB": 8192,
    "MinFreeGB": 5,
    "UseNvenc": true
  }
}
```

| Travel 設定 | 說明 |
|---|---|
| `WorkDirectory` | 旅遊剪輯的專案、素材與成品存放位置 |
| `FfmpegPath` | ffmpeg.exe 或所在資料夾；空白時自動找 `C:\AiLocal\ffmpeg\bin` 與 PATH |
| `FontFile`、`TitleFontFile` | 字幕與片頭標題字型檔；空白時用微軟正黑體 |
| `MaxUploadMB` | 單一檔案上傳上限 |
| `MinFreeGB` | 上傳時磁碟至少保留的空間 |
| `UseNvenc` | 有 NVIDIA 顯示卡時使用硬體編碼（測試失敗會自動改用 CPU） |

Ollama 的參數（上下文長度、模型保留時間等）在 `C:\AiLocal\ollama\start-ollama.cmd`。AiLocal 把上下文長度設為 16384（Ollama 在顯示記憶體不到 24GB 時預設只有 4096），長文件、統計報告與剪輯腳本比較不會被截斷。
