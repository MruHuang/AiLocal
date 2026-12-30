using System.Net.Http.Headers;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AiLocalSync;

/// <summary>
/// 旅遊剪輯的「從資料夾匯入」（2026-12-30 使用者要求：指定資料夾，讓伺服器自己慢慢讀）。
/// 影片太大，不能像文字檔一樣塞進 WebSocket 訊息，所以分成兩個操作：
/// mediaList 列出開放資料夾裡的照片與影片；mediaUpload 由這個程式直接用 HTTP 把一個檔案串流上傳到
/// 「設定檔裡的那台伺服器」的匯入網址。只讀不寫；路徑一樣經過 <see cref="PathGuard"/>。
/// </summary>
public sealed partial class MediaService(IReadOnlyList<SyncRoot> roots, PathGuard guard, string server, string? apiKey, Action<string> log,
    HttpMessageHandler? handler = null)
{
    public static readonly string[] VideoExt = [".mp4", ".mov", ".m4v", ".mkv", ".avi", ".mts", ".m2ts", ".3gp", ".webm", ".wmv"];
    public static readonly string[] ImageExt = [".jpg", ".jpeg", ".png", ".webp", ".bmp", ".heic", ".heif"];
    public const int MaxListEntries = 2000;
    private const int MaxDepth = 8;

    /// <summary>只接受伺服器發的一次性匯入網址，免得被拿來把檔案送到別的地方。</summary>
    [GeneratedRegex(@"^/gateway/travel/import/[A-Za-z0-9_-]{16,64}$")]
    private static partial Regex TargetRegex();

    private readonly HttpClient _http = new(handler ?? new SocketsHttpHandler { AllowAutoRedirect = false }) { Timeout = Timeout.InfiniteTimeSpan };

    public static bool Handles(string? op) => op is "mediaList" or "mediaUpload";

    public static bool IsMedia(string name)
    {
        var ext = Path.GetExtension(name).ToLowerInvariant();
        return VideoExt.Contains(ext) || ImageExt.Contains(ext);
    }

    public async Task<JsonObject> DispatchAsync(JsonElement request, CancellationToken ct)
    {
        var id = Text(request, "id");
        var op = Text(request, "op") ?? "";
        var root = Text(request, "root") ?? "";
        var path = Text(request, "path");
        try
        {
            var result = op == "mediaList"
                ? List(root, path, request.TryGetProperty("max", out var m) && m.TryGetInt32(out var n) ? n : null)
                : await UploadAsync(root, path, Text(request, "target"), ct);
            log($"{op} {Safe(root)}:{Safe(path)} 成功");
            return new JsonObject { ["id"] = id, ["ok"] = true, ["result"] = result };
        }
        catch (OperationCanceledException)
        {
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = "canceled", ["error"] = "已取消" };
        }
        catch (Exception ex)
        {
            var (code, message) = ex switch
            {
                SyncException s => (s.Code, s.Message),
                UnauthorizedAccessException => ("forbidden", "Windows 拒絕存取這個檔案或資料夾"),
                FileNotFoundException or DirectoryNotFoundException => ("not_found", "找不到檔案或資料夾"),
                HttpRequestException h => ("io_error", "上傳到伺服器失敗：" + h.Message),
                IOException io => ("io_error", "檔案操作失敗：" + io.Message),
                _ => ("io_error", "處理失敗：" + ex.GetType().Name)
            };
            log($"{op} {Safe(root)}:{Safe(path)} 失敗（{code}）：{Safe(message)}");
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = code, ["error"] = message };
        }
    }

    /// <summary>列出資料夾（含子資料夾）裡的照片與影片，依路徑排序。</summary>
    public JsonObject List(string rootName, string? path, int? max)
    {
        var root = FindRoot(rootName);
        var start = guard.Resolve(root.Path, path, out var normalized);
        if (!Directory.Exists(start)) throw SyncException.NotFound("找不到資料夾");

        var limit = Math.Clamp(max ?? MaxListEntries, 1, MaxListEntries);
        var files = new List<(string Rel, FileInfo Info)>();
        var truncated = false;
        var options = new EnumerationOptions
        {
            AttributesToSkip = FileAttributes.Hidden | FileAttributes.System | FileAttributes.ReparsePoint,
            IgnoreInaccessible = true,
            RecurseSubdirectories = false
        };
        var queue = new Queue<(string Dir, string Rel, int Depth)>();
        queue.Enqueue((start, normalized, 0));
        while (queue.Count > 0 && !truncated)
        {
            var (dir, rel, depth) = queue.Dequeue();
            foreach (var item in new DirectoryInfo(dir).EnumerateFileSystemInfos("*", options).OrderBy(i => i.Name, StringComparer.OrdinalIgnoreCase))
            {
                if (guard.IsExcludedName(item.Name) || PathGuard.IsSensitiveFile(item.Name)) continue;
                var itemRel = rel.Length == 0 ? item.Name : rel + "/" + item.Name;
                if (item is DirectoryInfo)
                {
                    if (depth + 1 < MaxDepth) queue.Enqueue((item.FullName, itemRel, depth + 1));
                    continue;
                }
                if (item is not FileInfo f || !IsMedia(f.Name) || f.Length == 0) continue;
                if (files.Count >= limit) { truncated = true; break; }
                files.Add((itemRel, f));
            }
        }

        var entries = new JsonArray();
        foreach (var (rel, f) in files.OrderBy(x => x.Rel, StringComparer.OrdinalIgnoreCase))
            entries.Add(new JsonObject { ["path"] = rel, ["name"] = f.Name, ["size"] = f.Length, ["modified"] = f.LastWriteTimeUtc.ToString("o") });
        return new JsonObject { ["root"] = root.Name, ["path"] = normalized, ["entries"] = entries, ["truncated"] = truncated };
    }

    private async Task<JsonObject> UploadAsync(string rootName, string? path, string? target, CancellationToken ct)
    {
        if (target is null || !TargetRegex().IsMatch(target)) throw SyncException.Bad("上傳的目的地不是伺服器的匯入網址");
        var root = FindRoot(rootName);
        var full = guard.Resolve(root.Path, path, out _);
        var info = new FileInfo(full);
        if (!info.Exists) throw SyncException.NotFound("找不到檔案");
        if ((info.Attributes & FileAttributes.ReparsePoint) != 0) throw SyncException.Forbidden("路徑經過符號連結，不開放存取");
        if (!IsMedia(info.Name)) throw SyncException.Unsupported("只能上傳照片與影片");

        var url = server.Trim().TrimEnd('/') + target + "?name=" + Uri.EscapeDataString(info.Name);
        await using var stream = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 20, FileOptions.Asynchronous | FileOptions.SequentialScan);
        using var content = new StreamContent(stream, 1 << 20);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        content.Headers.ContentLength = info.Length;
        using var message = new HttpRequestMessage(HttpMethod.Put, url) { Content = content };
        if (!string.IsNullOrEmpty(apiKey)) message.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        using var response = await _http.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, ct);
        var body = await response.Content.ReadAsStringAsync(ct);
        if (!response.IsSuccessStatusCode)
        {
            var error = "伺服器回應 " + (int)response.StatusCode;
            try
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object && doc.RootElement.TryGetProperty("error", out var e) && e.ValueKind == JsonValueKind.String)
                    error = e.GetString()!;
            }
            catch (JsonException) { /* 不是 JSON 就用狀態碼 */ }
            throw new SyncException("upload_failed", error);
        }
        return new JsonObject { ["size"] = info.Length, ["name"] = info.Name };
    }

    private SyncRoot FindRoot(string name) =>
        roots.FirstOrDefault(r => r.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
        ?? throw SyncException.NotFound($"這台電腦沒有開放名稱是「{name}」的資料夾");

    private static string? Text(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static string Safe(string? s) => new((s ?? "").Where(c => !char.IsControl(c)).Take(200).ToArray());
}
