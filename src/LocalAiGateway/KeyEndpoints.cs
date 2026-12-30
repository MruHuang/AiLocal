using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;

/// <summary>
/// API Key 管理（只限伺服器本機的網頁 keys.html）：列出、產生、寫備註、停用。
/// Key 存在 appsettings.Production.json 的 Gateway.ApiKeys（和安裝程式、add-api-keys.ps1 同一個地方），改完立即生效，不用重新啟動。
/// 備註另外存在 api-key-notes.json，用 Key 的雜湊當索引：檔案裡沒有 Key 本身，Key 的順序變了也對得回來。
/// 停用是把那一格清空而不是移除：「第幾把 Key」同時是資料夾連線與運作狀態用來分辨使用者的依據，
/// 中途往前遞補的話，後面那把 Key 的人會看到前一個人連線中的裝置。
/// </summary>
public class KeyStore(GatewayOptions options)
{
    private readonly object _lock = new();
    private readonly ConcurrentDictionary<string, DateTime> _lastUsed = new();
    private readonly string _configPath = Path.Combine(AppContext.BaseDirectory, "appsettings.Production.json");
    private readonly string _notesPath = Path.Combine(AppContext.BaseDirectory, "api-key-notes.json");
    private Dictionary<string, KeyNote>? _notes;

    public const int MaxKeys = 200;
    public const int MaxNoteLength = 200;

    private static readonly JsonSerializerOptions WriteOptions = new()
    {
        WriteIndented = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public sealed class KeyNote
    {
        public string Note { get; set; } = "";
        public DateTime? CreatedAt { get; set; }
    }

    private static string Id(string key) =>
        Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..24].ToLowerInvariant();

    /// <summary>驗證通過時記下這把 Key 最後使用的時間（只存在記憶體，重新啟動就清除）。</summary>
    public void Touch(string key) => _lastUsed[Id(key)] = DateTime.UtcNow;

    public object List()
    {
        lock (_lock)
        {
            var notes = Notes();
            var keys = options.ApiKeys;
            var items = new List<object>();
            for (var i = 0; i < keys.Length; i++)
            {
                if (string.IsNullOrEmpty(keys[i])) continue;
                var id = Id(keys[i]);
                notes.TryGetValue(id, out var n);
                items.Add(new
                {
                    number = i + 1,
                    key = keys[i],
                    note = n?.Note ?? "",
                    createdAt = n?.CreatedAt,
                    lastUsedAt = _lastUsed.TryGetValue(id, out var t) ? t : (DateTime?)null
                });
            }
            return new { keys = items, max = MaxKeys };
        }
    }

    public object Create(string? note)
    {
        note = Clean(note);
        lock (_lock)
        {
            if (options.ApiKeys.Count(k => !string.IsNullOrEmpty(k)) >= MaxKeys)
                throw new InvalidOperationException($"最多 {MaxKeys} 組 Key，請先停用不用的");
            var key = "sk-local-" + Convert.ToBase64String(RandomNumberGenerator.GetBytes(32))
                .TrimEnd('=').Replace('+', '-').Replace('/', '_');
            var keys = options.ApiKeys.Append(key).ToArray();
            SaveKeys(keys);
            options.ApiKeys = keys;
            var notes = Notes();
            var created = DateTime.UtcNow;
            notes[Id(key)] = new KeyNote { Note = note, CreatedAt = created };
            SaveNotes(notes);
            return new { number = keys.Length, key, note, createdAt = created, lastUsedAt = (DateTime?)null };
        }
    }

    public bool SetNote(int number, string? note)
    {
        note = Clean(note);
        lock (_lock)
        {
            var key = At(number);
            if (key is null) return false;
            var notes = Notes();
            var id = Id(key);
            if (!notes.TryGetValue(id, out var n)) notes[id] = n = new KeyNote();
            n.Note = note;
            SaveNotes(notes);
            return true;
        }
    }

    public bool Disable(int number)
    {
        lock (_lock)
        {
            var key = At(number);
            if (key is null) return false;
            var keys = (string[])options.ApiKeys.Clone();
            keys[number - 1] = "";
            SaveKeys(keys);
            options.ApiKeys = keys;
            var notes = Notes();
            if (notes.Remove(Id(key))) SaveNotes(notes);
            _lastUsed.TryRemove(Id(key), out _);
            return true;
        }
    }

    private string? At(int number)
    {
        var keys = options.ApiKeys;
        return number >= 1 && number <= keys.Length && !string.IsNullOrEmpty(keys[number - 1]) ? keys[number - 1] : null;
    }

    private static string Clean(string? note)
    {
        note = new string((note ?? "").Where(c => !char.IsControl(c)).ToArray()).Trim();
        return note.Length > MaxNoteLength ? note[..MaxNoteLength] : note;
    }

    private Dictionary<string, KeyNote> Notes()
    {
        if (_notes is not null) return _notes;
        try
        {
            if (File.Exists(_notesPath))
                _notes = JsonSerializer.Deserialize<Dictionary<string, KeyNote>>(File.ReadAllText(_notesPath));
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { /* 讀不到就當成沒有備註 */ }
        return _notes ??= new Dictionary<string, KeyNote>();
    }

    private void SaveNotes(Dictionary<string, KeyNote> notes) =>
        File.WriteAllText(_notesPath, JsonSerializer.Serialize(notes, WriteOptions), new UTF8Encoding(false));

    /// <summary>
    /// 只換掉設定檔裡的 Gateway.ApiKeys，其餘內容照舊。直接覆寫原檔（不先寫暫存檔再換名）：
    /// 設定檔的權限只開放給系統管理員與 SYSTEM，新建的檔案會繼承資料夾的權限，一般使用者就讀得到 Key。
    /// </summary>
    private void SaveKeys(string[] keys)
    {
        JsonObject root;
        try
        {
            root = File.Exists(_configPath)
                ? JsonNode.Parse(File.ReadAllText(_configPath), documentOptions: new JsonDocumentOptions
                {
                    CommentHandling = JsonCommentHandling.Skip,
                    AllowTrailingCommas = true
                }) as JsonObject ?? new JsonObject()
                : new JsonObject();
        }
        catch (JsonException ex)
        {
            throw new InvalidOperationException("設定檔 appsettings.Production.json 的格式有問題，沒有變更：" + ex.Message);
        }
        if (root["Gateway"] is not JsonObject gateway) root["Gateway"] = gateway = new JsonObject();
        gateway["ApiKeys"] = new JsonArray(keys.Select(k => (JsonNode?)JsonValue.Create(k)).ToArray());
        File.WriteAllText(_configPath, root.ToJsonString(WriteOptions), new UTF8Encoding(false));
    }
}

public static class KeyEndpoints
{
    public record NoteRequest(string? Note);

    /// <summary>
    /// 只有在伺服器這台電腦、用 localhost 開的本站網頁可以用。除了來源位址，還要擋兩種情況：
    /// 伺服器上的瀏覽器開到別的網站，那個網站的腳本對 localhost 發請求（CORS 對所有來源開放，回應它讀得到）；
    /// 以及把別的網域指到 127.0.0.1（DNS rebinding）。
    /// </summary>
    public static bool Allowed(HttpContext ctx)
    {
        if (!AuthGuard.IsTrulyLocal(ctx)) return false;
        var host = ctx.Request.Host.Host;
        var localName = host.Equals("localhost", StringComparison.OrdinalIgnoreCase) ||
                        (IPAddress.TryParse(host.Trim('[', ']'), out var ip) && IPAddress.IsLoopback(ip));
        if (!localName) return false;
        var origin = ctx.Request.Headers.Origin.ToString();
        if (origin.Length > 0 && !origin.Equals($"{ctx.Request.Scheme}://{ctx.Request.Host}", StringComparison.OrdinalIgnoreCase)) return false;
        var site = ctx.Request.Headers["Sec-Fetch-Site"].ToString();
        return site.Length == 0 || site is "same-origin" or "none";
    }

    public static void MapKeys(this WebApplication app)
    {
        var group = app.MapGroup("/gateway/keys").AddEndpointFilter(async (context, next) =>
        {
            var http = context.HttpContext;
            http.Response.Headers.CacheControl = "no-store";
            if (!Allowed(http))
                return Results.Json(new { error = new { message = "API Key 只能在伺服器這台電腦上，用 http://localhost:8686/keys.html 管理" } }, statusCode: 403);
            try { return await next(context); }
            catch (InvalidOperationException ex) { return Results.Json(new { error = new { message = ex.Message } }, statusCode: 400); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return Results.Json(new { error = new { message = "寫不進設定檔：" + ex.Message } }, statusCode: 500);
            }
        });

        group.MapGet("", (KeyStore keys) => keys.List());
        group.MapPost("", (NoteRequest? req, KeyStore keys) => keys.Create(req?.Note));
        group.MapPut("{number:int}", (int number, NoteRequest? req, KeyStore keys) =>
            keys.SetNote(number, req?.Note) ? Results.Ok(new { ok = true }) : NotFound(number));
        group.MapDelete("{number:int}", (int number, KeyStore keys) =>
            keys.Disable(number) ? Results.Ok(new { ok = true }) : NotFound(number));
    }

    private static IResult NotFound(int number) =>
        Results.Json(new { error = new { message = $"沒有第 {number} 組 Key（可能已經停用）" } }, statusCode: 404);
}
