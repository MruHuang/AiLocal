using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LocalAiGateway;

/// <summary>
/// 目前有誰在用哪個模型。起因（2026-12-29）：兩個人同時用不同的模型，顯示卡放不下，兩邊都跑不動，
/// 而使用者看不出原因。閘道記下經過它的模型請求，網頁才能提醒「另一位使用者正在用別的模型」。
/// 只存在記憶體；對外只說「是不是你自己」，不透露 Key 或位址。
/// </summary>
public sealed partial class ActivityTracker
{
    /// <summary>Queued：使用者選了「禮讓排隊」，正在等別人的模型用完，還沒有送給 Ollama。</summary>
    public sealed record Entry(long Id, string Owner, string Model, string Kind, DateTime StartedUtc, bool Queued = false, bool Background = false);

    /// <summary>請求帶這個標頭（值是 1 或 wait）表示願意排隊。</summary>
    public const string QueueHeader = "X-AiLocal-Queue";
    /// <summary>最多等這麼久；超過就直接開始，避免卡住的請求讓後面的人永遠等下去。</summary>
    public static readonly TimeSpan MaxQueueWait = TimeSpan.FromMinutes(10);

    private readonly ConcurrentDictionary<long, Entry> _active = new();
    private readonly object _gate = new();
    private long _next;
    private long _lastInteractiveTicks; // 最後一次有使用者的對話請求結束的時間

    /// <summary>使用者的請求結束後，背景工作再等這麼久才接著做：使用者通常馬上會問下一句（代理模式一輪接一輪）。</summary>
    public static readonly TimeSpan BackgroundIdleGrace = TimeSpan.FromSeconds(15);

    public IDisposable Begin(string owner, string model, string kind)
    {
        var id = Interlocked.Increment(ref _next);
        _active[id] = new Entry(id, owner, model, kind, DateTime.UtcNow);
        return new Scope(this, id);
    }

    public static bool WantsQueue(HttpRequest req) =>
        req.Headers.TryGetValue(QueueHeader, out var v) && v.ToString().Trim().ToLowerInvariant() is "1" or "wait" or "true";

    /// <summary>
    /// 禮讓排隊：別人正在用「不同的模型」對話時先等著，等對方結束才開始（同一個模型不用等，Ollama 自己會排隊）。
    /// 比自己早排隊、要用不同模型的人也要先讓，免得後來的人一直插隊。用戶端中斷時丟出 OperationCanceledException。
    /// </summary>
    /// <remarks>
    /// voluntary 是 false 時（使用者沒有選禮讓排隊）只在「別人正在用獨佔的大模型」時才等：那種模型比顯示卡大，
    /// 這時再載入別的模型兩邊都會變得很慢（2026-12-30 使用者要求強制排隊）。
    /// </remarks>
    public async Task<IDisposable> BeginQueuedAsync(string owner, string model, string kind, CancellationToken ct, TimeSpan? maxWait = null, int pollMs = 500, bool voluntary = true)
    {
        var id = Interlocked.Increment(ref _next);
        var entry = new Entry(id, owner, model, kind, DateTime.UtcNow, Queued: true);
        _active[id] = entry;
        var scope = new Scope(this, id);
        var deadline = entry.StartedUtc + (maxWait ?? MaxQueueWait);
        try
        {
            while (true)
            {
                lock (_gate)
                {
                    if (DateTime.UtcNow >= deadline || !MustWait(entry, voluntary))
                    {
                        _active[id] = entry with { Queued = false };
                        return scope;
                    }
                }
                await Task.Delay(pollMs, ct);
            }
        }
        catch
        {
            scope.Dispose();
            throw;
        }
    }

    /// <summary>
    /// 背景工作（旅遊剪輯的看畫面與排腳本）：最花時間但不急著要結果，所以讓給使用者——有任何使用者的對話請求
    /// 在進行或排隊、或剛結束不到 <see cref="BackgroundIdleGrace"/> 時先等著，都沒人用了才開始。
    /// 一次請求（看一段素材）開始後不會被打斷，下一段開始前會再讓一次。沒有等待上限，工作本身可以取消。
    /// onWait 在開始等待與結束等待時各呼叫一次。（2026-12-30 使用者要求）
    /// </summary>
    public async Task<IDisposable> BeginBackgroundAsync(string model, string kind, CancellationToken ct, Action<bool>? onWait = null, int pollMs = 500, TimeSpan? idleGrace = null)
    {
        var id = Interlocked.Increment(ref _next);
        var entry = new Entry(id, "server", model, kind, DateTime.UtcNow, Queued: true, Background: true);
        _active[id] = entry;
        var scope = new Scope(this, id);
        var grace = idleGrace ?? BackgroundIdleGrace;
        var waiting = false;
        try
        {
            while (true)
            {
                lock (_gate)
                {
                    var busy = _active.Values.Any(e => !e.Background && e.Kind == "chat") ||
                        DateTime.UtcNow.Ticks - Interlocked.Read(ref _lastInteractiveTicks) < grace.Ticks;
                    if (!busy)
                    {
                        _active[id] = entry with { Queued = false, StartedUtc = DateTime.UtcNow };
                        if (waiting) onWait?.Invoke(false);
                        return scope;
                    }
                }
                if (!waiting) { waiting = true; onWait?.Invoke(true); }
                await Task.Delay(pollMs, ct);
            }
        }
        catch
        {
            scope.Dispose();
            throw;
        }
    }

    /// <summary>判斷模型是不是獨佔的大模型；預設看模型目錄，測試時可以換掉。</summary>
    public Func<string, bool> IsExclusive { get; set; } = OllamaApi.CatalogExclusive;

    private bool MustWait(Entry me, bool voluntary) => _active.Values.Any(e =>
        e.Id != me.Id && e.Owner != me.Owner && e.Kind == "chat" && e.Model.Length > 0 && !e.Background && // 背景工作會讓人，不用等它
        !e.Model.Equals(me.Model, StringComparison.OrdinalIgnoreCase) && (!e.Queued || e.Id < me.Id) &&
        (voluntary || IsExclusive(e.Model)));

    public IReadOnlyList<Entry> Snapshot() => _active.Values.OrderBy(e => e.StartedUtc).ToList();

    private sealed class Scope(ActivityTracker owner, long id) : IDisposable
    {
        public void Dispose()
        {
            if (owner._active.TryRemove(id, out var e) && !e.Background && e.Kind == "chat" && !e.Queued)
                Interlocked.Exchange(ref owner._lastInteractiveTicks, DateTime.UtcNow.Ticks);
        }
    }

    /// <summary>同一把 Key 在同一個位址算同一個人（兩台電腦共用一把 Key 時仍然分得出來）。</summary>
    public static string OwnerOf(HttpContext ctx, GatewayOptions options)
    {
        var index = SyncCaller.KeyIndex(ctx.Request, options);
        return (index >= 0 ? $"key-{index + 1}" : "nokey") + "@" + ctx.Connection.RemoteIpAddress;
    }

    /// <summary>會讓模型運算的請求才記錄；回傳種類，其他（模型清單、狀態查詢）回傳 null。</summary>
    public static string? KindOf(HttpRequest req)
    {
        if (!HttpMethods.IsPost(req.Method)) return null;
        return req.Path.Value?.TrimEnd('/').ToLowerInvariant() switch
        {
            "/api/chat" or "/v1/chat/completions" or "/v1/responses" => "chat",
            "/api/generate" or "/v1/completions" => "generate",
            "/api/embed" or "/api/embeddings" or "/v1/embeddings" => "embed",
            _ => null
        };
    }

    [GeneratedRegex("\"model\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.){1,200})\"")]
    private static partial Regex ModelField();

    /// <summary>從請求內容的開頭找出 model 欄位（不解析整份 JSON：對話可能帶好幾 MB 的圖片）。</summary>
    public static string ModelIn(string bodyStart)
    {
        var m = ModelField().Match(bodyStart);
        if (!m.Success) return "";
        try { return JsonSerializer.Deserialize<string>("\"" + m.Groups[1].Value + "\"") ?? ""; }
        catch (JsonException) { return m.Groups[1].Value; }
    }

    /// <summary>讀請求內容的前幾 KB 找模型名稱，再把串流倒回開頭讓轉送照常進行。</summary>
    public static async Task<string> PeekModelAsync(HttpRequest req, CancellationToken ct)
    {
        try
        {
            req.EnableBuffering();
            var buffer = new byte[16384];
            var total = 0;
            while (total < buffer.Length)
            {
                var n = await req.Body.ReadAsync(buffer.AsMemory(total), ct);
                if (n == 0) break;
                total += n;
            }
            req.Body.Position = 0;
            return ModelIn(Encoding.UTF8.GetString(buffer, 0, total));
        }
        catch (Exception ex) when (ex is IOException or InvalidOperationException or NotSupportedException)
        {
            return "";
        }
    }
}

/// <summary>用 nvidia-smi 讀顯示卡的使用率與記憶體；沒有 NVIDIA 顯示卡時是 null。結果快取兩秒，多人同時開著網頁也只查一次。</summary>
public sealed class GpuMonitor
{
    public sealed record Gpu(string Name, int Utilization, int MemoryUsedMB, int MemoryTotalMB, int Temperature);

    private readonly SemaphoreSlim _lock = new(1, 1);
    private readonly string? _exe = FindExe();
    private DateTime _at = DateTime.MinValue;
    private Gpu? _last;

    private static string? FindExe()
    {
        var path = Path.Combine(Environment.SystemDirectory, "nvidia-smi.exe");
        return File.Exists(path) ? path : null;
    }

    public async Task<Gpu?> ReadAsync(CancellationToken ct)
    {
        if (_exe is null) return null;
        await _lock.WaitAsync(ct);
        try
        {
            if (DateTime.UtcNow - _at < TimeSpan.FromSeconds(2)) return _last;
            _last = await QueryAsync(_exe, ct);
            _at = DateTime.UtcNow;
            return _last;
        }
        finally
        {
            _lock.Release();
        }
    }

    private static async Task<Gpu?> QueryAsync(string exe, CancellationToken ct)
    {
        try
        {
            using var p = Process.Start(new ProcessStartInfo(exe,
                "--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits")
            {
                RedirectStandardOutput = true, UseShellExecute = false, CreateNoWindow = true
            });
            if (p is null) return null;
            using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            cts.CancelAfter(TimeSpan.FromSeconds(4));
            string output;
            try
            {
                output = await p.StandardOutput.ReadToEndAsync(cts.Token);
                await p.WaitForExitAsync(cts.Token);
            }
            catch (OperationCanceledException)
            {
                try { p.Kill(true); } catch (InvalidOperationException) { }
                return null;
            }
            return Parse(output);
        }
        catch (Exception ex) when (ex is System.ComponentModel.Win32Exception or IOException or InvalidOperationException)
        {
            return null;
        }
    }

    /// <summary>有多張顯示卡時取記憶體最大的那一張（模型跑在那上面）。</summary>
    public static Gpu? Parse(string output)
    {
        Gpu? best = null;
        foreach (var line in output.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            var parts = line.Split(',', StringSplitOptions.TrimEntries);
            if (parts.Length < 5) continue;
            static int Num(string s) => int.TryParse(s, NumberStyles.Integer, CultureInfo.InvariantCulture, out var v) ? v : 0;
            var gpu = new Gpu(parts[0], Num(parts[1]), Num(parts[2]), Num(parts[3]), Num(parts[4]));
            if (gpu.MemoryTotalMB > 0 && (best is null || gpu.MemoryTotalMB > best.MemoryTotalMB)) best = gpu;
        }
        return best;
    }
}

public static class ActivityEndpoints
{
    /// <summary>GET /gateway/activity：顯示卡狀態、已載入的模型、正在進行的請求。網頁每幾秒問一次。</summary>
    public static void MapActivityEndpoints(this WebApplication app)
    {
        app.MapGet("/gateway/activity", async (HttpContext ctx, ActivityTracker tracker, GpuMonitor gpuMonitor, PowerControl power,
            GatewayOptions options, IHttpClientFactory factory, CancellationToken ct) =>
        {
            var me = ActivityTracker.OwnerOf(ctx, options);
            var now = DateTime.UtcNow;
            var active = tracker.Snapshot().Select(e => new
            {
                model = e.Model,
                kind = e.Kind,
                mine = e.Owner == me,
                state = e.Queued ? "queued" : "running",
                background = e.Background,
                seconds = (int)Math.Max(0, (now - e.StartedUtc).TotalSeconds)
            }).ToArray();

            var loaded = new List<object>();
            var paused = power.IsPaused;
            if (!paused)
            {
                try
                {
                    using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    cts.CancelAfter(TimeSpan.FromSeconds(4));
                    using var doc = JsonDocument.Parse(await factory.CreateClient("ollama").GetStringAsync("api/ps", cts.Token));
                    if (doc.RootElement.TryGetProperty("models", out var models))
                        foreach (var m in models.EnumerateArray())
                        {
                            var size = m.TryGetProperty("size", out var s) ? s.GetInt64() : 0;
                            var vram = m.TryGetProperty("size_vram", out var v) ? v.GetInt64() : 0;
                            loaded.Add(new
                            {
                                name = m.GetProperty("name").GetString(),
                                sizeGB = Math.Round(size / 1073741824.0, 1),
                                vramGB = Math.Round(vram / 1073741824.0, 1),
                                gpuPercent = size > 0 ? (int)Math.Round(100.0 * vram / size) : 0,
                                contextLength = m.TryGetProperty("context_length", out var c) ? c.GetInt32() : 0,
                                expiresAt = m.TryGetProperty("expires_at", out var x) ? x.GetString() : null
                            });
                        }
                }
                catch (Exception ex) when (ex is HttpRequestException or OperationCanceledException or JsonException or InvalidOperationException or KeyNotFoundException)
                {
                    // Ollama 沒回應時清單留空，其他資訊照樣回傳
                }
            }

            var gpu = await gpuMonitor.ReadAsync(ct);
            return Results.Json(new
            {
                paused,
                gpu = gpu is null ? null : new
                {
                    name = gpu.Name, utilization = gpu.Utilization, memoryUsedMB = gpu.MemoryUsedMB,
                    memoryTotalMB = gpu.MemoryTotalMB, temperature = gpu.Temperature
                },
                loaded,
                active
            });
        });
    }
}
