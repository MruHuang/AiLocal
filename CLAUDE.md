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

## 開發慣例

- 介面文字與文件用繁體中文。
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

## 目前進度（2026-12-23）

已完成並合併到 main：

- 模型更新：qwen3.5:9b（主力，看得懂圖片）、qwen3.6:35b-a3b、gemma4:12b-it-qat、gpt-oss:20b、qwen3-embedding:0.6b；自動補完維持 qwen2.5-coder:1.5b-base（較新的模型在 Ollama 上不支援 FIM）。
- 旅遊剪輯與統計分析兩個新頁面；對話頁支援圖片與截圖、思考模式切換、統計分析師角色。
- 安裝程式：FFmpeg 下載與 SHA256 驗證、Ollama 版本檢查、設定檔合併；解除安裝預設保留旅遊專案（加 `-RemoveTravel` 才刪）。

下一步（要在伺服器實機確認）：

1. 執行 `install.cmd`，確認整個安裝流程：Ollama 自動更新、模型下載、FFmpeg 9.1 下載與校驗、閘道服務啟動。
2. 旅遊剪輯用真實影片跑一次 ①～④：確認 NVENC 硬體編碼（側欄顯示的編碼方式）、FFmpeg 9.1 正式版、iPhone HEIC 照片能不能讀。
3. 用真實模型檢查品質：qwen3.5:9b 看畫面的描述與評分、剪輯腳本 JSON 是否穩定、統計報告內容；必要時調整提示詞或 `models.json`。
4. 依伺服器的顯示記憶體檢討模型選擇（安裝程式目前只依系統記憶體略過模型）。
5. .NET 8 已於 2026-11-10 停止支援，建議另外升級到 .NET 10（csproj、`install.ps1` 的 SDK 下載、CI）。
6. Continue 擴充已停止開發（最後版本 2.0.0），之後可能需要替代方案。
