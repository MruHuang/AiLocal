# AiLocal — 本地 AI 模型伺服器

在自己的 Windows 電腦（建議 NVIDIA RTX 12GB 以上）架設本地大型語言模型，專為 **.NET（C# / VB.NET / ASP.NET）** 與 **網頁前端（HTML / JS）** 開發使用，完整支援繁體中文。

- 一鍵安裝，不需手動安裝或設定伺服器
- 多模型切換：Qwen Coder、Qwen3、DeepSeek R1、GPT-OSS、Llama
- 內建網頁聊天介面（串流回覆、程式碼標色、附加檔案、對話紀錄）
- VS Code 側欄對話 + 自動補完（Continue 擴充）
- OpenAI 相容 API，C# / JS 程式可直接呼叫
- API Key 驗證，可從區網或外網連線

```
VS Code (Continue) ─┐
網頁聊天介面 ───────┼─> AiLocal 閘道 :8686 ──> Ollama 127.0.0.1:11434 ──> 模型 (GPU)
你的 .NET / JS 程式 ┘   (API Key、CORS、紀錄)     (只限本機，不對外)
```

## 安裝

1. 安裝最新 NVIDIA 顯示卡驅動程式。
2. 下載本專案：`git clone https://github.com/MruHuang/AiLocal.git`，或在 GitHub 點 **Code → Download ZIP** 後解壓縮。
3. **雙擊 `install.cmd`**，出現系統管理員權限提示時按「是」。

安裝程式會自動完成以下步驟：

| 步驟 | 內容 |
|---|---|
| Ollama | 下載免安裝版到 `C:\AiLocal\ollama`，設定開機自動啟動（不需登入） |
| 模型 | 依 `models.json` 下載，並依系統記憶體大小自動略過跑不動的模型 |
| 閘道 | 自動下載 .NET 8 SDK（只放在 `C:\AiLocal`）並建置，註冊為 Windows 服務 `LocalAiGateway` |
| 安全 | 產生隨機 API Key，存放於 `C:\AiLocal\API_KEY.txt` |
| 防火牆 | 只開放 TCP 8686 |
| VS Code | 安裝 Continue 擴充並寫入設定 |

所有模型全部下載約 **67 GB**，第一次安裝依網速需要 30 分鐘到數小時。中途中斷的話，重新執行 `install.cmd` 即可接續，已下載的模型不會重新下載。

### 進階參數（PowerShell）

```powershell
.\install.ps1 -InstallDir D:\AiLocal       # 改安裝位置（路徑請勿含中文）
.\install.ps1 -Port 9000                   # 改連接埠
.\install.ps1 -SkipModels                  # 只更新程式
.\install.ps1 -UpdateOllama                # 更新 Ollama
.\install.ps1 -WithTailscale               # 加裝 Tailscale（外網連線建議用法）
.\install.ps1 -Models qwen2.5-coder:14b,qwen2.5-coder:1.5b-base   # 只裝指定模型
```

**更新**：`git pull` 後重新執行 `install.cmd`。模型與 API Key 都會保留。
**移除**：雙擊 `uninstall.cmd`，模型會保留；要連模型一起刪除，請執行 `uninstall.ps1 -RemoveAll`。

## 模型說明（RTX 4070 SUPER 12GB）

| 模型 | 用途 | 大小 | 速度 |
|---|---|---|---|
| **qwen2.5-coder:14b** | **主力**：.NET / 網頁程式 + 中文 | 9 GB | 快（全在 GPU） |
| qwen2.5-coder:1.5b-base | VS Code 自動補完 | 1 GB | 極快 |
| nomic-embed-text | VS Code 專案索引 | 0.3 GB | — |
| qwen3:14b | 一般中文問答、文件撰寫 | 9.3 GB | 快 |
| qwen3-coder:30b | 品質最高的程式模型（需系統記憶體 32GB） | 19 GB | 中（部分放系統記憶體） |
| gpt-oss:20b | OpenAI 開源模型，推理強 | 14 GB | 中 |
| deepseek-r1:14b | 先思考再回答，適合除錯與演算法 | 9 GB | 中（思考時間長） |
| llama3.1:8b | 英文為主，中文較弱 | 4.9 GB | 快 |

> 說明：DeepSeek 完整版（V3 / R1 671B）無法在家用電腦執行，這裡安裝的是 R1 蒸餾版。

新增模型：在伺服器上執行 `ollama pull <模型名稱>`，網頁介面與 API 會自動列出。
移除模型：執行 `ollama rm <模型名稱>`。

## 使用方式

### 1. 網頁介面
- 伺服器本機：開啟 `http://localhost:8686`，不需要 API Key。
- 其他電腦：開啟 `http://<伺服器IP>:8686`，點 **⚙ 設定** 輸入 API Key。
- 上方可切換**模型**與**角色**（.NET 專家／前端專家／SQL 專家／一般助理／自訂）。
- **🌐 聯網搜尋**：勾選後模型可以上網查資料再回答（最新版本、新聞、天氣等）。由伺服器自己搜尋（DuckDuckGo）與讀取網頁，不需要帳號或第三方 API Key；回答上方會列出搜尋與讀取過的網頁。qwen3、gpt-oss 會自己判斷何時搜尋；deepseek-r1 等不擅長工具呼叫的模型則改為先搜尋再回答。伺服器只會讀取公開網址，不會存取區網或本機位址。
- **服務開關（遊戲模式）**：在伺服器本機開啟網頁時，左側會出現開關。
  - **⏸ 暫停 AI**：卸載模型並停止 Ollama，完全釋放顯示卡；暫停期間其他電腦的請求會收到「已暫停」，重新開機也維持暫停。
  - **▶ 啟動 AI**：約 5～30 秒恢復。
  - **釋放顯示卡記憶體**：只把模型移出顯示卡，服務繼續運作（模型閒置 30 分鐘也會自動釋放）。

### 2. VS Code
在伺服器本機已自動設定完成。其他電腦請開啟網頁介面左側的 **📖 VS Code 連線教學**（`http://<伺服器IP>:8686/guide.html`），輸入 API Key 後複製一行 PowerShell 指令執行即可，不需要下載本專案；或雙擊 `scripts\setup-vscode.cmd`，輸入伺服器位址與 API Key。

| 操作 | 功能 |
|---|---|
| 左側欄 Continue 圖示 | 開啟對話視窗，上方下拉選單可切換模型 |
| 選取程式碼後按 `Ctrl+L` | 把程式碼帶入對話詢問 |
| 選取程式碼後按 `Ctrl+I` | 直接要求 AI 修改這段程式 |
| 打字時 | 自動補完建議，按 `Tab` 接受 |
| 對話中輸入 `@codebase` | 詢問整個專案的程式碼 |

### 3. 程式呼叫（OpenAI 相容）
- Base URL：`http://<伺服器>:8686/v1`
- API Key：`C:\AiLocal\API_KEY.txt` 的內容
- 範例：[samples/csharp](samples/csharp)（OpenAI SDK 與 HttpClient 兩種寫法）、[samples/js](samples/js)（原生 fetch 串流）

```bash
curl http://localhost:8686/v1/chat/completions -H "Authorization: Bearer <API_KEY>" -H "Content-Type: application/json" \
  -d "{\"model\":\"qwen2.5-coder:14b\",\"messages\":[{\"role\":\"user\",\"content\":\"你好\"}]}"
```

## 外網連線

**方案 A：Tailscale（建議）**
- 安裝時加上 `-WithTailscale`，在伺服器與外出用的電腦都登入同一個 Tailscale 帳號。
- 連線位址改用 Tailscale 提供的 IP（`100.x.x.x`），例如 `http://100.x.x.x:8686`。
- 連線經過加密，也不需要在路由器設定轉發。

**方案 B：路由器轉發連接埠**
- 在路由器把外部 TCP 8686 轉發到伺服器的區網 IP。
- ⚠️ 這個方式走 HTTP，**API Key 沒有加密**，只建議短期或測試使用。
- 閘道會封鎖同一個 IP 連續 10 次錯誤的嘗試，鎖定 15 分鐘。
- 下載與刪除模型等管理功能只允許在伺服器本機操作。

## 疑難排解

| 狀況 | 檢查方式 |
|---|---|
| 網頁打不開 | `Get-Service LocalAiGateway` 確認服務是否為 Running；閘道紀錄在 `C:\AiLocal\gateway\logs` |
| 回應「無法連線到 Ollama」 | 查看 `C:\AiLocal\ollama.log`；在「工作排程器」確認 `AiLocal-Ollama` 正在執行 |
| 回答很慢 | 執行 `ollama ps` 查看 GPU 使用比例。低於 100% 表示模型太大，部分在系統記憶體跑 |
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
  }
}
```

Ollama 的參數（上下文長度、模型保留時間等）在 `C:\AiLocal\ollama\start-ollama.cmd`。
