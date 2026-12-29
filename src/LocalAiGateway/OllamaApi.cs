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
        double temperature, int numCtx, TimeSpan timeout, CancellationToken ct)
    {
        var client = factory.CreateClient("ollama");
        using var busy = activity.Begin("server", model, "chat"); // 旅遊剪輯、統計報告：伺服器自己發出的請求
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);

        var body = new JsonObject
        {
            ["model"] = model,
            ["messages"] = JsonSerializer.SerializeToNode(messages),
            ["stream"] = false,
            ["think"] = false,
            ["options"] = new JsonObject { ["temperature"] = temperature, ["num_ctx"] = numCtx }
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
