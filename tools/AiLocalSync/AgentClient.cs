using System.Collections.Concurrent;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AiLocalSync;

/// <summary>
/// 主動連到閘道的 WebSocket（/gateway/sync/agent），收到請求就交給 <see cref="FileService"/>，把結果送回去。
/// 斷線會自動重連；API Key 被拒絕時直接停止（一直重試會讓閘道把這台電腦的 IP 鎖住）。
/// </summary>
public sealed class AgentClient(SyncConfig config, string? apiKey, FileService files, IReadOnlyList<SyncRoot> roots, SyncLimits limits, Action<string> log,
    CheckService? checks = null, IReadOnlyCollection<string>? runnableFolders = null, MediaService? media = null, AppService? apps = null)
{
    public const int ProtocolVersion = 1;

    /// <summary>伺服器接受連線（收到 welcome）時呼叫；桌面版用來知道資料夾已經可以用了。</summary>
    public Action? OnConnected { get; set; }
    private const int MaxMessageBytes = 8 * 1024 * 1024;
    private static readonly JsonSerializerOptions Json = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    public static Uri AgentUri(string server)
    {
        if (!Uri.TryCreate(server.Trim().TrimEnd('/'), UriKind.Absolute, out var uri) || (uri.Scheme != "http" && uri.Scheme != "https"))
            throw new ArgumentException("伺服器網址要以 http:// 或 https:// 開頭，例如 http://192.168.1.10:8686");
        var builder = new UriBuilder(uri) { Scheme = uri.Scheme == "https" ? "wss" : "ws", Path = uri.AbsolutePath.TrimEnd('/') + "/gateway/sync/agent" };
        return builder.Uri;
    }

    /// <summary>一直執行到被取消。回傳 false 表示遇到重試也沒用的錯誤（Key 錯誤、被鎖定）。</summary>
    public async Task<bool> RunAsync(CancellationToken ct)
    {
        var uri = AgentUri(config.Server);
        var delay = 2;
        while (!ct.IsCancellationRequested)
        {
            using var ws = new ClientWebSocket();
            ws.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
            ws.Options.CollectHttpResponseDetails = true;
            if (!string.IsNullOrEmpty(apiKey)) ws.Options.SetRequestHeader("Authorization", "Bearer " + apiKey);
            try
            {
                using (var connect = CancellationTokenSource.CreateLinkedTokenSource(ct))
                {
                    connect.CancelAfter(TimeSpan.FromSeconds(15));
                    await ws.ConnectAsync(uri, connect.Token);
                }
                await SendAsync(ws, new SemaphoreSlim(1, 1), Hello(), ct);
                delay = 2;
                if (!await ReceiveLoopAsync(ws, ct)) return false;
                log("連線中斷，準備重新連線");
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException or HttpRequestException)
            {
                switch (ws.HttpStatusCode)
                {
                    case HttpStatusCode.Unauthorized:
                        log("伺服器拒絕連線：API Key 錯誤或沒有設定。請執行 AiLocalSync setup 重新輸入（不會自動重試，避免被鎖定）");
                        return false;
                    case HttpStatusCode.Forbidden:
                        log("伺服器拒絕連線：API Key 不正確（伺服器本機也一樣，有帶 Key 就必須是對的）。請執行 AiLocalSync setup 重新輸入");
                        return false;
                    case HttpStatusCode.TooManyRequests:
                        log("伺服器暫時鎖定了這台電腦（Key 錯太多次），請 15 分鐘後再試");
                        return false;
                    case HttpStatusCode.NotFound:
                        log("伺服器沒有 /gateway/sync/agent，AiLocal 伺服器需要更新到支援資料夾連線的版本");
                        return false;
                }
                log($"連不上伺服器（{Describe(ex)}），{delay} 秒後重試");
            }
            try { await Task.Delay(TimeSpan.FromSeconds(delay), ct); } catch (OperationCanceledException) { break; }
            delay = Math.Min(delay * 2, 60);
        }
        return true;
    }

    private JsonObject Hello() => new()
    {
        ["type"] = "hello",
        ["protocol"] = ProtocolVersion,
        ["deviceId"] = config.DeviceId,
        ["deviceName"] = config.DeviceName,
        ["version"] = typeof(AgentClient).Assembly.GetName().Version?.ToString(3),
        // 只送名稱與是否可寫，不把本機的完整路徑告訴伺服器
        ["folders"] = new JsonArray(roots.Select(r => (JsonNode)new JsonObject
        {
            ["name"] = r.Name, ["writable"] = r.Writable,
            ["allowRun"] = runnableFolders?.Contains(r.Name, StringComparer.OrdinalIgnoreCase) == true
        }).ToArray()),
        // 這個版本支援的額外操作；舊版閘道會忽略
        ["features"] = new JsonArray(new[] { checks is null ? null : "check", media is null ? null : "media", apps is null ? null : "app" }.Where(f => f is not null).Select(f => (JsonNode)f!).ToArray()),
        ["limits"] = new JsonObject { ["maxFileBytes"] = limits.MaxFileBytes, ["maxListEntries"] = limits.MaxListEntries }
    };

    // 回傳 false：伺服器要求這個程式離線，重連也沒用
    private async Task<bool> ReceiveLoopAsync(ClientWebSocket ws, CancellationToken ct)
    {
        var sendLock = new SemaphoreSlim(1, 1);
        var slots = new SemaphoreSlim(4, 4); // 同時處理的請求數
        var buffer = new byte[64 * 1024];
        // 執行中的檢查：閘道送 cancel（網頁按了停止）或連線中斷時要能中止，不讓指令白跑
        var running = new ConcurrentDictionary<string, CancellationTokenSource>();
        using var connection = CancellationTokenSource.CreateLinkedTokenSource(ct);
        try
        {
        using var message = new MemoryStream();
        while (ws.State == WebSocketState.Open)
        {
            var result = await ws.ReceiveAsync(buffer, ct);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                var reason = ws.CloseStatusDescription;
                try { await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None); } catch { /* 對方已經斷線 */ }
                switch (reason)
                {
                    case "replaced": log("同一份設定檔在另一個視窗或另一台電腦連線了，這個程式結束（每台電腦要用各自的設定檔）"); return false;
                    case "too many devices": log("伺服器上同一把 Key 連線的裝置太多，請先關掉不用的"); return false;
                    case "invalid hello": log("伺服器不接受這個版本的工具，請更新 AiLocalSync 或伺服器"); return false;
                }
                return true;
            }
            message.Write(buffer, 0, result.Count);
            if (message.Length > MaxMessageBytes)
            {
                await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "message too big", CancellationToken.None);
                return true;
            }
            if (!result.EndOfMessage) continue;

            JsonDocument doc;
            try { doc = JsonDocument.Parse(message.ToArray()); }
            catch (JsonException) { message.SetLength(0); continue; }
            message.SetLength(0);

            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("type", out var type) && type.ValueKind == JsonValueKind.String && type.GetString() == "welcome")
            {
                log($"已連線到 {new Uri(config.Server).Authority}，裝置「{config.DeviceName}」開放 {roots.Count} 個資料夾。按 Ctrl+C 結束");
                doc.Dispose();
                OnConnected?.Invoke();
                continue;
            }
            if (root.ValueKind == JsonValueKind.Object && root.TryGetProperty("type", out type) && type.ValueKind == JsonValueKind.String && type.GetString() == "cancel")
            {
                if (root.TryGetProperty("id", out var target) && target.ValueKind == JsonValueKind.String && running.TryGetValue(target.GetString()!, out var toCancel))
                    try { toCancel.Cancel(); } catch (ObjectDisposedException) { /* 剛好結束 */ }
                doc.Dispose();
                continue;
            }
            var op = root.ValueKind == JsonValueKind.Object && root.TryGetProperty("op", out var opValue) && opValue.ValueKind == JsonValueKind.String ? opValue.GetString() : null;
            var isMedia = media is not null && MediaService.Handles(op);
            var isApp = apps is not null && AppService.Handles(op);
            if (isMedia || isApp || (checks is not null && CheckService.Handles(op)))
            {
                // 檢查可能跑好幾分鐘、上傳影片可能更久：不佔用讀寫檔案的名額（同一個資料夾同時只跑一組，由 CheckService 控制）
                var requestId = root.TryGetProperty("id", out var idValue) && idValue.ValueKind == JsonValueKind.String ? idValue.GetString()! : "";
                var cts = CancellationTokenSource.CreateLinkedTokenSource(connection.Token);
                running[requestId] = cts;
                _ = Task.Run(async () =>
                {
                    try
                    {
                        var reply = isMedia ? await media!.DispatchAsync(doc.RootElement, cts.Token)
                            : isApp ? await apps!.DispatchAsync(doc.RootElement, cts.Token)
                            : await checks!.DispatchAsync(doc.RootElement, cts.Token);
                        await SendAsync(ws, sendLock, reply, ct);
                    }
                    catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or ObjectDisposedException or IOException) { /* 連線已經斷了，結果送不回去 */ }
                    finally
                    {
                        running.TryRemove(new KeyValuePair<string, CancellationTokenSource>(requestId, cts));
                        cts.Dispose();
                        doc.Dispose();
                    }
                }, CancellationToken.None);
                continue;
            }

            await slots.WaitAsync(ct);
            _ = Task.Run(async () =>
            {
                try
                {
                    var reply = files.Dispatch(doc.RootElement);
                    await SendAsync(ws, sendLock, reply, ct);
                }
                catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or ObjectDisposedException or IOException) { /* 連線已經斷了，結果送不回去 */ }
                finally { doc.Dispose(); slots.Release(); }
            }, CancellationToken.None);
        }
        }
        finally { connection.Cancel(); }
        return true;
    }

    private static async Task SendAsync(WebSocket ws, SemaphoreSlim sendLock, JsonObject message, CancellationToken ct)
    {
        var bytes = Encoding.UTF8.GetBytes(message.ToJsonString(Json));
        await sendLock.WaitAsync(ct);
        try { await ws.SendAsync(bytes, WebSocketMessageType.Text, true, ct); }
        finally { sendLock.Release(); }
    }

    private static string Describe(Exception ex) =>
        ex is OperationCanceledException ? "逾時" : (ex.InnerException?.Message ?? ex.Message);
}
