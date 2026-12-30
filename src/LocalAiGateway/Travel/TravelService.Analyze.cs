using System.Globalization;
using System.Text.Json.Nodes;

namespace LocalAiGateway.Travel;

/// <summary>旅遊剪輯：用視覺模型分析每段素材的畫面，給出描述、精彩分數與標籤。</summary>
public sealed partial class TravelService
{
    public static readonly string[] SceneTags =
        ["風景", "建築", "街景", "美食", "人物", "自拍", "交通", "夜景", "自然", "海邊", "室內", "購物", "動物", "文化", "活動", "其他"];

    private static readonly JsonNode FramesSchema = JsonNode.Parse("""
        {"type":"object","properties":{
          "frames":{"type":"array","items":{"type":"object","properties":{
            "index":{"type":"integer"},"description":{"type":"string"},"score":{"type":"integer"},
            "tags":{"type":"array","items":{"type":"string"}}},
            "required":["index","description","score","tags"]}},
          "summary":{"type":"string"}},
         "required":["frames","summary"]}
        """)!;

    private static readonly JsonNode SingleFrameSchema = JsonNode.Parse("""
        {"type":"object","properties":{
          "description":{"type":"string"},"score":{"type":"integer"},
          "tags":{"type":"array","items":{"type":"string"}}},
         "required":["description","score","tags"]}
        """)!;

    private const string AnalystSystemPrompt = "你是專業的旅遊影片剪輯助理，擅長判斷畫面是否適合放進旅遊精華影片。只輸出 JSON。";

    public async Task AnalyzeAsync(TravelProject p, string model, bool force, JobContext job)
    {
        EnsureFfmpeg();
        var dir = store.Dir(p.Id);
        List<TravelClip> todo;
        lock (p) todo = p.Clips.Where(c => force || c.Frames.Count == 0 || c.Frames.Any(f => f.Desc is null)).ToList();
        if (todo.Count == 0)
        {
            job.Update(1, "所有素材都分析過了（要重做請勾選「全部重新分析」）");
            return;
        }

        var failed = 0;
        for (var i = 0; i < todo.Count; i++)
        {
            job.Token.ThrowIfCancellationRequested();
            var clip = todo[i];
            job.Update((double)i / todo.Count, $"分析素材 {i + 1}/{todo.Count}：{clip.OriginalName}");

            if (!await AnalyzeClipAsync(p, dir, model, clip, job)) failed++;
        }
        job.Update(1, failed == 0 ? $"共 {todo.Count} 段素材" : $"其中 {failed} 段 AI 看不出結果（可再按一次「AI 看畫面」重試）");
    }

    /// <summary>看一段素材並存檔。AI 看不出結果時回傳 false（畫面照樣留著、給預設分數）；模型沒安裝時丟 TravelException。</summary>
    private async Task<bool> AnalyzeClipAsync(TravelProject p, string dir, string model, TravelClip clip, JobContext job)
    {
        var frames = await ExtractAnalysisFramesAsync(dir, clip, job.Token);
        if (frames.Count == 0)
        {
            job.Log($"{clip.OriginalName}：擷取畫面失敗，略過");
            return true;
        }
        string? summary = null;
        var ok = true;
        try
        {
            summary = await DescribeAsync(dir, model, clip, frames, job);
        }
        catch (Exception ex) when (ex is InvalidOperationException or TimeoutException)
        {
            if (ex.Message.Contains(OllamaApi.MissingModelHint)) throw new TravelException(ex.Message);
            ok = false;
            job.Log($"{clip.OriginalName}：AI 分析失敗（{ex.Message}），先給預設分數");
        }
        lock (p)
        {
            clip.Frames = frames;
            clip.Summary = summary;
        }
        store.Save(p);
        return ok;
    }

    private async Task<List<TravelFrame>> ExtractAnalysisFramesAsync(string dir, TravelClip clip, CancellationToken ct)
    {
        var times = new List<double>();
        if (clip.Kind == "image")
        {
            times.Add(0);
        }
        else
        {
            // 約每 5 秒一張，取每一段的中間點；超過 5 分鐘的影片拉大間隔，最多 MaxFramesPerClip 張。
            // 原本最多 10 張，10 分鐘的影片等於一分鐘只看一張，精彩畫面會漏掉（2026-12-30 使用者同意改成依長度增加、分批看）。
            var k = Math.Clamp((int)Math.Ceiling(clip.Duration / 5.0), 1, MaxFramesPerClip);
            for (var i = 0; i < k; i++) times.Add(Math.Round(clip.Duration * (i + 0.5) / k, 2));
        }

        var framesDir = Path.Combine(dir, "frames");
        Directory.CreateDirectory(framesDir);
        foreach (var old in Directory.EnumerateFiles(framesDir, clip.Id + "_*.jpg")) TryDelete(old);

        var frames = new List<TravelFrame>();
        for (var i = 0; i < times.Count; i++)
        {
            var rel = $"frames/{clip.Id}_{i + 1:00}.jpg";
            if (await ExtractFrameAsync(dir, clip, times[i], rel, 640, ct))
                frames.Add(new TravelFrame { T = times[i], File = rel });
        }
        return frames;
    }

    /// <summary>一段影片最多看幾張畫面。</summary>
    internal const int MaxFramesPerClip = 60;
    /// <summary>一次請求給模型看幾張：每一批是獨立的請求，影片再長也不會把上下文塞滿。</summary>
    internal const int FramesPerBatch = 10;

    /// <summary>把畫面分批給模型看；整段的摘要用分數最高的畫面所在那一批的摘要。</summary>
    private async Task<string?> DescribeAsync(string dir, string model, TravelClip clip, List<TravelFrame> frames, JobContext job)
    {
        if (frames.Count <= FramesPerBatch) return await DescribeBatchAsync(dir, model, clip, frames, job);
        var batches = frames.Chunk(FramesPerBatch).Select(b => b.ToList()).ToList();
        string? summary = null;
        var bestScore = -1;
        for (var b = 0; b < batches.Count; b++)
        {
            job.Token.ThrowIfCancellationRequested();
            job.Update(-1, $"{clip.OriginalName}：看第 {b + 1}/{batches.Count} 批畫面（共 {frames.Count} 張）");
            var text = await DescribeBatchAsync(dir, model, clip, batches[b], job);
            var top = batches[b].Where(x => x.Desc is not null).Select(x => x.Score).DefaultIfEmpty(-1).Max();
            if (text is not null && top > bestScore) { bestScore = top; summary = text; }
            summary ??= text;
        }
        return summary;
    }

    private async Task<string?> DescribeBatchAsync(string dir, string model, TravelClip clip, List<TravelFrame> frames, JobContext job)
    {
        var images = new List<string>();
        foreach (var f in frames)
            images.Add(Convert.ToBase64String(await File.ReadAllBytesAsync(Path.Combine(dir, f.File), job.Token)));

        var context = clip.Kind == "image"
            ? "1 張旅遊照片"
            : $"同一段旅遊影片（長 {clip.Duration.ToString("0.#", CultureInfo.InvariantCulture)} 秒）第 {frames[0].T.ToString("0", CultureInfo.InvariantCulture)}～{frames[^1].T.ToString("0", CultureInfo.InvariantCulture)} 秒之間依時間順序擷取的 {frames.Count} 張畫面";
        if (clip.TakenAt is { } at) context += $"，拍攝時間 {at:yyyy-MM-dd HH:mm}";

        var prompt = $"""
            以下是{context}。請針對每張圖片（依順序編號 1～{frames.Count}）：
            1. description：用繁體中文描述畫面重點，25 字以內（地點類型、景物、人物動作）。
            2. score：0～10 的「適合放進旅遊精華影片」分數。構圖好、清晰、光線佳、有代表性的景點、美食、人物互動或動態畫面給高分；模糊、晃動、過暗、過曝、拍到地板或手指、沒有主題的畫面給低分。
            3. tags：1～3 個標籤，只能從這些選：{string.Join("、", SceneTags)}。
            最後用 summary 以一句繁體中文（30 字以內）總結這段素材。只輸出 JSON。
            """;

        try
        {
            var content = await ollama.ChatAsync(model,
            [
                new { role = "system", content = AnalystSystemPrompt },
                new { role = "user", content = prompt, images }
            ], FramesSchema, 0.2, 16384, TimeSpan.FromMinutes(6), job.Token, background: true, onWait: w => job.Update(-1, w ? "暫停中：其他使用者正在使用 AI，等空檔再繼續（已完成的部分已經存好）" : "繼續處理…"));
            var json = OllamaApi.ParseJsonLoose(content) ?? throw new InvalidOperationException("模型沒有回傳 JSON");
            ApplyFrameResults(frames, json["frames"] as JsonArray);
            return Clean(Text(json["summary"]), 60);
        }
        catch (InvalidOperationException ex) when (frames.Count > 1 && !ex.Message.Contains(OllamaApi.MissingModelHint))
        {
            // 部分視覺模型一次只能看一張圖：改成逐張分析
            job.Log($"{clip.OriginalName}：一次多張圖片失敗（{Short(ex.Message)}），改為逐張分析");
        }

        for (var i = 0; i < frames.Count; i++)
        {
            job.Token.ThrowIfCancellationRequested();
            var single = $"""
                這是一段旅遊影片中的畫面。請用 description 以繁體中文描述畫面重點（25 字以內）；
                score 給 0～10 的「適合放進旅遊精華影片」分數（清晰、構圖好、有代表性給高分；模糊、晃動、過暗、沒有主題給低分）；
                tags 給 1～3 個標籤，只能從這些選：{string.Join("、", SceneTags)}。只輸出 JSON。
                """;
            var content = await ollama.ChatAsync(model,
            [
                new { role = "system", content = AnalystSystemPrompt },
                new { role = "user", content = single, images = new[] { images[i] } }
            ], SingleFrameSchema, 0.2, 16384, TimeSpan.FromMinutes(4), job.Token, background: true, onWait: w => job.Update(-1, w ? "暫停中：其他使用者正在使用 AI，等空檔再繼續（已完成的部分已經存好）" : "繼續處理…")); // 與其他請求相同的 num_ctx，避免模型重新載入
            if (OllamaApi.ParseJsonLoose(content) is JsonObject o) ApplyFrame(frames[i], o);
        }
        var best = frames.Where(f => f.Desc is not null).OrderByDescending(f => f.Score).FirstOrDefault();
        return best?.Desc;
    }

    private static void ApplyFrameResults(List<TravelFrame> frames, JsonArray? items)
    {
        if (items is null) return;
        // 有些模型從 0 開始編號
        var zeroBased = items.Any(x => x is JsonObject o && Number(o["index"]) == 0);
        for (var i = 0; i < items.Count; i++)
        {
            if (items[i] is not JsonObject o) continue;
            var n = Number(o["index"]);
            var idx = n is null ? i : (int)n.Value - (zeroBased ? 0 : 1);
            if (idx < 0 || idx >= frames.Count) idx = i;
            if (idx < frames.Count) ApplyFrame(frames[idx], o);
        }
    }

    private static void ApplyFrame(TravelFrame f, JsonObject o)
    {
        f.Desc = Clean(Text(o["description"]), 40) ?? "";
        f.Score = (int)Math.Clamp(Math.Round(Number(o["score"]) ?? 5), 0, 10);
        f.Tags = (o["tags"] as JsonArray ?? [])
            .Select(t => Clean(Text(t), 8))
            .Where(t => !string.IsNullOrEmpty(t))
            .Select(t => t!)
            .Distinct()
            .Take(3)
            .ToList();
    }

    // ---- 讀取模型回傳 JSON 的小工具（型別不一定可靠：分數可能是字串或小數） ----

    private static string? Text(JsonNode? n) => n switch
    {
        null => null,
        JsonValue v when v.TryGetValue<string>(out var s) => s,
        JsonValue v => v.ToJsonString(),
        _ => null
    };

    private static double? Number(JsonNode? n)
    {
        if (n is not JsonValue v) return null;
        if (v.TryGetValue<double>(out var d)) return d;
        if (v.TryGetValue<int>(out var i)) return i;
        if (v.TryGetValue<long>(out var l)) return l;
        return v.TryGetValue<string>(out var s) && double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out var p) ? p : null;
    }

    /// <summary>去掉換行、引號與控制字元並限制長度。</summary>
    private static string? Clean(string? s, int max)
    {
        if (string.IsNullOrWhiteSpace(s)) return null;
        var chars = s.Where(c => !char.IsControl(c) && c is not '"' and not '「' and not '」' and not '“' and not '”').ToArray();
        var t = new string(chars).Trim();
        if (t.Length == 0) return null;
        return t.Length > max ? t[..max] : t;
    }

    private static string Short(string s) => s.Length > 80 ? s[..80] + "…" : s;
}
