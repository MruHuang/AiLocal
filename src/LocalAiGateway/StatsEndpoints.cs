using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Jint;
using Jint.Runtime;

namespace LocalAiGateway;

/// <summary>
/// 統計分析 API：其他程式送表格（CSV 或 JSON），回傳程式算好的統計量、摘要句與 AI 寫的報告。
/// 統計量由 wwwroot/stats-core.js 計算（和統計分析頁面同一份程式，用 Jint 在伺服器上執行），模型只負責寫報告。
/// </summary>
public static partial class StatsEndpoints
{
    private const int MaxBodyBytes = 20 * 1024 * 1024;
    private static readonly string[] ReportRoles = ["main", "reasoning", "general", "coder-max", "coder"];

    // 計算只吃 CPU：同時最多兩個，避免大量請求拖慢閘道的其他功能
    private static readonly SemaphoreSlim Slots = new(2, 2);

    public static void MapStatsEndpoints(this WebApplication app)
    {
        app.MapPost("/gateway/stats/analyze", async (HttpContext ctx, OllamaApi ollama, PowerControl power, WebTools web, CancellationToken ct) =>
        {
            JsonObject req;
            try { req = await ReadRequestAsync(ctx, ct); }
            catch (BadRequestException ex) { return Error(ex.StatusCode, ex.Message); }

            var total = Stopwatch.StartNew();
            JsonObject computed;
            await Slots.WaitAsync(ct);
            try { computed = await Task.Run(() => Compute(req.ToJsonString()), ct); }
            catch (Exception ex) when (ex is TimeoutException or MemoryLimitExceededException or RecursionDepthOverflowException or StatementsCountOverflowException)
            {
                return Error(422, "資料太大或太複雜，計算超過上限，請先篩選需要分析的部分");
            }
            catch (JavaScriptException ex) { return Error(500, "統計引擎發生錯誤：" + ex.Message); }
            finally { Slots.Release(); }

            if (computed["ok"]?.GetValue<bool>() != true)
                return Results.Json(new { error = computed["error"]?.GetValue<string>() ?? "無法分析", warnings = computed["warnings"] }, statusCode: 422);

            var result = (JsonObject)computed["result"]!;
            computed.Remove("result");
            result["report"] = null;

            if (Flag(req, "report", true))
            {
                var prompt = computed["prompt"]!;
                var chat = Stopwatch.StartNew();
                try
                {
                    if (power.IsPaused) throw new InvalidOperationException("AiLocal 已暫停（遊戲模式），沒有產生報告");
                    var model = await PickModelAsync(Text(req, "model"), ollama, ct);
                    result["model"] = model;
                    var user = prompt["user"]!.GetValue<string>();
                    if (Flag(req, "web", false))
                    {
                        // 聯網查名詞與背景：查不到或失敗都不影響報告，只在 webError 說明
                        try
                        {
                            var found = await LookupAsync(computed["lookup"]!, model, ollama, web, ct);
                            result["webQueries"] = found.Queries;
                            result["sources"] = found.Sources;
                            if (found.Text.Length > 0) user += "\n\n" + found.Text;
                            else result["webError"] = found.Error ?? "沒有查到可用的網路資料";
                        }
                        catch (Exception ex) when (!ct.IsCancellationRequested && ex is not JavaScriptException)
                        {
                            result["webError"] = "聯網查詢失敗：" + WebTools.Describe(ex);
                        }
                    }
                    var messages = new List<object>
                    {
                        new { role = "system", content = prompt["system"]!.GetValue<string>() },
                        new { role = "user", content = user }
                    };
                    // 追問：之前的問答接在資料後面，新的問題放最後
                    foreach (var m in prompt["history"]?.AsArray() ?? [])
                        messages.Add(new { role = m!["role"]!.GetValue<string>(), content = m["content"]!.GetValue<string>() });
                    var followup = prompt["followup"]?.GetValue<string>() ?? "";
                    if (followup.Length > 0) messages.Add(new { role = "user", content = followup });
                    var text = await ollama.ChatAsync(model, messages, null, 0.3, 16384, TimeSpan.FromMinutes(10), ct);
                    result["report"] = ThinkBlock().Replace(text, "").Trim();
                    result["reportSeconds"] = Math.Round(chat.Elapsed.TotalSeconds, 1);
                }
                catch (Exception ex) when (ex is InvalidOperationException or TimeoutException or HttpRequestException)
                {
                    // 統計量已經算好：照樣回傳，報告的部分說明原因
                    result["reportError"] = ex is HttpRequestException ? "連不到模型服務（Ollama）：" + ex.Message : ex.Message;
                }
            }
            result["elapsedSeconds"] = Math.Round(total.Elapsed.TotalSeconds, 1);
            return Results.Text(result.ToJsonString(), "application/json; charset=utf-8");
        });
    }

    private static IResult Error(int status, string message) => Results.Json(new { error = message }, statusCode: status);

    private sealed class BadRequestException(int statusCode, string message) : Exception(message)
    {
        public int StatusCode { get; } = statusCode;
    }

    /// <summary>
    /// 兩種送法：application/json（{ csv | rows | tables, transpose, unit, question, history, web, report, model }），
    /// 或直接把 CSV 當成內容（text/csv、text/plain），其他選項放在網址參數。
    /// </summary>
    private static async Task<JsonObject> ReadRequestAsync(HttpContext ctx, CancellationToken ct)
    {
        if (ctx.Request.ContentLength > MaxBodyBytes) throw new BadRequestException(413, "內容超過 20 MB");
        using var ms = new MemoryStream();
        var buffer = new byte[81920];
        int read;
        while ((read = await ctx.Request.Body.ReadAsync(buffer, ct)) > 0)
        {
            ms.Write(buffer, 0, read);
            if (ms.Length > MaxBodyBytes) throw new BadRequestException(413, "內容超過 20 MB");
        }
        var bytes = ms.ToArray();
        if (bytes.Length == 0) throw new BadRequestException(400, "沒有內容：請送 JSON（csv 或 rows）或直接送 CSV 文字");

        var type = ctx.Request.ContentType ?? "";
        JsonObject req;
        if (type.StartsWith("text/", StringComparison.OrdinalIgnoreCase))
        {
            req = new JsonObject { ["csv"] = DecodeText(bytes) };
        }
        else
        {
            try { req = JsonNode.Parse(bytes) as JsonObject ?? throw new JsonException(); }
            catch (JsonException) { throw new BadRequestException(400, "內容不是正確的 JSON；要直接送 CSV 請把 Content-Type 設為 text/csv"); }
        }
        // 網址參數可以補上或覆寫選項（直接送 CSV 時只能用這個方式）
        foreach (var name in new[] { "question", "model", "unit", "delimiter" })
            if (ctx.Request.Query.TryGetValue(name, out var v) && !string.IsNullOrWhiteSpace(v)) req[name] = v.ToString();
        foreach (var name in new[] { "report", "transpose", "web" })
            if (ctx.Request.Query.TryGetValue(name, out var v) && bool.TryParse(v, out var b)) req[name] = b;
        return req;
    }

    /// <summary>CSV 的編碼：有 BOM 照 BOM；否則先當 UTF-8，不合法就當 Big5（Excel 另存的 CSV）。</summary>
    private static string DecodeText(byte[] bytes)
    {
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) return Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2);
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF) return Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2);
        try { return new UTF8Encoding(false, true).GetString(bytes).TrimStart('\uFEFF'); }
        catch (DecoderFallbackException)
        {
            Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
            return Encoding.GetEncoding(950).GetString(bytes);
        }
    }

    private static bool Flag(JsonObject req, string name, bool fallback) =>
        req[name] is JsonValue v && v.TryGetValue<bool>(out var b) ? b : fallback;

    private static string Text(JsonObject req, string name) =>
        req[name] is JsonValue v && v.TryGetValue<string>(out var s) ? s.Trim() : "";

    /// <summary>每個請求用新的 JS 引擎（互不影響）；限制時間、記憶體與遞迴深度。</summary>
    private static JsonObject Compute(string requestJson) => (JsonObject)JsonNode.Parse(RunJs("analyzeJson", requestJson))!;

    private sealed record Lookup(JsonArray Queries, JsonNode Sources, string Text, string? Error);

    /// <summary>
    /// 聯網查詢：請模型挑最多 3 個搜尋關鍵字 → 各搜尋一次並讀第一個網頁 → 整理成附在提示後面的參考資料。
    /// 關鍵字的解析與文字的整理都在 stats-core.js（網頁版用同一份）。
    /// </summary>
    private static async Task<Lookup> LookupAsync(JsonNode lookup, string model, OllamaApi ollama, WebTools web, CancellationToken ct)
    {
        string picked;
        try
        {
            picked = await ollama.ChatAsync(model, new object[]
            {
                new { role = "system", content = lookup["system"]!.GetValue<string>() },
                new { role = "user", content = lookup["user"]!.GetValue<string>() }
            }, null, 0, 8192, TimeSpan.FromMinutes(3), ct);
        }
        catch (Exception ex) when (ex is InvalidOperationException or TimeoutException) { picked = ""; } // 用備用的關鍵字

        var queries = JsonNode.Parse(RunJs("queriesJson", new JsonObject { ["text"] = picked, ["fallback"] = lookup["fallback"]!.DeepClone() }.ToJsonString()))!.AsArray();
        var items = new JsonArray();
        string? error = null;
        foreach (var q in queries)
        {
            var query = q!.GetValue<string>();
            JsonArray results;
            if (items.Count > 0 || error is not null) await Task.Delay(800, ct); // 連續查太快會被搜尋引擎限制
            try { results = JsonSerializer.SerializeToNode(await web.SearchAsync(query, 5, ct))!.AsArray(); }
            catch (Exception ex) when (!ct.IsCancellationRequested && ex is HttpRequestException or TaskCanceledException or InvalidOperationException)
            {
                error = "搜尋失敗：" + WebTools.Describe(ex);
                continue;
            }
            JsonNode? page = null;
            var first = results.FirstOrDefault()?["url"]?.GetValue<string>();
            if (first is not null && Uri.TryCreate(first, UriKind.Absolute, out var uri) && uri.Scheme is "http" or "https")
            {
                try { page = JsonSerializer.SerializeToNode(await web.FetchAsync(uri!, 3000, ct)); }
                catch (Exception) when (!ct.IsCancellationRequested) { /* 讀不到網頁就只用搜尋摘要 */ }
            }
            items.Add(new JsonObject { ["query"] = query, ["results"] = results, ["page"] = page });
        }
        var context = JsonNode.Parse(RunJs("webContextJson", new JsonObject { ["items"] = items }.ToJsonString()))!;
        return new Lookup(queries, context["sources"]!.DeepClone(), context["text"]!.GetValue<string>(), error);
    }

    private static string RunJs(string function, string inputJson)
    {
        var engine = new Engine(o =>
        {
            o.EnableModules(Path.Combine(AppContext.BaseDirectory, "wwwroot"));
            o.TimeoutInterval(TimeSpan.FromSeconds(30));
            // Jint 算的是這次執行累計配置的位元組（不是同時占用的量），大表格很快就累積到幾 GB
            o.LimitMemory(24L * 1024 * 1024 * 1024);
            o.LimitRecursion(256);
        });
        var module = engine.Modules.Import("./stats-api.js");
        return engine.Invoke(module.Get(function), inputJson).AsString();
    }

    /// <summary>指定的模型優先；沒指定就依模型目錄的角色，從已安裝的對話模型裡挑（和統計分析頁面的預設相同）。</summary>
    private static async Task<string> PickModelAsync(string wanted, OllamaApi ollama, CancellationToken ct)
    {
        if (wanted.Length > 0) return wanted.Length > 200 ? wanted[..200] : wanted;

        var installed = (await ollama.ListModelsAsync(ct))
            .Where(m => !m.Capabilities.Contains("embedding") && !m.Name.Contains("embed", StringComparison.OrdinalIgnoreCase) &&
                        !m.Name.Contains("-base", StringComparison.OrdinalIgnoreCase) &&
                        (m.Capabilities.Length == 0 || m.Capabilities.Contains("completion")))
            .Select(m => m.Name).ToList();
        if (installed.Count == 0) throw new InvalidOperationException("伺服器上沒有可以寫報告的模型");

        var path = Path.Combine(AppContext.BaseDirectory, "models.json");
        if (File.Exists(path))
        {
            try
            {
                using var doc = JsonDocument.Parse(await File.ReadAllTextAsync(path, ct),
                    new JsonDocumentOptions { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true });
                if (doc.RootElement.TryGetProperty("models", out var models) && models.ValueKind == JsonValueKind.Array)
                {
                    foreach (var role in ReportRoles)
                    {
                        foreach (var m in models.EnumerateArray())
                        {
                            if (!m.TryGetProperty("role", out var r) || r.GetString() != role) continue;
                            var name = m.TryGetProperty("name", out var n) ? n.GetString() ?? "" : "";
                            var hit = installed.FirstOrDefault(i => i == name || i == name + ":latest");
                            if (hit is not null) return hit;
                        }
                    }
                }
            }
            catch (JsonException) { /* 模型目錄壞掉就用第一個已安裝的模型 */ }
        }
        return installed[0];
    }

    // 部分模型（例如 deepseek-r1）會把思考過程寫在內文的 <think> 區塊
    [GeneratedRegex(@"<think>.*?</think>", RegexOptions.Singleline | RegexOptions.IgnoreCase)]
    private static partial Regex ThinkBlock();
}
