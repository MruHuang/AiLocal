using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Security.Cryptography;
using System.Text;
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
builder.Services.AddSingleton<AuthGuard>();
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

var app = builder.Build();
var log = app.Services.GetRequiredService<RequestLog>();

// 存取紀錄
app.Use(async (ctx, next) =>
{
    var sw = Stopwatch.StartNew();
    await next();
    if (ctx.Request.Path.StartsWithSegments("/v1") || ctx.Request.Path.StartsWithSegments("/api"))
        log.Write($"{ctx.Connection.RemoteIpAddress} {ctx.Request.Method} {ctx.Request.Path} {ctx.Response.StatusCode} {sw.ElapsedMilliseconds}ms");
});

app.UseCors();
app.UseDefaultFiles();
app.UseStaticFiles();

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
    await next();
});

app.MapGet("/health", async (IHttpClientFactory f) =>
{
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

// 反向代理到 Ollama：/v1/*（OpenAI 相容）與 /api/*（Ollama 原生）
app.Map("/v1/{**rest}", Proxy);
app.Map("/api/{**rest}", Proxy);

app.Run();

static async Task Proxy(HttpContext ctx, IHttpClientFactory factory)
{
    var client = factory.CreateClient("ollama");
    var target = ctx.Request.Path.Value!.TrimStart('/') + ctx.Request.QueryString;
    using var req = new HttpRequestMessage(new HttpMethod(ctx.Request.Method), target);

    if (ctx.Request.ContentLength > 0 || ctx.Request.Headers.TransferEncoding.Count > 0)
    {
        req.Content = new StreamContent(ctx.Request.Body);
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
    public string[] ApiKeys { get; set; } = [];
    public bool AllowLocalWithoutKey { get; set; } = true;
    public string[] AllowedOrigins { get; set; } = ["*"];
    public int MaxAuthFailuresPerIp { get; set; } = 10;
    public int AuthLockoutMinutes { get; set; } = 15;
    public string LogDirectory { get; set; } = "logs";
}

public enum AuthResult { Ok, Invalid, Locked }

public class AuthGuard(GatewayOptions options)
{
    private readonly ConcurrentDictionary<string, (int Count, DateTime First)> _failures = new();

    private static readonly string[] AdminPaths =
        ["/api/pull", "/api/push", "/api/create", "/api/copy", "/api/delete", "/api/blobs"];

    public static bool IsAdminPath(PathString path) => AdminPaths.Any(p => path.StartsWithSegments(p));

    // 經過 Tailscale serve 或其他反向代理時，來源雖是 127.0.0.1 但實際是遠端，不能視為本機
    public static bool IsTrulyLocal(HttpContext ctx)
    {
        var ip = ctx.Connection.RemoteIpAddress;
        if (ip is null || !IPAddress.IsLoopback(ip)) return false;
        var h = ctx.Request.Headers;
        return !h.ContainsKey("X-Forwarded-For") && !h.ContainsKey("Forwarded") && !h.ContainsKey("Tailscale-User-Login");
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
        if (key is not null && options.ApiKeys.Any(k => FixedEquals(k, key))) return AuthResult.Ok;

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
