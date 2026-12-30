using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LocalAiGateway;

/// <summary>閘道內部呼叫 Ollama（模型清單、旅遊剪輯的影像分析與腳本）。</summary>
public sealed class OllamaApi(IHttpClientFactory factory, ActivityTracker activity)
{
    // 以「名稱@digest」快取模型能力，模型更新後 digest 會變，自動重新查詢
    private readonly ConcurrentDictionary<string, string[]> _capabilities = new();

    // 模型目錄（models.json）裡替網頁設定的上下文長度；檔案有變動時重新讀
    private static readonly object CatalogLock = new();
    private static DateTime _catalogStamp;
    private static Dictionary<string, int> _chatNumCtx = new(StringComparer.OrdinalIgnoreCase);
    private static HashSet<string> _exclusive = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>
    /// 模型目錄的 chatNumCtx：網頁對話用這個上下文長度。閘道自己發出的請求（統計報告、旅遊剪輯）也至少用這麼大，
    /// 否則同一個模型兩種長度，Ollama 每換一次就要重新載入。目錄沒有設定時回傳 0。
    /// </summary>
    public static int CatalogNumCtx(string model)
    {
        lock (CatalogLock)
        {
            LoadCatalog();
            return _chatNumCtx.TryGetValue(Bare(model), out var ctx) ? ctx : 0;
        }
    }

    /// <summary>
    /// 模型目錄標了 exclusive 的模型（比顯示卡大，執行時別的模型一載入兩邊都會變慢），以及它們的 Agent 版本：
    /// 有人正在用的時候，其他使用者的對話請求一律排隊（ActivityTracker）。
    /// </summary>
    public static bool CatalogExclusive(string model)
    {
        lock (CatalogLock)
        {
            LoadCatalog();
            return _exclusive.Contains(Bare(model));
        }
    }

    private static string Bare(string model) => model.EndsWith(":latest", StringComparison.OrdinalIgnoreCase) ? model[..^7] : model;

    // 呼叫前要先鎖住 CatalogLock
    private static void LoadCatalog()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "models.json");
        try
        {
            var stamp = File.GetLastWriteTimeUtc(path);
            if (stamp == _catalogStamp) return;
            var map = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            var exclusive = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (File.Exists(path))
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(path),
                    new JsonDocumentOptions { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true });
                if (doc.RootElement.TryGetProperty("models", out var models) && models.ValueKind == JsonValueKind.Array)
                    foreach (var m in models.EnumerateArray())
                    {
                        if (!m.TryGetProperty("name", out var n) || n.ValueKind != JsonValueKind.String) continue;
                        if (m.TryGetProperty("chatNumCtx", out var c) && c.TryGetInt32(out var value) && value > 0) map[n.GetString()!] = value;
                        if (m.TryGetProperty("exclusive", out var x) && x.ValueKind == JsonValueKind.True) exclusive.Add(n.GetString()!);
                    }
                if (doc.RootElement.TryGetProperty("agentVariants", out var variants) && variants.ValueKind == JsonValueKind.Array)
                    foreach (var v in variants.EnumerateArray())
                        if (v.TryGetProperty("name", out var n) && n.ValueKind == JsonValueKind.String &&
                            v.TryGetProperty("from", out var f) && f.ValueKind == JsonValueKind.String && exclusive.Contains(f.GetString()!))
                            exclusive.Add(n.GetString()!);
            }
            _chatNumCtx = map;
            _exclusive = exclusive;
            _catalogStamp = stamp;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            // 讀不到目錄：維持上一次的內容
        }
    }

    public sealed record ModelInfo(string Name, double SizeGB, string? Family, string? ParameterSize, string[] Capabilities);

    public async Task<List<ModelInfo>> ListModelsAsync(CancellationToken ct)
    {
        var client = factory.CreateClient("ollama");
        using var tags = JsonDocument.Parse(await client.GetStringAsync("api/tags", ct));
        var result = new List<ModelInfo>();
        if (!tags.RootElement.TryGetProperty("models", out var models) || models.ValueKind != JsonValueKind.Array) return result;

        foreach (var m in models.EnumerateArray())
        {
            var name = m.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
            if (name.Length == 0) continue;
            var digest = m.TryGetProperty("digest", out var d) ? d.GetString() ?? "" : "";
            var size = m.TryGetProperty("size", out var s) && s.TryGetInt64(out var bytes) ? bytes : 0;
            string? family = null, parameterSize = null;
            if (m.TryGetProperty("details", out var det) && det.ValueKind == JsonValueKind.Object)
            {
                family = det.TryGetProperty("family", out var f) ? f.GetString() : null;
                parameterSize = det.TryGetProperty("parameter_size", out var p) ? p.GetString() : null;
            }

            var key = name + "@" + digest;
            if (!_capabilities.TryGetValue(key, out var caps))
            {
                caps = await ShowCapabilitiesAsync(client, name, ct);
                if (caps.Length > 0) _capabilities[key] = caps;
            }
            result.Add(new ModelInfo(name, Math.Round(size / 1073741824.0, 1), family, parameterSize, caps));
        }
        result.Sort((a, b) => string.CompareOrdinal(a.Name, b.Name));
        return result;
    }

    private static async Task<string[]> ShowCapabilitiesAsync(HttpClient client, string name, CancellationToken ct)
    {
        try
        {
            using var body = new StringContent(JsonSerializer.Serialize(new { model = name }), Encoding.UTF8, "application/json");
            using var res = await client.PostAsync("api/show", body, ct);
            if (!res.IsSuccessStatusCode) return [];
            using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(ct));
            if (doc.RootElement.TryGetProperty("capabilities", out var caps) && caps.ValueKind == JsonValueKind.Array)
                return caps.EnumerateArray().Select(c => c.GetString() ?? "").Where(c => c.Length > 0).ToArray();
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException) { /* 舊版 Ollama 沒有 capabilities，視為未知 */ }
        return [];
    }

    /// <summary>
    /// 非串流對話。format 可傳 JSON Schema 取得結構化輸出；預設關閉思考模式以加快速度。
    /// </summary>
    public async Task<string> ChatAsync(string model, IReadOnlyList<object> messages, JsonNode? format,
        double temperature, int numCtx, TimeSpan timeout, CancellationToken ct, bool background = false, Action<bool>? onWait = null)
    {
        var client = factory.CreateClient("ollama");
        // 伺服器自己發出的請求。背景工作（旅遊剪輯）讓給所有使用者；其他（統計報告，呼叫的人在等）只在有人用獨佔的大模型時排隊。
        // 逾時從真的開始算，等待的時間不算。
        using var busy = background
            ? await activity.BeginBackgroundAsync(model, "chat", ct, onWait)
            : await activity.BeginQueuedAsync("server", model, "chat", ct, voluntary: false);
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);

        var body = new JsonObject
        {
            ["model"] = model,
            ["messages"] = JsonSerializer.SerializeToNode(messages),
            ["stream"] = false,
            ["think"] = false,
            ["options"] = new JsonObject { ["temperature"] = temperature, ["num_ctx"] = Math.Max(numCtx, CatalogNumCtx(model)) }
        };
        if (format is not null) body["format"] = format.DeepClone();

        try
        {
            var (ok, text) = await PostChatAsync(client, body, cts.Token);
            if (!ok && text.Contains("think", StringComparison.OrdinalIgnoreCase))
            {
                // 不接受 think 參數的模型（或舊版 Ollama）：拿掉後重試
                body.Remove("think");
                (ok, text) = await PostChatAsync(client, body, cts.Token);
            }
            if (!ok) throw new InvalidOperationException(FriendlyError(model, text));

            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.GetProperty("message").GetProperty("content").GetString() ?? "";
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            throw new TimeoutException($"模型 {model} 回應逾時（超過 {timeout.TotalMinutes:0} 分鐘）");
        }
        catch (HttpRequestException ex)
        {
            throw new InvalidOperationException("無法連線到 Ollama：" + ex.Message, ex);
        }
    }

    private static async Task<(bool Ok, string Text)> PostChatAsync(HttpClient client, JsonObject body, CancellationToken ct)
    {
        using var content = new StringContent(body.ToJsonString(), Encoding.UTF8, "application/json");
        using var res = await client.PostAsync("api/chat", content, ct);
        return (res.IsSuccessStatusCode, await res.Content.ReadAsStringAsync(ct));
    }

    /// <summary>錯誤訊息裡有這段文字時，代表模型不存在，後續步驟不必再試。</summary>
    public const string MissingModelHint = "ollama pull";

    private static string FriendlyError(string model, string text)
    {
        var msg = text;
        try
        {
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.TryGetProperty("error", out var e)) msg = e.GetString() ?? text;
        }
        catch (JsonException) { }
        if (msg.Contains("not found", StringComparison.OrdinalIgnoreCase))
            return $"伺服器上沒有模型 {model}，請在伺服器執行：{MissingModelHint} {model}";
        return $"模型 {model} 回應錯誤：{msg}";
    }

    /// <summary>從模型回覆中取出 JSON 物件（容忍 ```json 區塊或前後多餘的文字）。</summary>
    public static JsonNode? ParseJsonLoose(string text)
    {
        var start = text.IndexOf('{');
        var end = text.LastIndexOf('}');
        if (start < 0 || end <= start) return null;
        try { return JsonNode.Parse(text[start..(end + 1)]); }
        catch (JsonException) { return null; }
    }
}
