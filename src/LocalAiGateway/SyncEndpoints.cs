using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http.Features;

namespace LocalAiGateway;

/// <summary>
/// 資料夾連線：使用者在自己的電腦執行 tools/AiLocalSync，由它主動連到 /gateway/sync/agent（WebSocket），
/// 網頁再透過 /gateway/sync/devices/* 讀寫那台電腦開放的資料夾。格式與安全模型見 docs/SYNC.md。
/// 閘道只負責轉送與「哪一把 Key 的裝置只有同一把 Key 能用」；路徑、唯讀、大小上限由工具端檢查。
/// </summary>
public static partial class SyncEndpoints
{
    private const int MaxMessageBytes = 8 * 1024 * 1024;
    private static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(30);
    // 檢查（建置、測試、開頁面）可能跑好幾分鐘。工具端整個請求最多 15 分鐘，這裡多等一分鐘讓結果送得回來
    private static readonly TimeSpan CheckTimeout = TimeSpan.FromMinutes(16);
    // 啟動專案：第一次可能要 npm install 或還原 NuGet 套件；下載 Node.js 也算在這裡
    private static readonly TimeSpan AppTimeout = TimeSpan.FromMinutes(12);
    private const int MaxCheckRequestBytes = 1024 * 1024;

    public static void MapSyncEndpoints(this WebApplication app)
    {
        app.UseWebSockets(new WebSocketOptions { KeepAliveInterval = TimeSpan.FromSeconds(20) });
        var group = app.MapGroup("/gateway/sync");

        // 工具連進來的地方。驗證由 Program.cs 的中介層先做過（非本機一定帶了有效的 Key）
        group.MapGet("/agent", async (HttpContext ctx, SyncHub hub, GatewayOptions options) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest) return Error(400, "bad_request", "這個位址只接受 AiLocalSync 工具的 WebSocket 連線");
            if (SyncCaller.From(ctx, options) is not { } caller) return Denied();
            // 工具帶了 Key 就必須是對的（伺服器本機也一樣）：否則裝置會悄悄掛在 local 底下，用正確 Key 的網頁反而看不到
            if (SyncCaller.HasInvalidKey(ctx.Request, options)) return Error(403, "forbidden", "API Key 不正確");
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync();
            await hub.RunAgentAsync(ws, caller.Owner, ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown", ctx.RequestAborted);
            return Results.Empty;
        });

        group.MapGet("/devices", (HttpContext ctx, SyncHub hub, GatewayOptions options) =>
            SyncCaller.From(ctx, options) is not { } caller
                ? Denied()
                : Results.Json(new { devices = hub.Visible(caller).Select(d => d.Describe()).ToArray() }));

        group.MapGet("/devices/{id}/list", (string id, string? root, string? path, bool? recursive, int? max,
            HttpContext ctx, SyncHub hub, GatewayOptions options) =>
            Forward(ctx, hub, options, id, new JsonObject
            {
                ["op"] = "list", ["root"] = root, ["path"] = path ?? "", ["recursive"] = recursive ?? false, ["max"] = max
            }));

        // 旅遊剪輯「從資料夾匯入」的預覽：列出資料夾裡的照片與影片（需要 0.4.0 以上的工具）
        group.MapGet("/devices/{id}/media", (string id, string? root, string? path, HttpContext ctx, SyncHub hub, GatewayOptions options) =>
            Forward(ctx, hub, options, id, new JsonObject { ["op"] = "mediaList", ["root"] = root, ["path"] = path ?? "" }));

        group.MapGet("/devices/{id}/file", (string id, string? root, string? path, HttpContext ctx, SyncHub hub, GatewayOptions options) =>
            Forward(ctx, hub, options, id, new JsonObject { ["op"] = "read", ["root"] = root, ["path"] = path ?? "" }));

        group.MapPut("/devices/{id}/file", async (string id, HttpContext ctx, SyncHub hub, GatewayOptions options, RequestLog log) =>
        {
            if (SyncCaller.From(ctx, options) is null) return Denied();
            JsonObject? body;
            try
            {
                if (ctx.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit) limit.MaxRequestBodySize = MaxMessageBytes;
                body = await JsonSerializer.DeserializeAsync<JsonObject>(ctx.Request.Body, cancellationToken: ctx.RequestAborted);
            }
            catch (JsonException) { return Error(400, "bad_request", "請求內容不是正確的 JSON"); }
            catch (BadHttpRequestException ex) { return Error(ex.StatusCode, "too_large", "請求內容太大"); }
            if (body is null || body["content"] is not JsonValue) return Error(400, "bad_request", "缺少 content");

            var request = new JsonObject { ["op"] = "write" };
            foreach (var name in new[] { "root", "path", "content", "baseSha256", "createOnly", "eol" })
                if (body[name] is { } value) request[name] = value.DeepClone();
            var result = await Forward(ctx, hub, options, id, request);
            // 寫入是會改到使用者電腦的操作：閘道紀錄留下誰、哪台、哪個檔案（不記內容）
            log.Write($"{ctx.Connection.RemoteIpAddress} SYNC-WRITE device={Printable(id)} {Printable(request["root"]?.ToString())}:{Printable(request["path"]?.ToString())} {(result as IStatusCodeHttpResult)?.StatusCode ?? 200}");
            return result;
        });

        // 這個資料夾可以做哪些檢查（名稱由工具端的設定決定）
        group.MapGet("/devices/{id}/checks", (string id, string? root, HttpContext ctx, SyncHub hub, GatewayOptions options) =>
            Forward(ctx, hub, options, id, new JsonObject { ["op"] = "checks", ["root"] = root }));

        // 啟動專案（工具 0.5.0／桌面版 0.3.0 起）：這台電腦有哪些執行環境、專案怎麼啟動、是不是正在執行
        group.MapGet("/devices/{id}/app", (string id, string? root, HttpContext ctx, SyncHub hub, GatewayOptions options) =>
            Forward(ctx, hub, options, id, new JsonObject { ["op"] = "appInfo", ["root"] = root }, TimeSpan.FromSeconds(60)));

        // action：start（啟動或重新啟動，等到開始接受連線）、stop、install-node（下載免安裝版 Node.js）。
        // 要執行什麼由工具依資料夾內容決定，網頁只能指定動作
        group.MapPost("/devices/{id}/app", async (string id, HttpContext ctx, SyncHub hub, GatewayOptions options, RequestLog log) =>
        {
            if (SyncCaller.From(ctx, options) is null) return Denied();
            JsonObject? body;
            try { body = await JsonSerializer.DeserializeAsync<JsonObject>(ctx.Request.Body, cancellationToken: ctx.RequestAborted); }
            catch (JsonException) { return Error(400, "bad_request", "請求內容不是正確的 JSON"); }
            var action = body?["action"]?.ToString();
            var request = action switch
            {
                "start" => new JsonObject { ["op"] = "appStart" },
                "stop" => new JsonObject { ["op"] = "appStop" },
                "install-node" => new JsonObject { ["op"] = "runtimeInstall", ["name"] = "node" },
                _ => null
            };
            if (request is null) return Error(400, "bad_request", "action 要是 start、stop 或 install-node");
            request["root"] = body!["root"]?.ToString();
            var result = await Forward(ctx, hub, options, id, request, AppTimeout);
            log.Write($"{ctx.Connection.RemoteIpAddress} SYNC-APP device={Printable(id)} {Printable(request["root"]?.ToString())} [{action}] {(result as IStatusCodeHttpResult)?.StatusCode ?? 200}");
            return result;
        });

        // 執行檢查：指令只能用名稱指定；能跑什麼、能連哪些主機全部由工具端決定，閘道只轉送
        group.MapPost("/devices/{id}/check", async (string id, HttpContext ctx, SyncHub hub, GatewayOptions options, RequestLog log) =>
        {
            if (SyncCaller.From(ctx, options) is null) return Denied();
            JsonObject? body;
            try
            {
                if (ctx.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } limit) limit.MaxRequestBodySize = MaxCheckRequestBytes;
                body = await JsonSerializer.DeserializeAsync<JsonObject>(ctx.Request.Body, cancellationToken: ctx.RequestAborted);
            }
            catch (JsonException) { return Error(400, "bad_request", "請求內容不是正確的 JSON"); }
            catch (BadHttpRequestException ex) { return Error(ex.StatusCode, "too_large", "請求內容太大"); }
            if (body is null || body["checks"] is not JsonArray checks || checks.Count == 0) return Error(400, "bad_request", "缺少 checks（要執行的檢查清單）");

            var request = new JsonObject { ["op"] = "check" };
            foreach (var name in new[] { "root", "checks", "stopOnFailure" })
                if (body[name] is { } value) request[name] = value.DeepClone();
            var result = await Forward(ctx, hub, options, id, request, CheckTimeout);
            // 會在使用者電腦上執行程式或發出請求：閘道紀錄留下誰、哪台、哪個資料夾、哪幾種檢查（不記內容）
            var kinds = string.Join(",", checks.Select(c => Printable((c as JsonObject)?["type"]?.ToString())).Take(10));
            log.Write($"{ctx.Connection.RemoteIpAddress} SYNC-CHECK device={Printable(id)} {Printable(request["root"]?.ToString())} [{kinds}] {(result as IStatusCodeHttpResult)?.StatusCode ?? 200}");
            return result;
        });
    }

    private static async Task<IResult> Forward(HttpContext ctx, SyncHub hub, GatewayOptions options, string id, JsonObject request, TimeSpan? timeout = null)
    {
        if (SyncCaller.From(ctx, options) is not { } caller) return Denied();
        if (request["root"] is null) return Error(400, "bad_request", "缺少 root（資料夾名稱）");
        // 找不到與「不是你的」回同樣的訊息，不透露別把 Key 的裝置存不存在
        if (hub.Find(caller, id) is not { } device) return Error(404, "device_not_found", "找不到這台裝置，可能已經離線");

        JsonElement reply;
        try { reply = await device.RequestAsync(request, timeout ?? RequestTimeout, ctx.RequestAborted); }
        catch (TimeoutException) { return Error(504, "timeout", "裝置沒有在時間內回應"); }
        catch (SyncBusyException) { return Error(503, "busy", "裝置正在處理太多請求，請稍後再試"); }
        catch (Exception ex) when (ex is WebSocketException or ObjectDisposedException or InvalidOperationException or IOException)
        { return Error(502, "device_offline", "裝置已經離線"); }

        if (reply.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True && reply.TryGetProperty("result", out var result))
            return Results.Json(result, JsonOut);

        var code = reply.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString()! : "io_error";
        var message = reply.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString()! : "裝置回報錯誤";
        var status = code switch
        {
            "bad_request" => 400,
            "forbidden" => 403,
            "not_found" => 404,
            "conflict" => 409,
            "too_large" => 413,
            "unsupported" => 415,
            "busy" => 503,
            "no_browser" => 501,
            "missing_runtime" => 424,
            "canceled" => 499,
            _ => 502
        };
        return Error(status, code, message);
    }

    // 寫進紀錄的文字來自請求：去掉控制字元並限制長度
    private static string Printable(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var clean = new string(s.Select(c => char.IsControl(c) ? (char)0x003F : c).ToArray());
        return clean.Length > 200 ? clean[..200] : clean;
    }

    internal static readonly JsonSerializerOptions JsonOut = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };

    private static IResult Error(int status, string code, string message) =>
        Results.Json(new { error = message, code }, JsonOut, statusCode: status);

    private static IResult Denied() =>
        Error(403, "forbidden", "從其他網站或其他位址呼叫資料夾功能時，一定要帶 API Key");

    [GeneratedRegex("^[A-Za-z0-9_-]{8,64}$")]
    internal static partial Regex DeviceIdRegex();
}

public sealed class SyncBusyException : Exception;

/// <summary>
/// 呼叫的人是誰：Owner 是「第幾把 Key」（key-1、key-2…）或 local（伺服器本機、沒帶 Key）。
/// SeesAll 只給伺服器本機、而且是從閘道自己的網頁（或非瀏覽器）發出的請求。
/// </summary>
public sealed record SyncCaller(string Owner, bool SeesAll)
{
    public static SyncCaller? From(HttpContext ctx, GatewayOptions options)
    {
        var keyIndex = KeyIndex(ctx.Request, options);
        var owner = keyIndex >= 0 ? $"key-{keyIndex + 1}" : null;
        if (options.AllowLocalWithoutKey && AuthGuard.IsTrulyLocal(ctx) && IsOwnPage(ctx.Request))
            return new SyncCaller(owner ?? "local", true);
        // 其他情況一定要有一把有效的 Key。伺服器本機的瀏覽器開到別的網站時，那個網站也能對 localhost 發請求
        // （閘道的 CORS 是全開的），所以跨來源的本機請求不能免 Key，否則任何網頁都能讀寫已連線電腦的檔案
        return owner is null ? null : new SyncCaller(owner, false);
    }

    // Host 是 localhost／127.0.0.1／::1（擋 DNS rebinding），而且沒有 Origin 或 Origin 就是這個閘道
    private static bool IsOwnPage(HttpRequest req)
    {
        var host = req.Host.Host;
        if (!(host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || host == "127.0.0.1" || host == "[::1]" || host == "::1"))
            return false;
        var origin = req.Headers.Origin.ToString();
        if (origin.Length == 0) return true;
        return Uri.TryCreate(origin, UriKind.Absolute, out var o) && o.Authority.Equals(req.Host.Value, StringComparison.OrdinalIgnoreCase);
    }

    public static bool HasInvalidKey(HttpRequest req, GatewayOptions options) =>
        (req.Headers.Authorization.Count > 0 || req.Headers.ContainsKey("x-api-key")) && KeyIndex(req, options) < 0;

    public static int KeyIndex(HttpRequest req, GatewayOptions options)
    {
        var auth = req.Headers.Authorization.ToString();
        var key = auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase) ? auth[7..].Trim() : req.Headers["x-api-key"].ToString().Trim();
        if (key.Length == 0) return -1;
        var bytes = Encoding.UTF8.GetBytes(key);
        for (var i = 0; i < options.ApiKeys.Length; i++)
            if (!string.IsNullOrEmpty(options.ApiKeys[i]) && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(options.ApiKeys[i]), bytes))
                return i;
        return -1;
    }
}

/// <summary>目前連線中的裝置。只存在記憶體，閘道重啟後工具會自動重新連上。</summary>
public sealed class SyncHub(RequestLog log)
{
    private const int MaxDevicesPerOwner = 8;
    private const int MaxDevices = 64;
    private readonly ConcurrentDictionary<string, SyncDevice> _devices = new();

    public IEnumerable<SyncDevice> Visible(SyncCaller caller) =>
        _devices.Values.Where(d => caller.SeesAll || d.Owner == caller.Owner)
            .OrderBy(d => d.Name, StringComparer.OrdinalIgnoreCase).ThenBy(d => d.Id);

    public SyncDevice? Find(SyncCaller caller, string id) => Visible(caller).FirstOrDefault(d => d.Id == id);

    public async Task RunAgentAsync(WebSocket ws, string owner, string remoteIp, CancellationToken ct)
    {
        SyncDevice? device = null;
        try
        {
            using var helloTimeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            helloTimeout.CancelAfter(TimeSpan.FromSeconds(10));
            using (var hello = await SyncDevice.ReceiveAsync(ws, helloTimeout.Token))
            {
                if (hello is null) return;
                device = SyncDevice.FromHello(ws, owner, remoteIp, hello.RootElement);
            }
            if (device is null)
            {
                await ws.CloseAsync(WebSocketCloseStatus.PolicyViolation, "invalid hello", CancellationToken.None);
                return;
            }

            var key = owner + "|" + device.Id;
            var replacing = _devices.ContainsKey(key);
            if (!replacing && (_devices.Count >= MaxDevices || _devices.Values.Count(d => d.Owner == owner) >= MaxDevicesPerOwner))
            {
                await ws.CloseAsync(WebSocketCloseStatus.PolicyViolation, "too many devices", CancellationToken.None);
                return;
            }
            // 同一台裝置重新連線：換成新的連線，舊的關掉
            SyncDevice? old = null;
            _devices.AddOrUpdate(key, device, (_, existing) => { old = existing; return device; });
            if (old is not null) await old.CloseAsync("replaced");
            log.Write($"{remoteIp} SYNC-CONNECT device={device.Id} name={device.Name} owner={owner} folders={device.Folders.Length}");

            await device.SendAsync(new JsonObject { ["type"] = "welcome", ["deviceId"] = device.Id }, ct);
            try { await device.ReceiveLoopAsync(ct); }
            finally
            {
                _devices.TryRemove(new KeyValuePair<string, SyncDevice>(key, device));
                device.FailPending();
                log.Write($"{remoteIp} SYNC-DISCONNECT device={device.Id} owner={owner}");
            }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException or JsonException) { /* 工具斷線或送來看不懂的內容 */ }
    }
}

public sealed record SyncFolder(string Name, bool Writable, bool AllowRun);

public sealed class SyncDevice
{
    private const int MaxMessageBytes = 8 * 1024 * 1024;
    private const int MaxPending = 32;

    private readonly WebSocket _ws;
    private readonly SemaphoreSlim _sendLock = new(1, 1);
    private readonly ConcurrentDictionary<string, TaskCompletionSource<JsonElement>> _pending = new();

    public string Id { get; }
    public string Name { get; }
    public string Owner { get; }
    public string RemoteIp { get; }
    public string? Version { get; }
    public DateTime ConnectedAt { get; } = DateTime.UtcNow;
    public SyncFolder[] Folders { get; }
    public long MaxFileBytes { get; }
    public int MaxListEntries { get; }
    /// <summary>工具支援的額外操作（例如 check）；舊版工具沒有送就是空的。</summary>
    public string[] Features { get; private init; } = [];

    private SyncDevice(WebSocket ws, string id, string name, string owner, string remoteIp, string? version, SyncFolder[] folders, long maxFileBytes, int maxListEntries)
    {
        _ws = ws; Id = id; Name = name; Owner = owner; RemoteIp = remoteIp; Version = version;
        Folders = folders; MaxFileBytes = maxFileBytes; MaxListEntries = maxListEntries;
    }

    public object Describe() => new
    {
        id = Id,
        name = Name,
        owner = Owner,
        version = Version,
        connectedAt = ConnectedAt.ToString("o"),
        folders = Folders.Select(f => new { name = f.Name, writable = f.Writable, allowRun = f.AllowRun }).ToArray(),
        features = Features,
        limits = new { maxFileBytes = MaxFileBytes, maxListEntries = MaxListEntries }
    };

    // 工具送來的自我介紹：裝置的名稱與資料夾清單只當成顯示用的文字，長度與數量都設上限
    public static SyncDevice? FromHello(WebSocket ws, string owner, string remoteIp, JsonElement hello)
    {
        if (hello.ValueKind != JsonValueKind.Object || Str(hello, "type") != "hello") return null;
        var id = Str(hello, "deviceId");
        if (id is null || !SyncEndpoints.DeviceIdRegex().IsMatch(id)) return null;
        var name = Clean(Str(hello, "deviceName"), 60) ?? id;
        var folders = new List<SyncFolder>();
        if (hello.TryGetProperty("folders", out var list) && list.ValueKind == JsonValueKind.Array)
            foreach (var f in list.EnumerateArray().Take(32))
                if (f.ValueKind == JsonValueKind.Object && Clean(Str(f, "name"), 40) is { } folderName)
                    folders.Add(new SyncFolder(folderName, f.TryGetProperty("writable", out var w) && w.ValueKind == JsonValueKind.True,
                        f.TryGetProperty("allowRun", out var r) && r.ValueKind == JsonValueKind.True));
        long maxFile = 0; var maxList = 0;
        if (hello.TryGetProperty("limits", out var limits) && limits.ValueKind == JsonValueKind.Object)
        {
            if (limits.TryGetProperty("maxFileBytes", out var a) && a.TryGetInt64(out var av)) maxFile = av;
            if (limits.TryGetProperty("maxListEntries", out var b) && b.TryGetInt32(out var bv)) maxList = bv;
        }
        var features = hello.TryGetProperty("features", out var fl) && fl.ValueKind == JsonValueKind.Array
            ? fl.EnumerateArray().Take(16).Select(x => x.ValueKind == JsonValueKind.String ? Clean(x.GetString(), 20) : null).Where(x => x is not null).Select(x => x!).ToArray()
            : [];
        return new SyncDevice(ws, id, name, owner, remoteIp, Clean(Str(hello, "version"), 20), folders.ToArray(), maxFile, maxList) { Features = features };
    }

    public async Task<JsonElement> RequestAsync(JsonObject request, TimeSpan timeout, CancellationToken ct)
    {
        if (_pending.Count >= MaxPending) throw new SyncBusyException();
        var id = Guid.NewGuid().ToString("N");
        request["id"] = id;
        var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[id] = tcs;
        try
        {
            await SendAsync(request, ct);
            return await tcs.Task.WaitAsync(timeout, ct);
        }
        catch (Exception ex) when (ex is OperationCanceledException or TimeoutException && request["op"]?.ToString() is "check" or "mediaUpload" or "appStart" or "runtimeInstall")
        {
            // 網頁中止了請求（或等太久）：通知工具把還在跑的檢查停掉，不要讓指令在使用者電腦上白跑
            try
            {
                using var notify = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                await SendAsync(new JsonObject { ["type"] = "cancel", ["id"] = id }, notify.Token);
            }
            catch (Exception inner) when (inner is WebSocketException or OperationCanceledException or ObjectDisposedException or IOException or InvalidOperationException) { /* 工具已經離線 */ }
            throw;
        }
        finally { _pending.TryRemove(id, out _); }
    }

    public async Task SendAsync(JsonObject message, CancellationToken ct)
    {
        var bytes = Encoding.UTF8.GetBytes(message.ToJsonString(SyncEndpoints.JsonOut));
        if (bytes.Length > MaxMessageBytes) throw new InvalidOperationException("message too big");
        await _sendLock.WaitAsync(ct);
        try { await _ws.SendAsync(bytes, WebSocketMessageType.Text, true, ct); }
        finally { _sendLock.Release(); }
    }

    public async Task ReceiveLoopAsync(CancellationToken ct)
    {
        while (_ws.State == WebSocketState.Open)
        {
            using var doc = await ReceiveAsync(_ws, ct);
            if (doc is null) return;
            var root = doc.RootElement;
            if (root.ValueKind == JsonValueKind.Object && Str(root, "id") is { } id && _pending.TryRemove(id, out var tcs))
                tcs.TrySetResult(root.Clone());
        }
    }

    /// <summary>收一則完整的訊息；對方關閉連線或訊息太大時回傳 null。</summary>
    public static async Task<JsonDocument?> ReceiveAsync(WebSocket ws, CancellationToken ct)
    {
        var buffer = new byte[64 * 1024];
        using var message = new MemoryStream();
        while (true)
        {
            var result = await ws.ReceiveAsync(buffer, ct);
            if (result.MessageType == WebSocketMessageType.Close)
            {
                try { await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, CancellationToken.None); } catch { /* 對方已經斷線 */ }
                return null;
            }
            message.Write(buffer, 0, result.Count);
            if (message.Length > MaxMessageBytes)
            {
                await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "message too big", CancellationToken.None);
                return null;
            }
            if (result.EndOfMessage) return JsonDocument.Parse(message.ToArray());
        }
    }

    /// <summary>主動請工具離線（例如同一台裝置從別處連進來）。reason 是給工具看的固定代碼。</summary>
    public async Task CloseAsync(string reason)
    {
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
            await _sendLock.WaitAsync(cts.Token);
            try { await _ws.CloseOutputAsync(WebSocketCloseStatus.PolicyViolation, reason, cts.Token); }
            finally { _sendLock.Release(); }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or ObjectDisposedException or IOException) { /* 舊連線早就斷了 */ }
        await Task.Delay(500); // 讓關閉訊息先送到，再切斷連線
        Abort();
    }

    public void Abort()
    {
        try { _ws.Abort(); } catch { /* 已經關閉 */ }
        FailPending();
    }

    public void FailPending()
    {
        foreach (var id in _pending.Keys)
            if (_pending.TryRemove(id, out var tcs)) tcs.TrySetException(new IOException("device disconnected"));
    }

    private static string? Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static string? Clean(string? s, int max)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        s = new string(s.Where(c => !char.IsControl(c)).ToArray()).Trim();
        return s.Length == 0 ? null : s.Length > max ? s[..max] : s;
    }
}
