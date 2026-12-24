# AiLocal — 給 Claude Code 的專案說明

Claude Code 每次開啟本專案都會自動讀這份檔案。內容是架構、慣例、測試方式，以及目前進度與下一步，換一台電腦也能接續工作。使用者以繁體中文溝通。

## 專案概要

Windows 一鍵安裝的本地 LLM 伺服器，給 .NET 與網頁前端開發使用：

- **Ollama** 免安裝版：`C:\AiLocal\ollama`，排程 `AiLocal-Ollama`，只聽 `127.0.0.1:11434`；參數在 `start-ollama.cmd`（上下文 16384、KV q8_0、最多同時載入 3 個模型）。
- **閘道** `src/LocalAiGateway`（.NET 8，Windows 服務 `LocalAiGateway`，`:8686`）：API Key 驗證（本機可免 Key）、錯誤次數鎖定、CORS、轉送 `/v1/*` 與 `/api/*` 到 Ollama、提供網頁。
- **網頁** `wwwroot`：對話 `index.html`、旅遊剪輯 `travel.html`、統計分析 `stats.html`。
- **安裝** `install.ps1`（`install.cmd` 以系統管理員執行）、`uninstall.ps1`、`scripts/setup-vscode.ps1`（產生 Continue 擴充設定）。
- **模型目錄** `models.json`：`role`（main、autocomplete、embed、coder-max、general、reasoning、coder）決定網頁、旅遊剪輯、統計分析與 VS Code 的預設模型；`minRamGB` 讓安裝程式略過記憶體不夠的模型；`retired` 是被取代的舊模型（只提示 `ollama rm`，不自動刪）；Ollama 低於 `minOllamaVersion` 時安裝程式會自動更新。

## 主要檔案

| 路徑 | 內容 |
|---|---|
| `src/LocalAiGateway/Program.cs` | 啟動、驗證、轉送 Ollama、靜態檔（`Cache-Control: no-cache`） |
| `CatalogEndpoints.cs`、`OllamaApi.cs` | `/gateway/catalog`（models.json）、`/gateway/models`（已安裝模型與 capabilities）；呼叫 Ollama 的共用程式 |
| `Travel/TravelEndpoints.cs` | `/gateway/travel/*` API；素材與成品經 `/travel-media/*`（HMAC token） |
| `Travel/TravelStore.cs`、`TravelJobs.cs` | 專案存成 JSON；分析、腳本、輸出在背景工作執行（可取消） |
| `Travel/TravelService.*.cs` | Media（上傳、ffprobe、縮圖、EXIF）、Analyze（看圖模型評分）、Plan（AI 或依分數排腳本）、Render（FFmpeg 輸出） |
| `Travel/FfmpegTools.cs`、`ExifReader.cs` | 執行 FFmpeg、偵測 NVENC、讀取照片拍攝時間與方向 |
| `wwwroot/common.js` | 頁面共用模組：設定、API、`streamChat`（原生 `/api/chat`，可控制 `think`）、模型挑選 |
| `wwwroot/stats-core.js` | 統計引擎（純函式、無 DOM）：表格解析、統計、自動摘要、給 AI 的提示 |
| `tests/stats-core.test.mjs` | 統計引擎單元測試（不需套件） |
| `docs/ROADMAP.md` | 接下來的功能規劃與順序（階段 0～5）、伺服器硬體與模型分工 |

## 開發慣例

- 介面文字與文件用繁體中文。
- 這個 repo 是公開的：伺服器 IP、API Key、帳密、token 一律不寫進檔案或 commit。
- 前端用原生 ES module，不用框架、不加全域變數；使用者資料用 `textContent` 或 `escapeHtml`，Markdown 一律經 DOMPurify。圖表是自繪 SVG：有鍵盤操作與表格檢視，配色在 `style.css` 的 `--chart-*`（淺色、深色各一組）。
- `.ps1` 必須是 **UTF-8 含 BOM**，而且要能在 Windows PowerShell 5.1 執行；`.cmd`、`.ps1` 由 `.gitattributes` 在 checkout 時轉成 CRLF。
- 統計數字一律由 `stats-core.js` 計算，AI 只負責解讀與撰寫報告。改了統計引擎就跑單元測試。
- 旅遊剪輯的 FFmpeg 參數在 `TravelService.Render.cs`：有 NVIDIA 時用 `h264_nvenc`（驅動 610 以上），失敗自動改用 `libx264`。FFmpeg 9.x 已移除 `-filter_complex_script`，濾鏡字串直接放在 `-filter_complex`。
- 提示詞：看畫面在 `TravelService.Analyze.cs`、剪輯腳本在 `TravelService.Plan.cs`、統計報告是 `stats-core.js` 的 `REPORT_SYSTEM_PROMPT`。
- 伺服器設定在 `C:\AiLocal\gateway\appsettings.Production.json`（`Gateway`、`Travel` 區段）；安裝程式會合併並保留既有內容。

## 建置與測試

```powershell
dotnet build src/LocalAiGateway -c Release
dotnet build samples/csharp -c Release
node tests/stats-core.test.mjs
Get-ChildItem src/LocalAiGateway/wwwroot -Filter *.js | ForEach-Object { node --check $_.FullName }
```

CI（`.github/workflows/build.yml`）在 push 到 main 與 PR 時執行上面這些檢查，並用 Windows PowerShell 解析所有 `.ps1`。

2026-12 的功能是在沒有 Ollama 與 NVIDIA 的開發機上驗證的：用 Python 標準函式庫寫的模擬 Ollama（回應 `/api/tags`、`/api/show`、`/api/chat`）、發行到暫存資料夾的閘道（環境變數 `Gateway__OllamaUrl`、`Travel__WorkDirectory`、`Travel__FfmpegPath`），再以 DevTools protocol 操作 headless Edge 實測三個頁面。這些測試腳本沒有放進專案；在伺服器上可以直接用真的 Ollama 測。

## 目前進度（2026-12-24）

已完成並合併到 main：

- 模型更新：qwen3.5:9b（主力，看得懂圖片）、qwen3.6:35b-a3b、gemma4:12b-it-qat、gpt-oss:20b、qwen3-embedding:0.6b；自動補完維持 qwen2.5-coder:1.5b-base（較新的模型在 Ollama 上不支援 FIM）。
- 旅遊剪輯與統計分析兩個新頁面；對話頁支援圖片與截圖、思考模式切換、統計分析師角色。
- 安裝程式：FFmpeg 下載與 SHA256 驗證、Ollama 版本檢查、設定檔合併；解除安裝預設保留旅遊專案（加 `-RemoveTravel` 才刪）。
- 伺服器已安裝完成，其他電腦的 VS Code（Continue）已連上。
- 網頁的複製功能：從外部以 http 連線（沒有 Clipboard API）時改用 execCommand，對話框開著時也能複製；仍失敗就開「請手動複製」視窗。對話頁每則回答下方新增「複製」（複製回答的 Markdown，不含思考過程）。
- 安裝程式改用實際安裝的記憶體容量（`Win32_PhysicalMemory`）判斷要裝哪些模型；原本用扣掉內顯與保留記憶體後的數字，32GB 可能被判成 31GB 而跳過 qwen3.6:35b-a3b。

伺服器硬體：RTX 4070 Ti（12GB）、Ryzen 7 9800X3D、系統記憶體 16 或 32GB（待確認）。一律從外部連線。

**接下來的功能與順序在 [docs/ROADMAP.md](docs/ROADMAP.md)**：階段 0 外部連線安全 → 1 開發工具（.NET 10、VS Code 內建 Agent 取代 Continue、Agent 專用模型版本）→ 2 共用基礎（背景佇列、來源連接、續傳上傳、同步工具）→ 3 影片素材庫 → 4 專案分析 → 5 MCP 與 API 整合。

另外要在伺服器實機確認：

1. 開工前先 `git status`：伺服器上如果有沒推上 GitHub 的修改（例如提供 `/setup-vscode.ps1` 下載），先 commit 推上來。
2. 旅遊剪輯用真實影片跑一次 ①～④：確認 NVENC 硬體編碼（側欄顯示的編碼方式）、FFmpeg 9.1 正式版、iPhone HEIC 照片能不能讀。
3. 用真實模型檢查品質：qwen3.5:9b 看畫面的描述與評分、剪輯腳本 JSON 是否穩定、統計報告內容；必要時調整提示詞或 `models.json`。
4. 記憶體如果是 32GB，確認 qwen3.6:35b-a3b 有裝（`install.log` 有「跳過」就在伺服器執行 `C:\AiLocal\ollama\ollama.exe pull qwen3.6:35b-a3b`，再重跑各台的 setup-vscode）。
