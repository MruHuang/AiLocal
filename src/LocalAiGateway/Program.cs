using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using LocalAiGateway;
using LocalAiGateway.Travel;
using Microsoft.AspNetCore.Http.Features;

// 以執行檔所在資料夾為根目錄，作為 Windows 服務執行時才找得到 appsettings 與 wwwroot
var builder = WebApplication.CreateBuilder(new WebApplicationOptions
{
    Args = args,
    ContentRootPath = AppContext.BaseDirectory,
    WebRootPath = Path.Combine(AppContext.BaseDirectory, "wwwroot")
});

builder.Host.UseWindowsService(o => o.ServiceName = "LocalAiGateway");
builder.WebHost.ConfigureKestrel(o => o.Limits.MaxRequestBodySize = 100 * 1024 * 1024);

var options = builder.Configuration.GetSection("Gateway").Get<GatewayOptions>() ?? new GatewayOptions();
builder.Services.AddSingleton(options);
builder.Services.AddSingleton(new RequestLog(Path.Combine(AppContext.BaseDirectory, options.LogDirectory)));
builder.Services.AddSingleton<KeyStore>(); // API Key 管理（keys.html，只限本機）
builder.Services.AddSingleton<AuthGuard>();
builder.Services.AddSingleton<PowerControl>();
builder.Services.AddSingleton<WebTools>();
builder.Services.AddSingleton<SyncHub>(); // 資料夾連線（tools/AiLocalSync）
builder.Services.AddSingleton<ActivityTracker>(); // 誰正在用哪個模型（/gateway/activity）
builder.Services.AddSingleton<GpuMonitor>();
// 聯網搜尋專用：只允許連到公開網路位址，避免被拿來存取區網或本機服務（SSRF）
builder.Services.AddHttpClient("web", c =>
{
    c.Timeout = TimeSpan.FromSeconds(20);
    c.DefaultRequestHeaders.UserAgent.ParseAdd(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36");
    c.DefaultRequestHeaders.AcceptLanguage.ParseAdd("zh-TW,zh;q=0.9,en;q=0.8");
}).ConfigurePrimaryHttpMessageHandler(() => new SocketsHttpHandler
{
    AllowAutoRedirect = true,
    MaxAutomaticRedirections = 5,
    AutomaticDecompression = DecompressionMethods.All,
    ConnectCallback = WebTools.ConnectPublicOnlyAsync
});
builder.Services.AddHttpClient("ollama", c =>
{
    c.BaseAddress = new Uri(options.OllamaUrl.TrimEnd('/') + "/");
    c.Timeout = Timeout.InfiniteTimeSpan; // 長時間串流回應
});
builder.Services.AddCors(c => c.AddDefaultPolicy(p =>
{
    if (options.AllowedOrigins.Contains("*")) p.AllowAnyOrigin();
    else p.WithOrigins(options.AllowedOrigins);
    p.AllowAnyHeader().AllowAnyMethod();
}));

// 旅遊剪輯（FFmpeg + 視覺模型）
builder.Services.AddSingleton(builder.Configuration.GetSection("Travel").Get<TravelOptions>() ?? new TravelOptions());
builder.Services.AddSingleton<OllamaApi>();
builder.Services.AddSingleton<MediaTokens>();
builder.Services.AddSingleton<TravelStore>();
builder.Services.AddSingleton<FfmpegTools>();
builder.Services.AddSingleton<TravelJobs>();
builder.Services.AddSingleton<TravelImports>();
builder.Services.AddSingleton<TravelService>();

var app = builder.Build();
var log = app.Services.GetRequiredService<RequestLog>();

// 存取紀錄
app.Use(async (ctx, next) =>
{
    var sw = Stopwatch.StartNew();
    await next();
    var p = ctx.Request.Path;
    // 旅遊剪輯只記錄會改變資料的操作（網頁每秒輪詢進度的 GET 不記）
    if (p.StartsWithSegments("/v1") || p.StartsWithSegments("/api") || p.StartsWithSegments("/gateway/web") || p.StartsWithSegments("/gateway/stats") ||
        (p.StartsWithSegments("/gateway/travel") && !HttpMethods.IsGet(ctx.Request.Method)))
        log.Write($"{ctx.Connection.RemoteIpAddress} {ctx.Request.Method} {p} {ctx.Response.StatusCode} {sw.ElapsedMilliseconds}ms");
});

app.UseCors();
app.UseDefaultFiles();
app.UseStaticFiles(new StaticFileOptions
{
    // 頁面拆成多個 JS 模組：每次向伺服器確認版本（沒變只回 304），升級後不會新舊檔混用
    OnPrepareResponse = c => c.Context.Response.Headers.CacheControl = "no-cache"
});

// 教學頁的一行指令從這裡下載 VS Code 設定腳本（不需 API Key，腳本不含機密）。
// 去掉檔案開頭的 BOM，否則 [scriptblock]::Create 會因 param() 不在第一行而失敗；
// 標明 charset=utf-8，否則 PowerShell 5.1 會把中文讀成亂碼
app.MapGet("/setup-vscode.ps1", async () =>
{
    var text = await File.ReadAllTextAsync(Path.Combine(AppContext.BaseDirectory, "setup-vscode.ps1"));
    return Results.Text(text.TrimStart('﻿'), "text/plain; charset=utf-8");
});

// 驗證：/v1 與 /api 需要 API Key（本機可設定免 Key）
app.Use(async (ctx, next) =>
{
    var path = ctx.Request.Path;
    if (!(path.StartsWithSegments("/v1") || path.StartsWithSegments("/api") || path.StartsWithSegments("/gateway")))
    {
        await next();
        return;
    }
    if (HttpMethods.IsOptions(ctx.Request.Method)) { await next(); return; }

    var guard = ctx.RequestServices.GetRequiredService<AuthGuard>();
    var result = guard.Check(ctx);
    if (result != AuthResult.Ok)
    {
        ctx.Response.StatusCode = result == AuthResult.Locked ? 429 : 401;
        await ctx.Response.WriteAsJsonAsync(new { error = result == AuthResult.Locked ? "嘗試次數過多，請稍後再試" : "API Key 錯誤或未提供" });
        return;
    }

    // 模型下載/刪除等管理 API 只允許本機
    if (AuthGuard.IsAdminPath(path) && !AuthGuard.IsTrulyLocal(ctx))
    {
        ctx.Response.StatusCode = 403;
        await ctx.Response.WriteAsJsonAsync(new { error = "模型管理功能只允許在伺服器本機操作" });
        return;
    }

    // 暫停（遊戲模式）時拒絕所有模型請求，避免其他電腦把模型重新載入顯示卡
    if (!path.StartsWithSegments("/gateway") && ctx.RequestServices.GetRequiredService<PowerControl>().IsPaused)
    {
        ctx.Response.StatusCode = 503;
        await ctx.Response.WriteAsJsonAsync(new { error = "AiLocal 已暫停（遊戲模式），請在伺服器本機開啟 http://localhost:8686 重新啟動" });
        return;
    }
    await next();
});

app.MapGet("/health", async (IHttpClientFactory f, PowerControl power) =>
{
    if (power.IsPaused) return Results.Ok(new { gateway = "ok", ollama = "paused" });
    try
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var res = await f.CreateClient("ollama").GetAsync("api/version", cts.Token);
        var body = await res.Content.ReadAsStringAsync(cts.Token);
        return Results.Ok(new { gateway = "ok", ollama = res.IsSuccessStatusCode ? "ok" : "error", ollamaVersion = body });
    }
    catch (Exception ex)
    {
        return Results.Json(new { gateway = "ok", ollama = "unreachable", error = ex.Message }, statusCode: 503);
    }
});

app.MapGet("/gateway/info", (HttpContext ctx) => Results.Ok(new
{
    version = typeof(GatewayOptions).Assembly.GetName().Version?.ToString(),
    local = AuthGuard.IsTrulyLocal(ctx),
    machine = Environment.MachineName,
    // 教學頁從 localhost 開啟時，用來顯示其他電腦該連的區網位址
    lanAddresses = System.Net.NetworkInformation.NetworkInterface.GetAllNetworkInterfaces()
        .Where(n => n.OperationalStatus == System.Net.NetworkInformation.OperationalStatus.Up &&
                    n.NetworkInterfaceType != System.Net.NetworkInformation.NetworkInterfaceType.Loopback)
        .SelectMany(n => n.GetIPProperties().UnicastAddresses)
        .Where(a => a.Address.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork &&
                    !a.Address.ToString().StartsWith("169.254."))
        .Select(a => a.Address.ToString())
        .Distinct()
        .ToArray()
}));

// 服務開關：查詢狀態（需 Key）；暫停／啟動／釋放顯示卡記憶體只允許伺服器本機操作
app.MapGet("/gateway/power", (PowerControl power, CancellationToken ct) => power.StatusAsync(ct));
app.MapPost("/gateway/power/{action}", async (string action, HttpContext ctx, PowerControl power) =>
{
    if (!AuthGuard.IsTrulyLocal(ctx))
        return Results.Json(new { error = "服務開關只允許在伺服器本機操作" }, statusCode: 403);
    try
    {
        switch (action)
        {
            case "pause": await power.PauseAsync(); break;
            case "resume": await power.ResumeAsync(); break;
            case "unload": await power.UnloadModelsAsync(); break;
            default: return Results.NotFound();
        }
        return Results.Ok(await power.StatusAsync(ctx.RequestAborted));
    }
    catch (Exception ex)
    {
        return Results.Json(new { error = ex.Message }, statusCode: 500);
    }
});

// 聯網搜尋（網頁聊天的「🌐 聯網搜尋」使用）：由伺服器自己搜尋與讀取網頁，不需要第三方 API Key
app.MapPost("/gateway/web/search", async (WebSearchRequest req, WebTools web, CancellationToken ct) =>
{
    if (string.IsNullOrWhiteSpace(req.Query)) return Results.BadRequest(new { error = "缺少搜尋關鍵字" });
    try { return Results.Ok(new { results = await web.SearchAsync(req.Query, Math.Clamp(req.Max ?? 6, 1, 10), ct) }); }
    catch (Exception ex) when (!ct.IsCancellationRequested) // 使用者中斷才往外丟；HttpClient 逾時也是 OperationCanceledException
    { return Results.Json(new { error = "搜尋失敗：" + WebTools.Describe(ex) }, statusCode: 502); }
});
app.MapPost("/gateway/web/fetch", async (WebFetchRequest req, WebTools web, CancellationToken ct) =>
{
    if (!Uri.TryCreate(req.Url, UriKind.Absolute, out var uri) || (uri.Scheme != "http" && uri.Scheme != "https"))
        return Results.BadRequest(new { error = "網址格式錯誤（只支援 http / https）" });
    try { return Results.Ok(await web.FetchAsync(uri, Math.Clamp(req.MaxChars ?? 12000, 1000, 40000), ct)); }
    catch (Exception ex) when (!ct.IsCancellationRequested)
    { return Results.Json(new { error = "讀取網頁失敗：" + WebTools.Describe(ex) }, statusCode: 502); }
});

app.MapCatalogEndpoints();
app.MapTravelEndpoints();
app.MapStatsEndpoints();
app.MapSyncEndpoints();
app.MapActivityEndpoints();
app.MapKeys();

// 反向代理到 Ollama：/v1/*（OpenAI 相容）與 /api/*（Ollama 原生）
app.Map("/v1/{**rest}", Proxy);
app.Map("/api/{**rest}", Proxy);

app.Run();

static async Task Proxy(HttpContext ctx, IHttpClientFactory factory)
{
    // 會讓模型運算的請求記進 ActivityTracker，結束（或用戶端中斷）時自動移除
    IDisposable? activity = null;
    if (ActivityTracker.KindOf(ctx.Request) is { } kind)
    {
        var tracker = ctx.RequestServices.GetRequiredService<ActivityTracker>();
        var owner = ActivityTracker.OwnerOf(ctx, ctx.RequestServices.GetRequiredService<GatewayOptions>());
        var model = await ActivityTracker.PeekModelAsync(ctx.Request, ctx.RequestAborted);
        if (kind == "chat" && model.Length > 0)
        {
            // 使用者選了「禮讓排隊」：別人正在用不同的模型時，等對方結束才把請求送給 Ollama。
            // 沒選的人只在別人正在用獨佔的大模型（模型目錄的 exclusive）時才要等；不用等的時候這裡馬上就回來
            try { activity = await tracker.BeginQueuedAsync(owner, model, kind, ctx.RequestAborted, voluntary: ActivityTracker.WantsQueue(ctx.Request)); }
            catch (OperationCanceledException) { return; } // 等待中使用者按了停止
        }
        else activity = tracker.Begin(owner, model, kind);
    }
    using var activityScope = activity;

    var client = factory.CreateClient("ollama");
    var target = ctx.Request.Path.Value!.TrimStart('/') + ctx.Request.QueryString;
    using var req = new HttpRequestMessage(new HttpMethod(ctx.Request.Method), target);

    if (ctx.Request.ContentLength > 0 || ctx.Request.Headers.TransferEncoding.Count > 0)
    {
        req.Content = new StreamContent(ctx.Request.Body);
        if (ctx.Request.ContentLength is long length) req.Content.Headers.ContentLength = length; // 長度已知就照轉，不改用 chunked
        if (ctx.Request.ContentType is { } ct) req.Content.Headers.TryAddWithoutValidation("Content-Type", ct);
    }
    foreach (var h in new[] { "Accept", "User-Agent" })
        if (ctx.Request.Headers.TryGetValue(h, out var v)) req.Headers.TryAddWithoutValidation(h, v.ToArray());

    HttpResponseMessage res;
    try
    {
        res = await client.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ctx.RequestAborted);
    }
    catch (HttpRequestException ex)
    {
        ctx.Response.StatusCode = 502;
        await ctx.Response.WriteAsJsonAsync(new { error = "無法連線到 Ollama，請確認服務已啟動", detail = ex.Message });
        return;
    }

    using (res)
    {
        ctx.Response.StatusCode = (int)res.StatusCode;
        foreach (var h in res.Headers.Concat(res.Content.Headers))
        {
            if (h.Key.Equals("Transfer-Encoding", StringComparison.OrdinalIgnoreCase)) continue;
            ctx.Response.Headers[h.Key] = h.Value.ToArray();
        }
        // Ollama 回應一律是 UTF-8 但不帶 charset，Windows PowerShell 5.1 等用戶端會誤判成 Latin-1 造成中文亂碼
        if (res.Content.Headers.ContentType is { CharSet: null } rct &&
            (rct.MediaType == "application/json" || rct.MediaType == "application/x-ndjson" || rct.MediaType?.StartsWith("text/") == true))
            ctx.Response.ContentType = $"{rct.MediaType}; charset=utf-8";
        ctx.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

        await using var stream = await res.Content.ReadAsStreamAsync(ctx.RequestAborted);
        var buffer = new byte[8192];
        int read;
        try
        {
            while ((read = await stream.ReadAsync(buffer, ctx.RequestAborted)) > 0)
            {
                await ctx.Response.Body.WriteAsync(buffer.AsMemory(0, read), ctx.RequestAborted);
                await ctx.Response.Body.FlushAsync(ctx.RequestAborted);
            }
        }
        catch (OperationCanceledException) { /* 用戶端中斷（按下停止） */ }
    }
}

public class GatewayOptions
{
    public string OllamaUrl { get; set; } = "http://127.0.0.1:11434";
    public string OllamaTaskName { get; set; } = "AiLocal-Ollama";
    public string[] ApiKeys { get; set; } = [];
    public bool AllowLocalWithoutKey { get; set; } = true;
    public string[] AllowedOrigins { get; set; } = ["*"];
    public int MaxAuthFailuresPerIp { get; set; } = 10;
    public int AuthLockoutMinutes { get; set; } = 15;
    public string LogDirectory { get; set; } = "logs";
}

public enum AuthResult { Ok, Invalid, Locked }

public record WebSearchRequest(string? Query, int? Max);
public record WebFetchRequest(string? Url, int? MaxChars);

// 伺服器端聯網：用 DuckDuckGo 的 HTML 搜尋頁取得結果（免帳號），讀取網頁後轉成純文字給模型
public partial class WebTools(IHttpClientFactory factory)
{
    private const int MaxDownloadBytes = 3 * 1024 * 1024;

    static WebTools() => Encoding.RegisterProvider(CodePagesEncodingProvider.Instance); // Big5 等舊網頁編碼

    public static string Describe(Exception ex) =>
        ex is OperationCanceledException ? "對方網站沒有在 20 秒內回應" : ex.Message;

    public async Task<List<object>> SearchAsync(string query, int max, CancellationToken ct)
    {
        string html;
        try { html = await SearchHtmlAsync(query, ct); }
        catch (HttpRequestException) when (!ct.IsCancellationRequested)
        {
            await Task.Delay(800, ct); // 搜尋頁偶爾會斷線，重試一次
            html = await SearchHtmlAsync(query, ct);
        }
        return ParseResults(html, max);
    }

    private async Task<string> SearchHtmlAsync(string query, CancellationToken ct)
    {
        var client = factory.CreateClient("web");
        using var form = new FormUrlEncodedContent(new Dictionary<string, string> { ["q"] = query, ["kl"] = "tw-tzh" });
        using var res = await client.PostAsync("https://html.duckduckgo.com/html/", form, ct);
        res.EnsureSuccessStatusCode();
        return await res.Content.ReadAsStringAsync(ct);
    }

    private static List<object> ParseResults(string html, int max)
    {

        var links = ResultLinkRegex().Matches(html);
        var snippets = SnippetRegex().Matches(html);
        if (links.Count == 0 && (html.Contains("anomaly") || html.Contains("challenge")))
            throw new InvalidOperationException("搜尋引擎暫時限制了查詢，請稍後再試");

        var results = new List<object>();
        for (var i = 0; i < links.Count && results.Count < max; i++)
        {
            var url = RealUrl(WebUtility.HtmlDecode(links[i].Groups[1].Value));
            if (url is null || url.Contains("duckduckgo.com/y.js")) continue; // 廣告
            results.Add(new
            {
                title = CleanInline(links[i].Groups[2].Value),
                url,
                snippet = i < snippets.Count ? CleanInline(snippets[i].Groups[1].Value) : ""
            });
        }
        return results;
    }

    public async Task<object> FetchAsync(Uri uri, int maxChars, CancellationToken ct)
    {
        var client = factory.CreateClient("web");
        using var res = await client.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, ct);
        res.EnsureSuccessStatusCode();
        var mediaType = res.Content.Headers.ContentType?.MediaType ?? "text/html";
        if (!mediaType.StartsWith("text/") && !mediaType.Contains("html") && !mediaType.Contains("json") && !mediaType.Contains("xml"))
            throw new InvalidOperationException($"不支援的內容類型：{mediaType}");

        await using var stream = await res.Content.ReadAsStreamAsync(ct);
        using var ms = new MemoryStream();
        var buffer = new byte[81920];
        int read;
        while ((read = await stream.ReadAsync(buffer, ct)) > 0 && ms.Length < MaxDownloadBytes)
            ms.Write(buffer, 0, read);
        var bytes = ms.ToArray();

        var charset = res.Content.Headers.ContentType?.CharSet;
        if (string.IsNullOrEmpty(charset))
        {
            var head = Encoding.ASCII.GetString(bytes, 0, Math.Min(bytes.Length, 4096));
            var m = MetaCharsetRegex().Match(head);
            if (m.Success) charset = m.Groups[1].Value;
        }
        Encoding enc;
        try { enc = string.IsNullOrEmpty(charset) ? Encoding.UTF8 : Encoding.GetEncoding(charset.Trim('"', '\'')); }
        catch { enc = Encoding.UTF8; }
        var raw = enc.GetString(bytes);

        var finalUrl = res.RequestMessage?.RequestUri?.ToString() ?? uri.ToString();
        if (!mediaType.Contains("html"))
            return new { url = finalUrl, title = "", text = Truncate(raw, maxChars) };

        var title = CleanInline(TitleRegex().Match(raw).Groups[1].Value);
        // 優先取 <main> / <article> 主要內容，避開選單、頁尾等雜訊
        var text = HtmlToText(raw);
        foreach (var m in MainContentRegex().Matches(raw).Cast<System.Text.RegularExpressions.Match>())
        {
            var main = HtmlToText(m.Groups[2].Value);
            if (main.Length > 300 && main.Length > text.Length / 5) { text = main; break; }
        }
        return new { url = finalUrl, title, text = Truncate(text, maxChars) };
    }

    private static string HtmlToText(string html)
    {
        var s = DropBlocksRegex().Replace(html, " ");
        s = CommentRegex().Replace(s, " ");
        s = BlockTagRegex().Replace(s, "\n");
        s = TagRegex().Replace(s, " ");
        s = WebUtility.HtmlDecode(s);
        s = SpacesRegex().Replace(s, " ");
        var lines = s.Split('\n').Select(l => l.Trim()).Where(l => l.Length > 1);
        return BlankLinesRegex().Replace(string.Join("\n", lines), "\n\n").Trim();
    }

    private static string CleanInline(string html) =>
        SpacesRegex().Replace(WebUtility.HtmlDecode(TagRegex().Replace(html, "")), " ").Trim();

    private static string Truncate(string s, int max) => s.Length <= max ? s : s[..max] + "\n…（內容過長，已截斷）";

    // DuckDuckGo 有時會把結果包成 //duckduckgo.com/l/?uddg=<實際網址>
    private static string? RealUrl(string href)
    {
        if (href.StartsWith("//")) href = "https:" + href;
        if (!Uri.TryCreate(href, UriKind.Absolute, out var u)) return null;
        if (u.Host.EndsWith("duckduckgo.com") && u.AbsolutePath == "/l/")
        {
            var q = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(u.Query);
            return q.TryGetValue("uddg", out var target) ? target.ToString() : null;
        }
        return u.ToString();
    }

    // 連線前解析 DNS，只要有任何一個位址是內部網路就拒絕（重新導向與 DNS rebinding 也會經過這裡）
    public static async ValueTask<Stream> ConnectPublicOnlyAsync(SocketsHttpConnectionContext ctx, CancellationToken ct)
    {
        var addresses = await Dns.GetHostAddressesAsync(ctx.DnsEndPoint.Host, ct);
        if (addresses.Length == 0 || addresses.Any(a => !IsPublic(a)))
            throw new HttpRequestException($"不允許連線到內部網路位址：{ctx.DnsEndPoint.Host}");
        var socket = new Socket(SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
        try
        {
            await socket.ConnectAsync(addresses, ctx.DnsEndPoint.Port, ct);
            return new NetworkStream(socket, ownsSocket: true);
        }
        catch { socket.Dispose(); throw; }
    }

    private static bool IsPublic(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (IPAddress.IsLoopback(ip) || ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any)) return false;
        var b = ip.GetAddressBytes();
        if (ip.AddressFamily == AddressFamily.InterNetwork)
            return !(b[0] == 0 || b[0] == 10 || b[0] == 127 || b[0] >= 224 ||
                     (b[0] == 169 && b[1] == 254) ||
                     (b[0] == 172 && b[1] >= 16 && b[1] <= 31) ||
                     (b[0] == 192 && b[1] == 168) ||
                     (b[0] == 100 && b[1] >= 64 && b[1] <= 127)); // CGNAT / Tailscale
        return !(ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6Multicast || (b[0] & 0xFE) == 0xFC);
    }

    [System.Text.RegularExpressions.GeneratedRegex("class=\"result__a\"[^>]*href=\"([^\"]+)\"[^>]*>(.*?)</a>", System.Text.RegularExpressions.RegexOptions.Singleline)]
    private static partial System.Text.RegularExpressions.Regex ResultLinkRegex();
    [System.Text.RegularExpressions.GeneratedRegex("class=\"result__snippet\"[^>]*>(.*?)</a>", System.Text.RegularExpressions.RegexOptions.Singleline)]
    private static partial System.Text.RegularExpressions.Regex SnippetRegex();
    [System.Text.RegularExpressions.GeneratedRegex("<meta[^>]+charset=[\"']?([\\w-]+)", System.Text.RegularExpressions.RegexOptions.IgnoreCase)]
    private static partial System.Text.RegularExpressions.Regex MetaCharsetRegex();
    [System.Text.RegularExpressions.GeneratedRegex("<title[^>]*>(.*?)</title>", System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.Singleline)]
    private static partial System.Text.RegularExpressions.Regex TitleRegex();
    [System.Text.RegularExpressions.GeneratedRegex("<(script|style|noscript|svg|head|nav|footer|iframe|form)\\b[^>]*>.*?</\\1\\s*>", System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.Singleline)]
    private static partial System.Text.RegularExpressions.Regex DropBlocksRegex();
    [System.Text.RegularExpressions.GeneratedRegex("<(main|article)\\b[^>]*>(.*)</\\1\\s*>", System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.Singleline)]
    private static partial System.Text.RegularExpressions.Regex MainContentRegex();
    [System.Text.RegularExpressions.GeneratedRegex("<!--.*?-->", System.Text.RegularExpressions.RegexOptions.Singleline)]
    private static partial System.Text.RegularExpressions.Regex CommentRegex();
    [System.Text.RegularExpressions.GeneratedRegex("<(br|/p|/div|/li|/h[1-6]|/tr|/section|/article|/pre|/blockquote)\\b[^>]*>", System.Text.RegularExpressions.RegexOptions.IgnoreCase)]
    private static partial System.Text.RegularExpressions.Regex BlockTagRegex();
    [System.Text.RegularExpressions.GeneratedRegex("<[^>]+>", System.Text.RegularExpressions.RegexOptions.Singleline)]
    private static partial System.Text.RegularExpressions.Regex TagRegex();
    [System.Text.RegularExpressions.GeneratedRegex("[ \\t\\r\\f\\v\\u00a0]+")]
    private static partial System.Text.RegularExpressions.Regex SpacesRegex();
    [System.Text.RegularExpressions.GeneratedRegex("\\n{3,}")]
    private static partial System.Text.RegularExpressions.Regex BlankLinesRegex();
}

// 遊戲模式：卸載模型並停止 Ollama，讓出顯示卡與記憶體。
// 閘道以 LocalSystem 執行，可以控制 SYSTEM 層級的 Ollama 排程工作。
// 暫停期間停用排程工作，重新開機後也不會自動啟動；狀態以 paused.flag 檔案保存
public class PowerControl(GatewayOptions options, IHttpClientFactory factory)
{
    private readonly string _flag = Path.Combine(AppContext.BaseDirectory, "paused.flag");
    private readonly SemaphoreSlim _lock = new(1, 1);

    public bool IsPaused => File.Exists(_flag);

    private static bool OllamaRunning => Process.GetProcessesByName("ollama").Length > 0;

    public async Task<object> StatusAsync(CancellationToken ct)
    {
        var loaded = new List<object>();
        if (OllamaRunning && !IsPaused)
        {
            try
            {
                foreach (var (name, vram) in await LoadedModelsAsync(ct))
                    loaded.Add(new { name, vramGB = Math.Round(vram / 1073741824.0, 1) });
            }
            catch { /* Ollama 剛啟動或忙碌中，狀態只顯示是否執行 */ }
        }
        return new { paused = IsPaused, ollamaRunning = OllamaRunning, loaded };
    }

    public async Task PauseAsync()
    {
        await _lock.WaitAsync();
        try
        {
            await File.WriteAllTextAsync(_flag, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
            try { await UnloadModelsAsync(); } catch { /* 卸載失敗也會直接停止程序 */ }
            await SchtasksAsync($"/Change /TN \"{options.OllamaTaskName}\" /DISABLE");
            await SchtasksAsync($"/End /TN \"{options.OllamaTaskName}\"");
            foreach (var p in Process.GetProcessesByName("ollama"))
            {
                try { p.Kill(entireProcessTree: true); p.WaitForExit(5000); } catch { }
                p.Dispose();
            }
        }
        finally { _lock.Release(); }
    }

    public async Task ResumeAsync()
    {
        await _lock.WaitAsync();
        try
        {
            File.Delete(_flag);
            await SchtasksAsync($"/Change /TN \"{options.OllamaTaskName}\" /ENABLE");
            if (!OllamaRunning) await SchtasksAsync($"/Run /TN \"{options.OllamaTaskName}\"");
            var client = factory.CreateClient("ollama");
            for (var i = 0; i < 30; i++)
            {
                try
                {
                    using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
                    if ((await client.GetAsync("api/version", cts.Token)).IsSuccessStatusCode) return;
                }
                catch { }
                await Task.Delay(1000);
            }
            throw new InvalidOperationException("Ollama 在 30 秒內沒有啟動，請查看 C:\\AiLocal\\ollama.log");
        }
        finally { _lock.Release(); }
    }

    // 只把模型移出顯示卡，服務繼續運作（下次請求會自動重新載入）
    public async Task UnloadModelsAsync()
    {
        var client = factory.CreateClient("ollama");
        foreach (var (name, _) in await LoadedModelsAsync(CancellationToken.None))
        {
            var body = JsonContent.Create(new { model = name, keep_alive = 0 });
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            var res = await client.PostAsync("api/generate", body, cts.Token);
            // 嵌入模型不支援 generate，改用 embed 卸載
            if (!res.IsSuccessStatusCode)
                await client.PostAsync("api/embed", JsonContent.Create(new { model = name, keep_alive = 0, input = "" }), cts.Token);
        }
    }

    private async Task<List<(string Name, long Vram)>> LoadedModelsAsync(CancellationToken ct)
    {
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(TimeSpan.FromSeconds(3));
        var json = await factory.CreateClient("ollama").GetStringAsync("api/ps", cts.Token);
        using var doc = System.Text.Json.JsonDocument.Parse(json);
        var list = new List<(string, long)>();
        if (doc.RootElement.TryGetProperty("models", out var models))
            foreach (var m in models.EnumerateArray())
                list.Add((m.GetProperty("name").GetString() ?? "",
                          m.TryGetProperty("size_vram", out var v) ? v.GetInt64() : 0));
        return list;
    }

    private static async Task SchtasksAsync(string args)
    {
        var psi = new ProcessStartInfo("schtasks.exe", args)
        {
            CreateNoWindow = true, UseShellExecute = false,
            RedirectStandardOutput = true, RedirectStandardError = true
        };
        using var p = Process.Start(psi)!;
        var err = await p.StandardError.ReadToEndAsync();
        await p.WaitForExitAsync();
        // 工作沒在執行時 /End 會回傳錯誤，可忽略；其他錯誤（例如權限不足）要回報
        if (p.ExitCode != 0 && !args.StartsWith("/End"))
            throw new InvalidOperationException($"schtasks {args} 失敗：{err.Trim()}");
    }
}

public class AuthGuard(GatewayOptions options, KeyStore keys)
{
    private readonly ConcurrentDictionary<string, (int Count, DateTime First)> _failures = new();

    private static readonly string[] AdminPaths =
        ["/api/pull", "/api/push", "/api/create", "/api/copy", "/api/delete", "/api/blobs"];

    public static bool IsAdminPath(PathString path) => AdminPaths.Any(p => path.StartsWithSegments(p));

    // 經過 Tailscale serve 或其他反向代理時，來源雖是 127.0.0.1 但實際是遠端，不能視為本機。
    // X-AiLocalSync-Check：AiLocalSync 替遠端的網頁發的檢查請求（網址檢查、頁面檢查）。工具跑在伺服器這台電腦時來源也是 127.0.0.1，
    // 不擋的話，拿得到任何一把 Key 的人就能經由檢查功能使用只限本機的服務開關與模型管理
    public static bool IsTrulyLocal(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is null || !IPAddress.IsLoopback(ip)) return false;
        var h = ctx.Request.Headers;
        return !h.ContainsKey("X-Forwarded-For") && !h.ContainsKey("Forwarded") && !h.ContainsKey("Tailscale-User-Login") && !h.ContainsKey("X-AiLocalSync-Check");
    }

    public AuthResult Check(HttpContext ctx)
    {
        if (options.AllowLocalWithoutKey && IsTrulyLocal(ctx)) return AuthResult.Ok;

        var ip = ctx.Connection.RemoteIpAddress?.ToString() ?? "unknown";
        var window = TimeSpan.FromMinutes(options.AuthLockoutMinutes);
        if (_failures.TryGetValue(ip, out var f) && DateTime.UtcNow - f.First > window)
        {
            _failures.TryRemove(ip, out _);
            f = default;
        }
        if (f.Count >= options.MaxAuthFailuresPerIp) return AuthResult.Locked;

        var key = ExtractKey(ctx.Request);
        if (key is not null && options.ApiKeys.Any(k => FixedEquals(k, key)))
        {
            keys.Touch(key);
            return AuthResult.Ok;
        }

        // 沒帶 Key 不算猜測（網頁尚未設定 Key 時會連續送出多個請求），只有帶錯 Key 才計入鎖定次數
        if (key is null) return AuthResult.Invalid;
        _failures.AddOrUpdate(ip, _ => (1, DateTime.UtcNow), (_, old) => (old.Count + 1, old.First));
        return AuthResult.Invalid;
    }

    private static string? ExtractKey(HttpRequest req)
    {
        var auth = req.Headers.Authorization.ToString();
        if (auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)) return auth[7..].Trim();
        var x = req.Headers["x-api-key"].ToString();
        return string.IsNullOrWhiteSpace(x) ? null : x.Trim();
    }

    private static bool FixedEquals(string a, string b) =>
        !string.IsNullOrEmpty(a) &&
        CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(a), Encoding.UTF8.GetBytes(b));
}

public class RequestLog(string directory)
{
    private readonly object _lock = new();

    public void Write(string line)
    {
        try
        {
            lock (_lock)
            {
                Directory.CreateDirectory(directory);
                File.AppendAllText(Path.Combine(directory, $"gateway-{DateTime.Now:yyyyMMdd}.log"),
                    $"{DateTime.Now:HH:mm:ss} {line}{Environment.NewLine}");
            }
        }
        catch { /* 紀錄失敗不影響服務 */ }
    }
}
