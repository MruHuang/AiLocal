# AiLocal — Claude 工作筆記

本機 AI 模型伺服器：Ollama（127.0.0.1:11434）+ .NET 8 閘道 `LocalAiGateway`（:8686，API Key、網頁介面、OpenAI 相容 API）。架構與使用方式見 [README.md](README.md)。

## 本機環境（這台電腦）

- GPU：NVIDIA RTX 4070 SUPER 12GB（另有 AMD 內顯，Ollama 會自動略過）
- 系統記憶體：31 GB → 安裝程式會依 `minRamGB` 判斷，跳過 `qwen3-coder:30b`（需要 32GB）
- C 槽約 358 GB 可用
- 沒有安裝 `gh` CLI 和系統層級的 .NET SDK；安裝程式會把 .NET 8 SDK 放在 `C:\AiLocal\.dotnet-sdk`
- 使用者的 GitHub 帳號是 MruHuang，git email 是 mruskylink@gmail.com

## 安裝狀態（2026-10-17 20:40 的紀錄）

- 2026-10-17 20:09～20:35 用系統管理員身分執行並**全部完成**：
  `install.ps1 -Models qwen2.5-coder:14b,qwen2.5-coder:1.5b-base,nomic-embed-text`
- 驗證通過：3 個模型、`LocalAiGateway` 服務 Running、`/health` 正常、聊天測試成功（qwen2.5-coder:14b 100% GPU）、VS Code Continue 已設定
- 區網位址：http://192.168.x.x:8686
- 防火牆：使用者選擇照原腳本，對所有網路類型開放 TCP 8686
- 2026-10-17 20:43～21:28 再執行 `install.ps1 -SkipVSCode -Models qwen3:14b,deepseek-r1:14b,gpt-oss:20b`：三個模型都裝好，聊天測試通過（gpt-oss:20b 約 27% 在 CPU、73% 在 GPU）
- 同一次執行也部署了閘道修正：回應補上 `charset=utf-8`（修正 PowerShell 5.1 中文亂碼），已驗證有效
- 目前沒裝：`qwen3-coder:30b`（記憶體不足 32GB，安裝程式會自動略過）、`llama3.1:8b`（使用者沒選）

**接手時請先確認目前狀態**（上面的資訊可能已經過時）：

```powershell
Get-Content C:\AiLocal\install.log -Tail 30 -Encoding UTF8
Get-Service LocalAiGateway
Invoke-RestMethod http://localhost:8686/health
Invoke-RestMethod http://127.0.0.1:11434/api/tags | % models | select name
```

也可以看桌面上的 `AiLocal-安裝結果.txt`（監控腳本跑完後才會產生）。

## 背景監控腳本

- `C:\Users\mrusk\AiLocal-watch.ps1`（不在這個 repo 裡），在一個縮小的 PowerShell 視窗中執行
- 它會等 `install.log` 出現「安裝完成」或 transcript 結束，最多等 4 小時，然後驗證以下項目：Ollama 模型清單、服務狀態、`/health`、一次 `qwen2.5-coder:14b` 中文聊天
- 結果寫到 `%USERPROFILE%\Desktop\AiLocal-安裝結果.txt`，接著跳出通知、開啟結果檔；全部通過時還會開啟 http://localhost:8686
- 結果檔中標示 `[X]` 的項目就是失敗的項目

## 待辦

1. ~~確認安裝和驗證都通過~~（2026-10-17 已完成）；日後出問題看 `C:\AiLocal\install.log`、`C:\AiLocal\ollama.log`、`C:\AiLocal\gateway\logs`
2. ~~補裝其他模型~~（2026-10-17 已完成）
3. 測試 VS Code Continue 擴充（側欄對話、Tab 自動補完）
6. 2026-10-18 已部署網頁聊天的「🌐 聯網搜尋」（使用者要求由伺服器自己抓，不用第三方 API）
   - 閘道 `POST /gateway/web/search`（抓 DuckDuckGo HTML 結果頁，不是正式 API，日後可能失效）、`POST /gateway/web/fetch`（下載網頁轉純文字，優先取 `<main>/<article>`）
   - `web` HttpClient 的 ConnectCallback 會擋內部網路位址（SSRF 防護）
   - 前端 `app.js` 跑工具呼叫迴圈（最多 4 輪）。qwen2.5-coder 會把工具呼叫寫成內文 JSON，要另外解析；deepseek-r1 雖回報支援 tools 但不會呼叫，所以直接走「先搜尋再回答」；其他模型如果沒查就回「無法上網」也會改走這個流程
   - 實測：qwen3 / qwen2.5-coder / deepseek-r1 / gpt-oss 都能查到資料並附上來源
5. 2026-10-18 已部署服務開關（遊戲模式），實測通過：暫停後顯示卡用量從約 10GB 降到 1.1GB（桌面本身），等 90 秒 Ollama 也沒有被排程工作重新啟動；啟動約 5 秒
   - API：`GET /gateway/power`；`POST /gateway/power/{pause|resume|unload}`（只限 localhost）
   - 暫停 = 寫入 `C:\AiLocal\gateway\paused.flag` + 停用並結束 `AiLocal-Ollama` 排程工作 + 結束 ollama 程序；閘道對 /v1、/api 回應 503
   - 如果網頁打不開但需要恢復：刪除 `paused.flag`，再用系統管理員身分執行 `schtasks /Change /TN AiLocal-Ollama /ENABLE` 和 `schtasks /Run /TN AiLocal-Ollama`
4. 2026-10-18 已部署網頁教學 `guide.html`（側欄「📖 VS Code 連線教學」）；閘道的 `/setup-vscode.ps1` 會去掉 BOM 再提供腳本，讓其他電腦可以用一行 `& ([scriptblock]::Create((irm ...)))` 完成設定。已在隔離的 USERPROFILE 下實測成功

## 注意事項

- `install.ps1` 需要系統管理員權限，執行時會跳出 UAC 視窗，必須由使用者按「是」；提升權限後會在另一個視窗執行，Claude 看不到畫面，只能從 `install.log` 追蹤進度
- 用一般權限執行 `Get-ScheduledTask AiLocal-Ollama` 會顯示找不到，因為那是 SYSTEM 層級的排程工作，不代表沒建立
- Ollama 下載模型時會先預留完整大小的 `-partial` 檔案，所以從檔案大小看不出進度；要看下載進度，請改量網路流量
- `install.log` 裡 Ollama 剛啟動時出現的「作業已逾時」是重試過程，不是錯誤
- 只有 loopback（localhost / 127.0.0.1）算本機；在伺服器上開 `http://192.168.x.x:8686` 也需要 API Key。帶錯 Key 10 次會鎖定該 IP 15 分鐘（鎖定紀錄存在記憶體，重啟服務就會清除）；2026-10-18 已修正成沒帶 Key 不計入
- 2026-10-18 `appsettings.Production.json` 共有 4 組 Key：原本那組（同 `API_KEY.txt`）+ 使用者要求新增的 3 組。`install.ps1` 已改成重跑時保留所有 Key 和其他設定（原本只留第一組）
- 用 PowerShell 5.1 以系統管理員身分改這個 JSON 時，`Get-Content` 讀到的字串帶有 PSPath 等屬性，`ConvertTo-Json` 會把它序列化成物件；要先 `.Trim()` 轉成純字串，或直接手寫 JSON
- 公網 IP 是 x.x.x.x；閘道紀錄裡出現這個 IP 的 401，通常是使用者自己用外網網址開網頁、沒帶 Key
- `API_KEY.txt` 和 `appsettings.Production.json` 只有系統管理員和 SYSTEM 能讀取；從本機連線（localhost）不需要 API Key
- 使用者以繁體中文溝通
