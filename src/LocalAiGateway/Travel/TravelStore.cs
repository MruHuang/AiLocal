using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace LocalAiGateway.Travel;

/// <summary>
/// 旅遊剪輯專案存放：每個專案一個資料夾（project.json + src/thumbs/frames/out）。
/// 同一個專案物件的讀寫一律 lock (project)。
/// </summary>
public sealed partial class TravelStore
{
    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    private readonly ConcurrentDictionary<string, TravelProject> _cache = new();

    public TravelStore(TravelOptions options)
    {
        Root = string.IsNullOrWhiteSpace(options.WorkDirectory)
            ? Path.Combine(AppContext.BaseDirectory, "travel")
            : Path.GetFullPath(Environment.ExpandEnvironmentVariables(options.WorkDirectory));
        Directory.CreateDirectory(Root);
    }

    public string Root { get; }

    [GeneratedRegex("^[0-9]{8}-[0-9]{6}-[a-f0-9]{4}$")]
    private static partial Regex IdPattern();

    public static bool IsValidId(string? id) => id is not null && IdPattern().IsMatch(id);

    public string Dir(string id) => Path.Combine(Root, id);

    public TravelProject Create(string? title)
    {
        var id = $"{DateTime.Now:yyyyMMdd-HHmmss}-{Convert.ToHexString(RandomNumberGenerator.GetBytes(2)).ToLowerInvariant()}";
        var name = string.IsNullOrWhiteSpace(title) ? $"旅遊影片 {DateTime.Now:yyyy-MM-dd}" : title.Trim();
        var p = new TravelProject
        {
            Id = id,
            Title = name.Length > 60 ? name[..60] : name,
            Created = DateTimeOffset.Now
        };
        foreach (var sub in new[] { "src", "thumbs", "frames", "out" })
            Directory.CreateDirectory(Path.Combine(Dir(id), sub));
        _cache[id] = p;
        Save(p);
        return p;
    }

    public TravelProject? Get(string? id)
    {
        if (!IsValidId(id)) return null;
        if (_cache.TryGetValue(id!, out var cached)) return cached;

        var file = Path.Combine(Dir(id!), "project.json");
        if (!File.Exists(file)) return null;
        TravelProject? p;
        try
        {
            p = JsonSerializer.Deserialize<TravelProject>(File.ReadAllText(file, Encoding.UTF8), Json);
        }
        catch (JsonException)
        {
            return null;
        }
        if (p is null) return null;

        // 上次服務停止時還在跑的工作已經不存在
        if (p.Job is { Status: "queued" or "running" })
        {
            p.Job.Status = "error";
            p.Job.Error = "服務重新啟動，工作已中斷，請重新執行";
        }
        return _cache.GetOrAdd(id!, p);
    }

    public List<TravelProject> List()
    {
        var list = new List<TravelProject>();
        foreach (var dir in Directory.EnumerateDirectories(Root))
        {
            var p = Get(Path.GetFileName(dir));
            if (p is not null) list.Add(p);
        }
        return list.OrderByDescending(p => p.Created).ToList();
    }

    public void Save(TravelProject p)
    {
        lock (p)
        {
            p.Updated = DateTimeOffset.Now;
            var json = JsonSerializer.Serialize(p, Json);
            var file = Path.Combine(Dir(p.Id), "project.json");
            var tmp = file + ".tmp";
            File.WriteAllText(tmp, json, new UTF8Encoding(false));
            File.Move(tmp, file, overwrite: true);
        }
    }

    public void Delete(string id)
    {
        if (!IsValidId(id)) return;
        _cache.TryRemove(id, out _);
        var dir = Dir(id);
        if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
    }

    public JsonObject ToJson(TravelProject p)
    {
        lock (p) return JsonSerializer.SerializeToNode(p, Json)!.AsObject();
    }

    /// <summary>把相對路徑轉成專案資料夾內的完整路徑；跳出專案資料夾時回傳 null。</summary>
    public string? SafePath(string id, string relative)
    {
        var root = Path.GetFullPath(Dir(id)) + Path.DirectorySeparatorChar;
        var full = Path.GetFullPath(Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar)));
        return full.StartsWith(root, StringComparison.OrdinalIgnoreCase) ? full : null;
    }

    public long FreeBytes()
    {
        try { return new DriveInfo(Path.GetPathRoot(Root)!).AvailableFreeSpace; }
        catch (Exception ex) when (ex is ArgumentException or IOException) { return long.MaxValue; }
    }
}

/// <summary>
/// 影片、縮圖用的短期連結權杖：&lt;video&gt;/&lt;img&gt; 無法帶 Authorization 標頭，
/// 所以由已驗證的 API 發給權杖，只能讀取該專案的檔案，預設 12 小時到期（服務重啟後失效）。
/// </summary>
public sealed class MediaTokens
{
    private readonly byte[] _secret = RandomNumberGenerator.GetBytes(32);

    public string Issue(string projectId, TimeSpan? life = null)
    {
        var exp = DateTimeOffset.UtcNow.Add(life ?? TimeSpan.FromHours(12)).ToUnixTimeSeconds();
        return $"{exp}.{Sign(projectId, exp)}";
    }

    public bool Validate(string projectId, string? token)
    {
        if (string.IsNullOrEmpty(token)) return false;
        var dot = token.IndexOf('.');
        if (dot <= 0 || !long.TryParse(token.AsSpan(0, dot), out var exp)) return false;
        if (DateTimeOffset.UtcNow.ToUnixTimeSeconds() > exp) return false;
        return CryptographicOperations.FixedTimeEquals(
            Encoding.ASCII.GetBytes(Sign(projectId, exp)), Encoding.ASCII.GetBytes(token[(dot + 1)..]));
    }

    private string Sign(string projectId, long exp)
    {
        var mac = HMACSHA256.HashData(_secret, Encoding.UTF8.GetBytes($"{projectId}|{exp}"));
        return Convert.ToBase64String(mac).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }
}
