using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;

namespace LocalAiGateway.Travel;

/// <summary>
/// 旅遊剪輯：產生剪輯腳本。程式先依分析結果切出候選片段（時間點由程式決定，不讓模型自己編秒數），
/// 再由文字模型挑選、排序並撰寫字幕；模型失敗時改用分數自動挑選。
/// </summary>
public sealed partial class TravelService
{
    private sealed record Candidate(string Id, string ClipId, double Start, double End, int Score, string Desc, string Tags,
        DateTimeOffset? At, int Order);

    private static readonly JsonNode PlanSchema = JsonNode.Parse("""
        {"type":"object","properties":{
          "title":{"type":"string"},
          "segments":{"type":"array","items":{"type":"object","properties":{
            "id":{"type":"string"},"caption":{"type":"string"}},"required":["id","caption"]}},
          "description":{"type":"string"},
          "hashtags":{"type":"array","items":{"type":"string"}}},
         "required":["title","segments","description","hashtags"]}
        """)!;

    public static double SegmentLength(string style) => style switch { "warm" => 4.0, "cinematic" => 5.0, _ => 2.8 };

    public static double TransitionSeconds(string transition) => transition switch { "crossfade" => 0.5, "fadeblack" => 0.35, _ => 0 };

    public static double PlanSeconds(TravelPlan plan, TravelSettings s) =>
        plan.Segments.Sum(x => x.End - x.Start) -
        (s.Transition == "crossfade" ? Math.Max(0, plan.Segments.Count - 1) * TransitionSeconds(s.Transition) : 0);

    public async Task PlanAsync(TravelProject p, string? model, JobContext job)
    {
        TravelSettings s;
        List<TravelClip> clips;
        string projectTitle;
        lock (p)
        {
            s = p.Settings;
            clips = p.Clips.ToList();
            projectTitle = p.Title;
        }

        var segLen = SegmentLength(s.Style);
        var cands = BuildCandidates(clips, segLen, s.PhotoSeconds);
        if (cands.Count == 0) throw new TravelException("沒有可用的素材，請先上傳影片或照片");
        var target = Math.Clamp(s.TargetSeconds, 10, 600);
        var n = Math.Clamp((int)Math.Round(target / segLen), 2, Math.Min(80, cands.Count));
        if (clips.All(c => c.Frames.All(f => f.Desc is null)))
            job.Log("素材還沒經過 AI 分析，候選片段只能平均切分；建議先按「AI 看畫面」");

        TravelPlan plan;
        if (string.IsNullOrWhiteSpace(model))
        {
            plan = AutoPlan(cands, n, projectTitle);
            plan.Note = "未選擇文字模型，依畫面分數自動挑選";
        }
        else
        {
            job.Update(0.1, $"AI（{model}）正在挑選片段、安排順序與撰寫字幕…");
            try
            {
                plan = await AiPlanAsync(model, cands, n, target, segLen, s, projectTitle, job);
            }
            catch (Exception ex) when (ex is InvalidOperationException or TimeoutException)
            {
                if (ex.Message.Contains(OllamaApi.MissingModelHint)) throw new TravelException(ex.Message);
                job.Log("AI 腳本失敗：" + ex.Message);
                plan = AutoPlan(cands, n, projectTitle);
                plan.Note = "AI 回覆無法使用，已改用畫面分數自動挑選（" + Short(ex.Message) + "）";
            }
        }

        FitDuration(plan, cands, target, s);
        lock (p) p.Plan = plan;
        store.Save(p);
        job.Update(1, $"{plan.Segments.Count} 段，約 {PlanSeconds(plan, s):0} 秒");
    }

    private static List<Candidate> BuildCandidates(List<TravelClip> clips, double len, double photoSeconds)
    {
        // 依拍攝時間排序；沒有時間的照上傳順序排在後面
        var ordered = clips.Select((c, i) => (c, i))
            .OrderBy(x => x.c.TakenAt ?? DateTimeOffset.MaxValue)
            .ThenBy(x => x.i)
            .Select(x => x.c)
            .ToList();

        var list = new List<Candidate>();
        for (var order = 0; order < ordered.Count; order++)
        {
            var c = ordered[order];
            if (c.Kind == "image")
            {
                var f = c.Frames.FirstOrDefault();
                list.Add(new Candidate($"{c.Id}-1", c.Id, 0, Math.Clamp(photoSeconds, 1.5, 10), f?.Score ?? 5,
                    f?.Desc ?? c.Summary ?? "", string.Join(',', f?.Tags ?? []), c.TakenAt, order));
                continue;
            }
            if (c.Duration < 1.2) continue;

            var frames = c.Frames.Count > 0 ? c.Frames : EvenFrames(c.Duration, len);
            if (c.Duration <= len + 0.6)
            {
                var best = frames.MaxBy(f => f.Score)!;
                list.Add(new Candidate($"{c.Id}-1", c.Id, 0.1, Math.Round(c.Duration - 0.1, 2), best.Score,
                    best.Desc ?? c.Summary ?? "", string.Join(',', best.Tags), c.TakenAt, order));
                continue;
            }

            // 以每張影格為中心切一段，重疊太多的只留分數高的
            var accepted = new List<Candidate>();
            foreach (var f in frames.OrderByDescending(f => f.Score))
            {
                var start = Math.Clamp(f.T - len / 2, 0.1, c.Duration - len - 0.1);
                var end = start + len;
                if (accepted.Any(a => Overlap(a.Start, a.End, start, end) > len * 0.3)) continue;
                accepted.Add(new Candidate($"{c.Id}-{accepted.Count + 1}", c.Id, Math.Round(start, 2), Math.Round(end, 2), f.Score,
                    f.Desc ?? "", string.Join(',', f.Tags), c.TakenAt?.AddSeconds(start), order));
            }
            list.AddRange(accepted.OrderBy(a => a.Start));
        }

        // 候選太多時只留分數高的 80 段（避免超出模型上下文），再恢復時間順序
        if (list.Count > 80)
            list = list.OrderByDescending(x => x.Score).Take(80).OrderBy(x => x.Order).ThenBy(x => x.Start).ToList();
        return list;
    }

    private static List<TravelFrame> EvenFrames(double duration, double len)
    {
        var k = Math.Clamp((int)(duration / (len * 2)), 1, 6);
        return Enumerable.Range(0, k).Select(i => new TravelFrame { T = duration * (i + 0.5) / k, Score = 5 }).ToList();
    }

    private static TravelPlan AutoPlan(List<Candidate> cands, int n, string title)
    {
        var clipCount = cands.Select(c => c.ClipId).Distinct().Count();
        var perClip = Math.Max(1, (int)Math.Ceiling((double)n / clipCount) + 1);
        var picked = new List<Candidate>();
        var used = new Dictionary<string, int>();
        foreach (var c in cands.OrderByDescending(c => c.Score).ThenBy(c => c.Order))
        {
            if (picked.Count >= n) break;
            used.TryGetValue(c.ClipId, out var count);
            if (count >= perClip || c.Score < 3) continue;
            used[c.ClipId] = count + 1;
            picked.Add(c);
        }
        // 還不夠就不管分數補滿
        foreach (var c in cands.OrderByDescending(c => c.Score))
        {
            if (picked.Count >= n) break;
            if (!picked.Contains(c)) picked.Add(c);
        }
        return new TravelPlan
        {
            Title = title,
            Source = "auto",
            Segments = picked.OrderBy(c => c.Order).ThenBy(c => c.Start)
                .Select(c => new PlanSegment { ClipId = c.ClipId, Start = c.Start, End = c.End }).ToList()
        };
    }

    private async Task<TravelPlan> AiPlanAsync(string model, List<Candidate> cands, int n, int target, double len,
        TravelSettings s, string projectTitle, JobContext job)
    {
        var table = new StringBuilder();
        table.AppendLine("id | 拍攝時間 | 長度 | 分數 | 畫面 | 標籤");
        foreach (var c in cands)
        {
            var at = c.At is { } taken ? taken.ToString("MM/dd HH:mm", CultureInfo.InvariantCulture) : "-";
            var desc = string.IsNullOrWhiteSpace(c.Desc) ? "（未分析）" : c.Desc.Replace('|', '／').Replace('\n', ' ');
            table.AppendLine($"{c.Id} | {at} | {(c.End - c.Start).ToString("0.#", CultureInfo.InvariantCulture)}s | {c.Score} | {desc} | {c.Tags}");
        }

        var prompt = $"""
            請幫我剪一支旅遊影片。
            - 專案名稱：{projectTitle}
            - 目標長度：約 {target} 秒，請挑選約 {n} 個片段（每段約 {len.ToString("0.#", CultureInfo.InvariantCulture)} 秒）
            - 畫面比例：{AspectName(s.Aspect)}
            - 風格：{StyleName(s.Style)}

            候選片段（依拍攝時間排序）：
            {table}
            規則：
            1. segments 只能使用上面清單中的 id，每個 id 最多用一次，陣列順序就是播放順序。
            2. 大致依拍攝時間排序；開場可以放最吸睛、最能代表目的地的畫面；結尾選有收尾感的畫面（夕陽、夜景、背影、離開等）。
            3. 避免連續放內容相似的畫面；分數低於 4 的片段盡量不要用。
            4. caption 是燒進畫面的字幕：繁體中文、最多 14 個字、旅遊 Vlog 的口吻（例如：早晨的清水寺、排隊也要吃的拉麵），不加引號與表情符號；不需要字幕就給空字串。
            5. title 是片頭標題（最多 12 個字）；description 是給 YouTube / Instagram 的影片說明（80～150 字）；hashtags 給 5 個（含 # 號）。
            只輸出 JSON。
            """;

        var content = await ollama.ChatAsync(model,
        [
            new { role = "system", content = "你是專業的旅遊 Vlog 剪輯師，擅長挑選畫面、安排節奏，並撰寫簡短有溫度的繁體中文字幕。只輸出 JSON。" },
            new { role = "user", content = prompt }
        ], PlanSchema, 0.5, 16384, TimeSpan.FromMinutes(8), job.Token,
            background: true, onWait: w => job.Update(-1, w ? "暫停中：其他使用者正在使用 AI，等空檔再繼續" : "繼續處理…"));

        var json = OllamaApi.ParseJsonLoose(content) ?? throw new InvalidOperationException("模型沒有回傳 JSON");
        var byId = cands.ToDictionary(c => c.Id, StringComparer.OrdinalIgnoreCase);
        var usedIds = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var segments = new List<PlanSegment>();
        foreach (var item in json["segments"] as JsonArray ?? [])
        {
            // 正常是 {id, caption}；有些模型只回 id 字串
            var (id, caption) = item is JsonObject o ? (Text(o["id"]), Text(o["caption"])) : (Text(item), null);
            id = id?.Trim();
            if (id is null || !byId.TryGetValue(id, out var c) || !usedIds.Add(c.Id)) continue;
            segments.Add(new PlanSegment { ClipId = c.ClipId, Start = c.Start, End = c.End, Caption = CleanCaption(caption, 20) });
        }
        if (segments.Count < Math.Max(2, n / 3))
            throw new InvalidOperationException($"模型只選出 {segments.Count} 個有效片段");

        var hashtags = (json["hashtags"] as JsonArray ?? [])
            .Select(h => Clean(Text(h), 30))
            .Where(h => !string.IsNullOrEmpty(h))
            .Select(h => h!.Replace(" ", ""))
            .Select(h => h.StartsWith('#') ? h : "#" + h)
            .Distinct()
            .Take(8)
            .ToList();

        return new TravelPlan
        {
            Title = CleanCaption(Text(json["title"]), 20) is { Length: > 0 } t ? t : projectTitle,
            Description = Clean(Text(json["description"]), 500) ?? "",
            Hashtags = hashtags,
            Segments = segments,
            Source = "ai",
            Model = model
        };
    }

    /// <summary>總長度離目標太遠時：太長就拿掉中間分數最低的片段，太短就依時間順序補上沒用到的高分片段。</summary>
    private static void FitDuration(TravelPlan plan, List<Candidate> cands, int target, TravelSettings s)
    {
        var scoreOf = new Func<PlanSegment, int>(seg =>
            cands.Where(c => c.ClipId == seg.ClipId).OrderBy(c => Math.Abs(c.Start - seg.Start)).FirstOrDefault()?.Score ?? 5);
        var orderOf = cands.GroupBy(c => c.ClipId).ToDictionary(g => g.Key, g => g.First().Order);

        while (PlanSeconds(plan, s) > target * 1.15 && plan.Segments.Count > 3)
        {
            var victim = plan.Segments.Skip(1).Take(plan.Segments.Count - 2).OrderBy(scoreOf).First();
            plan.Segments.Remove(victim);
        }

        if (PlanSeconds(plan, s) >= target * 0.85) return;
        foreach (var c in cands.OrderByDescending(c => c.Score))
        {
            if (PlanSeconds(plan, s) >= target * 0.95 || plan.Segments.Count >= 120) break;
            if (plan.Segments.Any(x => x.ClipId == c.ClipId && Overlap(x.Start, x.End, c.Start, c.End) > 0.1)) continue;
            var seg = new PlanSegment { ClipId = c.ClipId, Start = c.Start, End = c.End };
            var pos = plan.Segments.FindIndex(x =>
                orderOf.TryGetValue(x.ClipId, out var o) && (o > c.Order || (o == c.Order && x.Start > c.Start)));
            if (pos < 0) pos = Math.Max(0, plan.Segments.Count - 1); // 比全部都晚：放在結尾片段之前
            plan.Segments.Insert(pos, seg);
        }
    }

    /// <summary>驗證使用者編輯後的腳本。</summary>
    public static TravelPlan NormalizePlan(TravelPlan input, IReadOnlyList<TravelClip> clips, TravelSettings s)
    {
        var byId = clips.ToDictionary(c => c.Id);
        var segments = new List<PlanSegment>();
        foreach (var x in (input.Segments ?? []).Take(200))
        {
            if (x is null) continue;
            if (x.ClipId is null || !byId.TryGetValue(x.ClipId, out var c)) continue;
            double start, end;
            if (c.Kind == "image")
            {
                start = 0;
                end = Math.Clamp(x.End - x.Start, 1.0, 15);
            }
            else
            {
                start = Math.Clamp(x.Start, 0, Math.Max(0, c.Duration - 0.5));
                end = Math.Clamp(x.End, start + 0.5, c.Duration);
            }
            segments.Add(new PlanSegment
            {
                ClipId = c.Id,
                Start = Math.Round(start, 2),
                End = Math.Round(end, 2),
                Caption = CleanCaption(x.Caption, 40)
            });
        }
        return new TravelPlan
        {
            Title = CleanCaption(input.Title, 30),
            Segments = segments,
            Description = Clean(input.Description, 2000) ?? "",
            Hashtags = (input.Hashtags ?? []).Select(h => Clean(h, 40)).Where(h => !string.IsNullOrEmpty(h)).Select(h => h!).Take(20).ToList(),
            Source = input.Source is "ai" or "auto" ? input.Source : "manual",
            Model = input.Model is { Length: <= 200 } m ? m : null,
            Note = input.Note is { Length: <= 300 } note ? note : null
        };
    }

    /// <summary>字幕只保留字型畫得出來的字：去掉控制字元、表情符號與英文引號。</summary>
    private static string CleanCaption(string? s, int max)
    {
        if (string.IsNullOrWhiteSpace(s)) return "";
        var sb = new StringBuilder();
        foreach (var ch in s.Replace("\r", "").Replace('\n', ' '))
        {
            if (char.IsControl(ch) || char.IsSurrogate(ch) || ch is '"' or '“' or '”' or '\u200d' or '\ufe0f') continue;
            if (ch is >= '\u2600' and <= '\u27bf' or >= '\u2b00' and <= '\u2bff') continue; // 符號類表情
            sb.Append(ch);
        }
        var t = sb.ToString().Trim();
        return t.Length > max ? t[..max] : t;
    }

    private static double Overlap(double a1, double a2, double b1, double b2) => Math.Max(0, Math.Min(a2, b2) - Math.Max(a1, b1));

    private static string AspectName(string aspect) => aspect switch
    {
        "9:16" => "直式 9:16（Shorts / Reels / 抖音）",
        "1:1" => "方形 1:1",
        _ => "橫式 16:9（YouTube）"
    };

    private static string StyleName(string style) => style switch
    {
        "warm" => "溫馨：節奏中等，著重人物互動與生活感",
        "cinematic" => "電影感：節奏慢，著重壯觀風景與氛圍",
        _ => "輕快：節奏快，畫面切換俐落，適合社群短影音"
    };
}
