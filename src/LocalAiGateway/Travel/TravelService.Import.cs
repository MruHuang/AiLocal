using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LocalAiGateway.Travel;

/// <summary>
/// 從資料夾匯入時用的一次性上傳權杖：工作發給使用者電腦上的程式，程式用它把一個檔案 PUT 到
/// /gateway/travel/import/{token}。專案正在執行工作時一般的上傳會被擋下，這個權杖代表「就是這個工作要的檔案」。
/// </summary>
public sealed class TravelImports
{
    public sealed class Pending(string projectId)
    {
        public string ProjectId { get; } = projectId;
        public TravelClip? Clip { get; set; }
    }

    private readonly ConcurrentDictionary<string, Pending> _pending = new();

    public (string Token, Pending Entry) Issue(string projectId)
    {
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
        var entry = new Pending(projectId);
        _pending[token] = entry;
        return (token, entry);
    }

    /// <summary>權杖只能用一次。</summary>
    public Pending? Take(string token) => _pending.TryRemove(token, out var e) ? e : null;

    public void Revoke(string token) => _pending.TryRemove(token, out _);
}

public sealed partial class TravelService
{
    /// <summary>一次匯入最多處理幾個檔案。</summary>
    public const int MaxImportFiles = 500;

    /// <summary>
    /// 從使用者電腦上開放的資料夾匯入（2026-12-30 使用者要求「指定資料夾，讓模型自己慢慢讀」）：
    /// 列出資料夾裡的照片與影片 → 一個一個請那台電腦上傳 → 每收到一個就先看畫面（背景工作，有人在用 AI 時會讓出）。
    /// 已經匯入過的（檔名與大小相同）會略過，所以中斷後再按一次是接著做。find 每次都重新找裝置：斷線重連後是新的連線。
    /// </summary>
    public async Task ImportAsync(TravelProject p, Func<SyncDevice?> find, string root, string path, string model,
        TravelImports imports, JobContext job)
    {
        EnsureFfmpeg();
        job.Update(0, "讀取資料夾裡的照片與影片…");
        var list = await AskAsync(find, new JsonObject { ["op"] = "mediaList", ["root"] = root, ["path"] = path, ["max"] = MaxImportFiles },
            TimeSpan.FromMinutes(2), job);
        var entries = new List<(string Path, string Name, long Size)>();
        if (list.TryGetProperty("entries", out var arr) && arr.ValueKind == JsonValueKind.Array)
        {
            foreach (var e in arr.EnumerateArray())
            {
                var rel = e.TryGetProperty("path", out var pv) ? pv.GetString() : null;
                var name = e.TryGetProperty("name", out var nv) ? nv.GetString() : null;
                var size = e.TryGetProperty("size", out var sv) && sv.TryGetInt64(out var n) ? n : 0;
                if (!string.IsNullOrEmpty(rel) && !string.IsNullOrEmpty(name) && size > 0) entries.Add((rel, name, size));
            }
        }
        var truncated = list.TryGetProperty("truncated", out var tv) && tv.ValueKind == JsonValueKind.True;
        if (entries.Count == 0) throw new TravelException("這個資料夾裡沒有照片或影片");

        HashSet<(string, long)> have;
        lock (p) have = p.Clips.Select(c => (c.OriginalName, c.Size)).ToHashSet();
        var todo = entries.Where(e => !have.Contains((DisplayName(e.Name), e.Size))).ToList();
        var skipped = entries.Count - todo.Count;
        job.Log($"資料夾裡有 {entries.Count} 個照片與影片{(truncated ? $"（超過 {MaxImportFiles} 個，只處理前面的）" : "")}，其中 {skipped} 個已經匯入過");

        int ok = 0, failed = 0, unread = 0;
        var dir = store.Dir(p.Id);
        for (var i = 0; i < todo.Count; i++)
        {
            job.Token.ThrowIfCancellationRequested();
            var (rel, name, size) = todo[i];
            var label = $"{i + 1}/{todo.Count}：{name}（{(size < 1048576 ? $"{Math.Max(1, size / 1024)} KB" : $"{size / 1048576.0:0.#} MB")}）";
            if (size > MaxUploadBytes) { failed++; job.Log($"{name}：超過單檔上限（{MaxUploadBytes / 1048576} MB），略過"); continue; }
            if (!HasRoomFor(size)) throw new TravelException($"伺服器磁碟空間不足，已匯入 {ok} 個；清出空間後再按一次會接著做");

            job.Update((double)i / todo.Count, "匯入 " + label);
            var (token, entry) = imports.Issue(p.Id);
            try
            {
                await AskAsync(find, new JsonObject { ["op"] = "mediaUpload", ["root"] = root, ["path"] = rel, ["target"] = "/gateway/travel/import/" + token },
                    TimeSpan.FromHours(3), job);
            }
            catch (TravelException ex) when (ex is not ImportStopException)
            {
                failed++;
                job.Log($"{name}：{ex.Message}");
                continue;
            }
            finally { imports.Revoke(token); }

            if (entry.Clip is not { } clip) { failed++; job.Log($"{name}：伺服器沒有收到檔案"); continue; }
            ok++;
            if (model.Length == 0) continue;

            job.Update((i + 0.6) / todo.Count, "看畫面 " + label);
            try
            {
                if (!await AnalyzeClipAsync(p, dir, model, clip, job)) unread++;
            }
            catch (TravelException ex)
            {
                // 模型有問題（沒裝、不支援圖片）：檔案照樣匯入，之後可以按「AI 看畫面」補做
                job.Log($"AI 看畫面停用：{ex.Message}");
                model = "";
            }
        }

        var parts = new List<string> { $"匯入 {ok} 個" };
        if (skipped > 0) parts.Add($"{skipped} 個之前已匯入");
        if (failed > 0) parts.Add($"{failed} 個失敗（見紀錄）");
        if (unread > 0) parts.Add($"{unread} 個 AI 看不出結果");
        if (truncated) parts.Add($"資料夾超過 {MaxImportFiles} 個檔案，再按一次處理其餘的");
        job.Update(1, string.Join("，", parts));
    }

    /// <summary>裝置離線、整個匯入沒辦法繼續時丟這個（其他 TravelException 只影響一個檔案）。</summary>
    private sealed class ImportStopException(string message) : TravelException(message);

    /// <summary>對裝置發請求並取出 result；裝置斷線時等它重新連線（最多 5 分鐘）再試一次。</summary>
    private static async Task<JsonElement> AskAsync(Func<SyncDevice?> find, JsonObject request, TimeSpan timeout, JobContext job)
    {
        for (var attempt = 0; ; attempt++)
        {
            var device = find();
            if (device is null)
            {
                job.Update(-1, "那台電腦離線了，等它重新連線（最多 5 分鐘）…");
                var until = DateTime.UtcNow.AddMinutes(5);
                while (device is null && DateTime.UtcNow < until)
                {
                    await Task.Delay(2000, job.Token);
                    device = find();
                }
                if (device is null) throw new ImportStopException("那台電腦離線了。重新開啟桌面版（或 AiLocalSync）後再按一次，會從還沒匯入的接著做");
            }

            JsonElement reply;
            try
            {
                reply = await device.RequestAsync((JsonObject)request.DeepClone(), timeout, job.Token);
            }
            catch (TimeoutException) { throw new TravelException("那台電腦沒有在時間內回應"); }
            catch (SyncBusyException) { throw new TravelException("那台電腦正在處理太多請求"); }
            catch (Exception ex) when (ex is WebSocketException or ObjectDisposedException or InvalidOperationException or IOException)
            {
                if (attempt >= 2) throw new ImportStopException("和那台電腦的連線一直中斷，請稍後再按一次（會接著做）");
                await Task.Delay(1500, job.Token);
                continue;
            }

            if (reply.TryGetProperty("ok", out var ok) && ok.ValueKind == JsonValueKind.True && reply.TryGetProperty("result", out var result))
                return result;
            var message = reply.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String ? e.GetString()! : "那台電腦回報錯誤";
            var code = reply.TryGetProperty("code", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() : "";
            if (code == "bad_request" && message.Contains("不支援的操作"))
                throw new ImportStopException("那台電腦上的程式版本太舊，請到「🖥 桌面版／連接我的電腦」重新下載");
            throw new TravelException(message);
        }
    }
}
