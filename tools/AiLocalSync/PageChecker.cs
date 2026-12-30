using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AiLocalSync;

/// <param name="Target">要開啟的網址（file:// 或 http/https）。</param>
/// <param name="RootPath">開啟資料夾裡的檔案時是資料夾的完整路徑：頁面只能再載入這個資料夾裡的檔案。開網址時是 null。</param>
public sealed record PageCheckSpec(string Name, Uri Target, string Display, string? RootPath, int WaitSeconds);

/// <summary>
/// 用這台電腦上的 Edge 或 Chrome（headless）開啟頁面，透過 DevTools protocol 收集主控台錯誤、
/// 沒有被捕捉的例外與失敗的請求。每次用獨立的暫存設定檔資料夾，結束後連同瀏覽器程序一起清掉。
/// </summary>
public static class PageChecker
{
    private const int MaxItems = 30;
    private const int MaxItemChars = 1000;
    private static readonly TimeSpan StartTimeout = TimeSpan.FromSeconds(20);
    private static readonly TimeSpan LoadTimeout = TimeSpan.FromSeconds(20);

    public static string? FindBrowser(string? configured)
    {
        if (!string.IsNullOrWhiteSpace(configured)) return File.Exists(configured) ? Path.GetFullPath(configured) : null;
        var bases = new[]
        {
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)
        };
        foreach (var relative in new[] { @"Microsoft\Edge\Application\msedge.exe", @"Google\Chrome\Application\chrome.exe" })
            foreach (var b in bases)
                if (b.Length > 0 && File.Exists(Path.Combine(b, relative))) return Path.Combine(b, relative);
        return null;
    }

    public static async Task<JsonObject> RunAsync(PageCheckSpec spec, string browserPath, HostPolicy policy, bool allowInternet, CancellationToken ct)
    {
        var watch = Stopwatch.StartNew();
        var result = new JsonObject { ["type"] = "page", ["name"] = spec.Name, ["passed"] = false, ["target"] = spec.Display };
        var profile = Path.Combine(Path.GetTempPath(), "ailocalsync-page-" + Guid.NewGuid().ToString("N")[..12]);
        Directory.CreateDirectory(profile);
        using var job = ProcessJob.Create();
        Process? browser = null;
        int[] browserPids = [];
        try
        {
            var psi = new ProcessStartInfo(browserPath)
            {
                UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true
            };
            foreach (var a in new[]
            {
                "--headless=new", "--remote-debugging-port=0", "--user-data-dir=" + profile,
                "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-gpu", "--mute-audio",
                "--disable-background-networking", "--disable-sync", "--disable-component-update", "--disable-default-apps",
                "--window-size=1280,800", "about:blank"
            }) psi.ArgumentList.Add(a);
            try { browser = Process.Start(psi)!; }
            catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
            {
                result["message"] = "瀏覽器無法啟動：" + ex.Message;
                return result;
            }
            job?.Add(browser);
            // 瀏覽器的紀錄訊息不需要，只要把管線讀掉，避免它寫滿之後卡住
            _ = browser.StandardOutput.BaseStream.CopyToAsync(Stream.Null, CancellationToken.None);
            _ = browser.StandardError.BaseStream.CopyToAsync(Stream.Null, CancellationToken.None);

            var endpoint = await WaitForEndpointAsync(profile, ct);
            if (endpoint is null)
            {
                result["message"] = "瀏覽器啟動後沒有開啟 DevTools 連線（可能被公司原則停用了遠端偵錯）";
                return result;
            }

            await using var cdp = new CdpClient();
            await cdp.ConnectAsync(endpoint, ct);
            browserPids = await BrowserProcessIdsAsync(cdp, ct);
            await InspectAsync(cdp, spec, policy, allowInternet, result, ct);
            try
            {
                using var closing = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                await cdp.SendAsync("Browser.close", null, null, closing.Token);
            }
            catch (Exception ex) when (ex is OperationCanceledException or WebSocketException or IOException or CdpException or ObjectDisposedException) { /* 下面會強制結束 */ }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch (Exception ex) when (ex is WebSocketException or IOException or CdpException or OperationCanceledException or JsonException or ObjectDisposedException)
        {
            result["passed"] = false;
            result["message"] = "和瀏覽器的連線出了問題：" + ex.Message;
        }
        finally
        {
            if (browser is not null)
            {
                try { if (!browser.WaitForExit(2000)) browser.Kill(entireProcessTree: true); }
                catch (Exception ex) when (ex is InvalidOperationException or Win32Exception or NotSupportedException) { }
                job?.Terminate();
                try { browser.WaitForExit(3000); } catch (InvalidOperationException) { }
                browser.Dispose();
            }
            // 最後一道：真正的瀏覽器程序萬一沒有被 Job 收進去（啟動當下的極短空檔），用它自己回報的程序編號結束
            KillLeftovers(browserPids, browserPath);
            for (var i = 0; i < 10 && Directory.Exists(profile); i++)
            {
                try { Directory.Delete(profile, true); }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { await Task.Delay(300, CancellationToken.None); }
            }
            result["durationMs"] = watch.ElapsedMilliseconds;
        }
        return result;
    }

    private static async Task<int[]> BrowserProcessIdsAsync(CdpClient cdp, CancellationToken ct)
    {
        try
        {
            var info = await cdp.SendAsync("SystemInfo.getProcessInfo", null, null, ct);
            return info.TryGetProperty("processInfo", out var list) && list.ValueKind == JsonValueKind.Array
                ? list.EnumerateArray().Where(p => p.TryGetProperty("id", out var id) && id.TryGetInt32(out _)).Select(p => p.GetProperty("id").GetInt32()).ToArray()
                : [];
        }
        catch (CdpException) { return []; }
    }

    private static void KillLeftovers(int[] pids, string browserPath)
    {
        var expected = Path.GetFileNameWithoutExtension(browserPath);
        foreach (var pid in pids)
        {
            try
            {
                using var p = Process.GetProcessById(pid);
                // 程序編號可能已經被別的程式重複使用：名稱要對、而且是這幾十秒內啟動的才結束
                if (p.ProcessName.Equals(expected, StringComparison.OrdinalIgnoreCase) && DateTime.Now - p.StartTime < TimeSpan.FromMinutes(5)) p.Kill();
            }
            catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or Win32Exception or NotSupportedException) { /* 已經結束 */ }
        }
    }

    // 瀏覽器啟動後會把實際的埠與連線路徑寫在設定檔資料夾的 DevToolsActivePort（兩行：埠、路徑）
    private static async Task<Uri?> WaitForEndpointAsync(string profile, CancellationToken ct)
    {
        var file = Path.Combine(profile, "DevToolsActivePort");
        var deadline = Stopwatch.StartNew();
        // 不能用「啟動的那個程序結束了」當成失敗：Edge 會另外啟動真正的瀏覽器程序，原本那個馬上就結束（結束代碼 0）
        while (deadline.Elapsed < StartTimeout)
        {
            ct.ThrowIfCancellationRequested();
            try
            {
                if (File.Exists(file))
                {
                    await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
                    using var reader = new StreamReader(stream);
                    var lines = (await reader.ReadToEndAsync(ct)).Split('\n', StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
                    if (lines.Length >= 2 && int.TryParse(lines[0], out var port) && lines[1].StartsWith('/'))
                        return new Uri($"ws://127.0.0.1:{port}{lines[1]}");
                }
            }
            catch (IOException) { /* 還在寫 */ }
            await Task.Delay(100, ct);
        }
        return null;
    }

    private static async Task InspectAsync(CdpClient cdp, PageCheckSpec spec, HostPolicy policy, bool allowInternet, JsonObject result, CancellationToken ct)
    {
        var gate = new object();
        var consoleErrors = new JsonArray();
        var exceptions = new JsonArray();
        var failed = new JsonArray();
        var blocked = new JsonArray();
        var dialogs = new JsonArray();
        var warnings = 0;
        var requests = new ConcurrentDictionary<string, string>();
        var blockedUrls = new ConcurrentDictionary<string, bool>();
        var hostCache = new ConcurrentDictionary<string, Task<bool>>(StringComparer.OrdinalIgnoreCase);
        var loaded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        string? session = null;

        void Add(JsonArray list, JsonObject item)
        {
            lock (gate) { if (list.Count < MaxItems) list.Add(item); }
        }

        async Task<string?> BlockReasonAsync(string url)
        {
            if (!Uri.TryCreate(url, UriKind.Absolute, out var uri)) return null;
            switch (uri.Scheme)
            {
                case "data" or "blob" or "about" or "javascript":
                    return null;
                case "file":
                    if (spec.RootPath is null) return "網址上的頁面不能載入這台電腦的檔案";
                    string local;
                    try { local = Path.GetFullPath(uri.LocalPath); } catch (Exception ex) when (ex is ArgumentException or NotSupportedException or IOException) { return "檔案路徑不合法"; }
                    return local.StartsWith(spec.RootPath + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) && !uri.IsUnc
                        ? null : "只能載入開放的資料夾裡面的檔案";
                case "http" or "https" or "ws" or "wss":
                    var asHttp = new UriBuilder(uri) { Scheme = uri.Scheme is "https" or "wss" ? "https" : "http" }.Uri;
                    if (policy.IsAllowed(asHttp)) return null;
                    if (allowInternet && await hostCache.GetOrAdd(uri.IdnHost, h => HostPolicy.IsPublicHostAsync(h, CancellationToken.None))) return null;
                    return allowInternet
                        ? "這個主機是內部網路位址，而且不在允許清單（工具端執行 AiLocalSync allow-host 可以加入）"
                        : "這個主機不在允許清單（工具端執行 AiLocalSync allow-host 可以加入）";
                default:
                    return "不允許的網址類型";
            }
        }

        cdp.OnEvent = (method, p, sid) =>
        {
            if (sid != session || session is null) return;
            switch (method)
            {
                case "Fetch.requestPaused":
                    var requestId = Str(p, "requestId");
                    var url = p.TryGetProperty("request", out var rq) ? Str(rq, "url") ?? "" : "";
                    var marked = MarkedHeaders(rq, url, policy);
                    _ = Task.Run(async () =>
                    {
                        try
                        {
                            var reason = await BlockReasonAsync(url);
                            if (reason is null)
                                await cdp.SendAsync("Fetch.continueRequest", marked is null ? new JsonObject { ["requestId"] = requestId } : new JsonObject { ["requestId"] = requestId, ["headers"] = marked }, session, ct);
                            else
                            {
                                if (blockedUrls.TryAdd(url, true)) Add(blocked, new JsonObject { ["url"] = Cut(url), ["reason"] = reason });
                                await cdp.SendAsync("Fetch.failRequest", new JsonObject { ["requestId"] = requestId, ["errorReason"] = "BlockedByClient" }, session, ct);
                            }
                        }
                        catch (Exception ex) when (ex is CdpException or WebSocketException or OperationCanceledException or IOException or ObjectDisposedException or InvalidOperationException) { /* 頁面已經關閉或請求已經取消 */ }
                    });
                    break;
                case "Network.requestWillBeSent":
                    if (Str(p, "requestId") is { } id && p.TryGetProperty("request", out var r) && Str(r, "url") is { } u) requests[id] = u;
                    break;
                case "Network.responseReceived":
                    if (p.TryGetProperty("response", out var resp) && resp.TryGetProperty("status", out var st) && st.TryGetInt32(out var status) && status >= 400 && !IsBrowserFavicon(Str(resp, "url")))
                        Add(failed, new JsonObject { ["url"] = Cut(Str(resp, "url")), ["status"] = status, ["statusText"] = Cut(Str(resp, "statusText")), ["resourceType"] = Str(p, "type") });
                    break;
                case "Network.loadingFailed":
                    var failedUrl = Str(p, "requestId") is { } fid && requests.TryGetValue(fid, out var known) ? known : "";
                    var canceled = p.TryGetProperty("canceled", out var c) && c.ValueKind == JsonValueKind.True;
                    if (!canceled && !blockedUrls.ContainsKey(failedUrl) && !IsBrowserFavicon(failedUrl))
                        Add(failed, new JsonObject { ["url"] = Cut(failedUrl), ["error"] = Cut(Str(p, "errorText")), ["resourceType"] = Str(p, "type") });
                    break;
                case "Runtime.exceptionThrown":
                    if (p.TryGetProperty("exceptionDetails", out var d))
                    {
                        var description = d.TryGetProperty("exception", out var exo) ? Str(exo, "description") ?? Str(exo, "value") : null;
                        var item = new JsonObject { ["message"] = Cut(description ?? Str(d, "text")) };
                        var where = Str(d, "url");
                        if (string.IsNullOrEmpty(where) && d.TryGetProperty("stackTrace", out var est) && FirstFrame(est) is { } ef) where = Str(ef, "url");
                        if (!string.IsNullOrEmpty(where)) item["url"] = Cut(where);
                        if (d.TryGetProperty("lineNumber", out var ln) && ln.TryGetInt32(out var line)) item["line"] = line + 1;
                        if (d.TryGetProperty("columnNumber", out var cn) && cn.TryGetInt32(out var col)) item["column"] = col + 1;
                        Add(exceptions, item);
                    }
                    break;
                case "Runtime.consoleAPICalled":
                    var kind = Str(p, "type");
                    if (kind == "warning") { Interlocked.Increment(ref warnings); break; }
                    if (kind is not ("error" or "assert")) break;
                    var text = new StringBuilder();
                    if (p.TryGetProperty("args", out var args) && args.ValueKind == JsonValueKind.Array)
                        foreach (var a in args.EnumerateArray())
                        {
                            if (text.Length > 0) text.Append(' ');
                            text.Append(a.TryGetProperty("value", out var v) ? (v.ValueKind == JsonValueKind.String ? v.GetString() : v.GetRawText()) : Str(a, "description") ?? Str(a, "type"));
                        }
                    var entry = new JsonObject { ["message"] = Cut(kind == "assert" ? "Assertion failed: " + text : text.ToString()) };
                    if (p.TryGetProperty("stackTrace", out var stack) && FirstFrame(stack) is { } frame)
                    {
                        entry["url"] = Cut(Str(frame, "url"));
                        if (frame.TryGetProperty("lineNumber", out var fl) && fl.TryGetInt32(out var fline)) entry["line"] = fline + 1;
                    }
                    Add(consoleErrors, entry);
                    break;
                case "Log.entryAdded":
                    // 載入失敗的請求已經列在 failedRequests，這裡只收其他來源的錯誤（安全性、CSP、已棄用功能…）
                    if (p.TryGetProperty("entry", out var e) && Str(e, "level") == "error" && Str(e, "source") != "network")
                    {
                        var log = new JsonObject { ["message"] = Cut(Str(e, "text")), ["source"] = Str(e, "source") };
                        if (Str(e, "url") is { Length: > 0 } lu) log["url"] = Cut(lu);
                        Add(consoleErrors, log);
                    }
                    break;
                case "Page.javascriptDialogOpening":
                    // alert／confirm／prompt 會讓頁面停住：記下來並自動關掉
                    Add(dialogs, new JsonObject { ["type"] = Str(p, "type"), ["message"] = Cut(Str(p, "message")) });
                    _ = cdp.SendAsync("Page.handleJavaScriptDialog", new JsonObject { ["accept"] = true }, session, ct)
                        .ContinueWith(t => _ = t.Exception, TaskScheduler.Default);
                    break;
                case "Page.loadEventFired":
                    loaded.TrySetResult();
                    break;
            }
        };

        var target = await cdp.SendAsync("Target.createTarget", new JsonObject { ["url"] = "about:blank" }, null, ct);
        var attach = await cdp.SendAsync("Target.attachToTarget", new JsonObject { ["targetId"] = Str(target, "targetId"), ["flatten"] = true }, null, ct);
        session = Str(attach, "sessionId") ?? throw new CdpException("沒有取得 sessionId");
        foreach (var domain in new[] { "Runtime.enable", "Log.enable", "Network.enable", "Page.enable" })
            await cdp.SendAsync(domain, null, session, ct);
        // 所有請求都先攔下來檢查：資料夾以外的檔案、不在允許清單的內部主機一律擋掉
        await cdp.SendAsync("Fetch.enable", new JsonObject { ["patterns"] = new JsonArray(new JsonObject { ["urlPattern"] = "*" }) }, session, ct);

        var navigation = await cdp.SendAsync("Page.navigate", new JsonObject { ["url"] = spec.Target.AbsoluteUri }, session, ct);
        var navigationError = Str(navigation, "errorText");
        var loadTimedOut = false;
        if (string.IsNullOrEmpty(navigationError))
        {
            loadTimedOut = await Task.WhenAny(loaded.Task, Task.Delay(LoadTimeout, ct)) != loaded.Task;
            ct.ThrowIfCancellationRequested();
            // 載入完成後再等幾秒，讓頁面自己的程式（fetch、計時器、模組）有時間執行並報錯
            await Task.Delay(TimeSpan.FromSeconds(spec.WaitSeconds), ct);
        }

        string? title = null, bodyText = null, finalUrl = null;
        try
        {
            using var quick = CancellationTokenSource.CreateLinkedTokenSource(ct);
            quick.CancelAfter(TimeSpan.FromSeconds(5));
            var info = await cdp.SendAsync("Runtime.evaluate", new JsonObject
            {
                ["expression"] = "JSON.stringify({t: document.title, u: location.href, b: document.body ? document.body.innerText.slice(0, 1500) : ''})",
                ["returnByValue"] = true
            }, session, quick.Token);
            if (info.TryGetProperty("result", out var value) && Str(value, "value") is { } json)
            {
                using var doc = JsonDocument.Parse(json);
                title = Str(doc.RootElement, "t"); finalUrl = Str(doc.RootElement, "u"); bodyText = Str(doc.RootElement, "b");
            }
        }
        catch (Exception ex) when (ex is CdpException or JsonException || (ex is OperationCanceledException && !ct.IsCancellationRequested)) { /* 頁面卡住（例如無窮迴圈）時拿不到 */ loadTimedOut = true; }

        cdp.OnEvent = null;
        lock (gate)
        {
            var problems = new List<string>();
            if (!string.IsNullOrEmpty(navigationError)) problems.Add("頁面開不起來：" + navigationError);
            if (loadTimedOut) problems.Add($"頁面在 {LoadTimeout.TotalSeconds:0} 秒內沒有載入完成或沒有回應");
            if (exceptions.Count > 0) problems.Add($"{exceptions.Count} 個沒有被捕捉的例外");
            if (consoleErrors.Count > 0) problems.Add($"{consoleErrors.Count} 則主控台錯誤");
            if (failed.Count > 0) problems.Add($"{failed.Count} 個請求失敗");
            if (blocked.Count > 0) problems.Add($"{blocked.Count} 個請求被工具擋下（不允許的位址）");
            // 開資料夾裡的檔案時，把 file:///…/資料夾/ 的前綴去掉：模型看到的就是它自己寫的相對路徑，也不把這台電腦的完整路徑送出去
            if (spec.RootPath is not null)
            {
                var prefix = new Uri(spec.RootPath + Path.DirectorySeparatorChar).AbsoluteUri;
                foreach (var list in new[] { exceptions, consoleErrors, failed, blocked })
                    foreach (var item in list.OfType<JsonObject>())
                        foreach (var key in new[] { "message", "url" })
                            if (item[key] is JsonValue value && value.TryGetValue<string>(out var text) && text.Contains(prefix, StringComparison.OrdinalIgnoreCase))
                                item[key] = text.Replace(prefix, "", StringComparison.OrdinalIgnoreCase);
            }
            result["passed"] = problems.Count == 0;
            result["message"] = problems.Count == 0 ? "沒有發現錯誤" : string.Join("；", problems);
            if (finalUrl is not null && spec.RootPath is null) result["finalUrl"] = Cut(finalUrl);
            result["title"] = Cut(title);
            result["exceptions"] = exceptions;
            result["consoleErrors"] = consoleErrors;
            result["failedRequests"] = failed;
            result["blockedRequests"] = blocked;
            if (dialogs.Count > 0) result["dialogs"] = dialogs;
            result["consoleWarnings"] = warnings;
            result["bodyText"] = bodyText;
        }
    }

    /// <summary>
    /// 連到允許清單內主機（主要是這台電腦自己）的請求加上 <see cref="HttpChecker.MarkerHeader"/>：
    /// 「從本機連進來就當成管理者」的服務（AiLocal 閘道就是）看到它，就知道這是替遠端的人發的請求。其他請求不動，回傳 null。
    /// </summary>
    private static JsonArray? MarkedHeaders(JsonElement request, string url, HostPolicy policy)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || !policy.IsAllowed(uri)) return null;
        if (request.ValueKind != JsonValueKind.Object || !request.TryGetProperty("headers", out var headers) || headers.ValueKind != JsonValueKind.Object) return null;
        var list = new JsonArray();
        foreach (var h in headers.EnumerateObject())
            if (h.Value.ValueKind == JsonValueKind.String && !h.Name.Equals(HttpChecker.MarkerHeader, StringComparison.OrdinalIgnoreCase))
                list.Add(new JsonObject { ["name"] = h.Name, ["value"] = h.Value.GetString() });
        list.Add(new JsonObject { ["name"] = HttpChecker.MarkerHeader, ["value"] = "page" });
        return list;
    }

    private static JsonElement? FirstFrame(JsonElement stackTrace) =>
        stackTrace.TryGetProperty("callFrames", out var frames) && frames.ValueKind == JsonValueKind.Array && frames.GetArrayLength() > 0 ? frames[0] : null;

    /// <summary>瀏覽器自己會去要的 /favicon.ico：網站沒準備圖示不算頁面有問題。</summary>
    public static bool IsBrowserFavicon(string? url) =>
        Uri.TryCreate(url, UriKind.Absolute, out var u) && u.AbsolutePath.Equals("/favicon.ico", StringComparison.OrdinalIgnoreCase);

    private static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static string? Cut(string? s) => s is null ? null : s.Length > MaxItemChars ? s[..MaxItemChars] + "…" : s;
}

public sealed class CdpException(string message) : Exception(message);

/// <summary>最小的 DevTools protocol 用戶端：送指令等回應、把事件交給 OnEvent。</summary>
public sealed class CdpClient : IAsyncDisposable
{
    private readonly ClientWebSocket _ws = new();
    private readonly SemaphoreSlim _sendLock = new(1, 1);
    private readonly ConcurrentDictionary<int, TaskCompletionSource<JsonElement>> _pending = new();
    private readonly CancellationTokenSource _closed = new();
    private Task? _loop;
    private int _nextId;

    /// <summary>(method, params, sessionId)。在接收迴圈裡呼叫，不可以在裡面等待指令的回應。</summary>
    public Action<string, JsonElement, string?>? OnEvent { get; set; }

    public async Task ConnectAsync(Uri endpoint, CancellationToken ct)
    {
        _ws.Options.KeepAliveInterval = Timeout.InfiniteTimeSpan;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(10));
        await _ws.ConnectAsync(endpoint, limit.Token);
        _loop = Task.Run(ReceiveLoopAsync);
    }

    public async Task<JsonElement> SendAsync(string method, JsonObject? parameters, string? sessionId, CancellationToken ct)
    {
        var id = Interlocked.Increment(ref _nextId);
        var message = new JsonObject { ["id"] = id, ["method"] = method };
        if (parameters is not null) message["params"] = parameters;
        if (sessionId is not null) message["sessionId"] = sessionId;
        var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[id] = tcs;
        try
        {
            var bytes = Encoding.UTF8.GetBytes(message.ToJsonString());
            await _sendLock.WaitAsync(ct);
            try { await _ws.SendAsync(bytes, WebSocketMessageType.Text, true, ct); }
            finally { _sendLock.Release(); }
            return await tcs.Task.WaitAsync(TimeSpan.FromSeconds(30), ct);
        }
        catch (TimeoutException) { throw new CdpException(method + " 沒有回應"); }
        finally { _pending.TryRemove(id, out _); }
    }

    private async Task ReceiveLoopAsync()
    {
        var buffer = new byte[64 * 1024];
        using var message = new MemoryStream();
        try
        {
            while (_ws.State == WebSocketState.Open)
            {
                var received = await _ws.ReceiveAsync(buffer, _closed.Token);
                if (received.MessageType == WebSocketMessageType.Close) break;
                message.Write(buffer, 0, received.Count);
                if (message.Length > 32 * 1024 * 1024) break;
                if (!received.EndOfMessage) continue;
                JsonDocument doc;
                try { doc = JsonDocument.Parse(message.ToArray()); }
                catch (JsonException) { message.SetLength(0); continue; }
                message.SetLength(0);
                using (doc)
                {
                    var root = doc.RootElement;
                    if (root.TryGetProperty("id", out var idProp) && idProp.TryGetInt32(out var id))
                    {
                        if (!_pending.TryRemove(id, out var tcs)) continue;
                        if (root.TryGetProperty("error", out var error))
                            tcs.TrySetException(new CdpException(error.TryGetProperty("message", out var m) ? m.GetString() ?? "CDP 錯誤" : "CDP 錯誤"));
                        else
                            tcs.TrySetResult(root.TryGetProperty("result", out var r) ? r.Clone() : default);
                    }
                    else if (root.TryGetProperty("method", out var method) && method.GetString() is { } name)
                    {
                        var sessionId = root.TryGetProperty("sessionId", out var s) ? s.GetString() : null;
                        var parameters = root.TryGetProperty("params", out var p) ? p.Clone() : default;
                        try { OnEvent?.Invoke(name, parameters, sessionId); }
                        catch (Exception ex) when (ex is InvalidOperationException or KeyNotFoundException or FormatException) { /* 事件格式和預期不同，略過這一則 */ }
                    }
                }
            }
        }
        catch (Exception ex) when (ex is WebSocketException or OperationCanceledException or IOException or ObjectDisposedException) { /* 瀏覽器關閉 */ }
        finally
        {
            foreach (var id in _pending.Keys)
                if (_pending.TryRemove(id, out var tcs)) tcs.TrySetException(new CdpException("瀏覽器的連線已經中斷"));
        }
    }

    public async ValueTask DisposeAsync()
    {
        _closed.Cancel();
        try { _ws.Abort(); } catch (ObjectDisposedException) { }
        if (_loop is not null) await Task.WhenAny(_loop, Task.Delay(2000));
        _ws.Dispose();
        _closed.Dispose();
    }
}
