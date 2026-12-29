using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AiLocalSync;

public sealed record SyncRoot(string Name, string Path, bool Writable);

public sealed class SyncLimits
{
    public long MaxFileBytes { get; init; } = 1024 * 1024;
    public int MaxListEntries { get; init; } = 2000;
    public int MaxDepth { get; init; } = 16;
    public int MaxBackups { get; init; } = 500;
}

/// <summary>
/// 處理閘道轉來的請求（list / read / write）。所有限制都在這裡檢查：
/// 路徑（<see cref="PathGuard"/>）、唯讀、大小上限、文字檔才能讀寫；寫入前先備份並留紀錄。
/// </summary>
public sealed class FileService(IReadOnlyList<SyncRoot> roots, SyncLimits limits, PathGuard guard, Action<string> log, string? backupDirectory)
{
    private readonly object _writeLock = new();

    /// <summary>處理一則請求，回傳要送回閘道的訊息（{id, ok, result} 或 {id, ok:false, code, error}）。不會丟例外。</summary>
    public JsonObject Dispatch(JsonElement request)
    {
        var id = Text(request, "id");
        var op = Text(request, "op") ?? "";
        var root = Text(request, "root") ?? "";
        var path = Text(request, "path");
        try
        {
            var result = op switch
            {
                "list" => List(root, path, Flag(request, "recursive"), Number(request, "max")),
                "read" => Read(root, path),
                "write" => Write(root, path, Text(request, "content"), Text(request, "baseSha256"), Flag(request, "createOnly"), Text(request, "eol")),
                _ => throw SyncException.Bad($"不支援的操作：{op}")
            };
            if (op != "write") log($"{Safe(op)} {Safe(root)}:{Safe(path)} 成功");
            return new JsonObject { ["id"] = id, ["ok"] = true, ["result"] = result };
        }
        catch (Exception ex)
        {
            var (code, message) = ex switch
            {
                SyncException s => (s.Code, s.Message),
                UnauthorizedAccessException => ("forbidden", "Windows 拒絕存取這個檔案或資料夾"),
                FileNotFoundException or DirectoryNotFoundException => ("not_found", "找不到檔案或資料夾"),
                IOException io => ("io_error", "檔案操作失敗：" + io.Message),
                _ => ("io_error", "處理失敗：" + ex.GetType().Name)
            };
            log($"{Safe(op)} {Safe(root)}:{Safe(path)} 被拒絕或失敗（{code}）：{Safe(message)}");
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = code, ["error"] = message };
        }
    }

    public JsonObject List(string rootName, string? path, bool recursive, int? max)
    {
        var root = FindRoot(rootName);
        var start = guard.Resolve(root.Path, path, out var normalized);
        if (!Directory.Exists(start))
            throw File.Exists(start) ? SyncException.Bad("這是檔案，不是資料夾") : SyncException.NotFound("找不到資料夾");

        var limit = Math.Clamp(max ?? limits.MaxListEntries, 1, limits.MaxListEntries);
        var entries = new JsonArray();
        var skipped = 0;
        var truncated = false;
        var options = new EnumerationOptions
        {
            // 隱藏檔、系統檔、符號連結與 junction 都不列出，也不往下走
            AttributesToSkip = FileAttributes.Hidden | FileAttributes.System | FileAttributes.ReparsePoint,
            IgnoreInaccessible = true,
            RecurseSubdirectories = false
        };

        // 一層一層列（先淺後深），數量到上限時留下的是比較上層的內容
        var queue = new Queue<(string Dir, string Rel, int Depth)>();
        queue.Enqueue((start, normalized, 0));
        while (queue.Count > 0 && !truncated)
        {
            var (dir, rel, depth) = queue.Dequeue();
            var items = new DirectoryInfo(dir).EnumerateFileSystemInfos("*", options)
                .OrderBy(i => i is DirectoryInfo ? 0 : 1).ThenBy(i => i.Name, StringComparer.OrdinalIgnoreCase);
            foreach (var item in items)
            {
                var isDir = item is DirectoryInfo;
                if (guard.IsHiddenFromListing(item.Name, isDir)) { skipped++; continue; }
                if (entries.Count >= limit) { truncated = true; break; }
                var itemRel = rel.Length == 0 ? item.Name : rel + "/" + item.Name;
                var entry = new JsonObject
                {
                    ["path"] = itemRel,
                    ["name"] = item.Name,
                    ["type"] = isDir ? "dir" : "file",
                    ["modified"] = item.LastWriteTimeUtc.ToString("o")
                };
                if (item is FileInfo f) entry["size"] = f.Length;
                entries.Add(entry);
                if (isDir && recursive)
                {
                    if (depth + 1 < limits.MaxDepth) queue.Enqueue((item.FullName, itemRel, depth + 1));
                    else truncated = true;
                }
            }
        }

        return new JsonObject
        {
            ["root"] = root.Name,
            ["path"] = normalized,
            ["writable"] = root.Writable,
            ["entries"] = entries,
            ["truncated"] = truncated,
            ["skipped"] = skipped
        };
    }

    public JsonObject Read(string rootName, string? path)
    {
        var root = FindRoot(rootName);
        var full = guard.Resolve(root.Path, path, out var normalized);
        if (Directory.Exists(full)) throw SyncException.Bad("這是資料夾，不是檔案");
        var info = new FileInfo(full);
        if (!info.Exists) throw SyncException.NotFound("找不到檔案");
        var bytes = ReadTextFileBytes(info);
        var (text, encoding) = TextCodec.Decode(bytes);
        return new JsonObject
        {
            ["root"] = root.Name,
            ["path"] = normalized,
            ["size"] = bytes.LongLength,
            ["modified"] = info.LastWriteTimeUtc.ToString("o"),
            ["sha256"] = Sha256(bytes),
            ["encoding"] = encoding,
            ["writable"] = root.Writable,
            ["content"] = text
        };
    }

    public JsonObject Write(string rootName, string? path, string? content, string? baseSha256, bool createOnly, string? eol)
    {
        var root = FindRoot(rootName);
        if (!root.Writable) throw SyncException.Forbidden($"資料夾「{root.Name}」是唯讀的，沒有開放寫入");
        if (content is null) throw SyncException.Bad("缺少 content");
        if (Encoding.UTF8.GetByteCount(content) > limits.MaxFileBytes)
            throw SyncException.TooLarge($"內容超過單檔上限（{limits.MaxFileBytes / 1024} KB）");

        lock (_writeLock)
        {
            var full = guard.Resolve(root.Path, path, out var normalized);
            if (normalized.Length == 0) throw SyncException.Bad("缺少檔案路徑");
            if (Directory.Exists(full)) throw SyncException.Bad("這是資料夾，不能當成檔案寫入");
            if (PathGuard.IsBinaryExtension(full)) throw SyncException.Unsupported("只能寫入文字檔");

            var info = new FileInfo(full);
            byte[]? before = null;
            var encoding = "utf-8";
            if (info.Exists)
            {
                if (createOnly) throw SyncException.Conflict("檔案已經存在");
                // 只能覆寫「讀得出來」的檔案：太大、二進位或不是 UTF-8 的檔案不會被蓋掉
                before = ReadTextFileBytes(info);
                var (oldText, oldEncoding) = TextCodec.Decode(before);
                encoding = oldEncoding;
                if (baseSha256 is not null && !baseSha256.Equals(Sha256(before), StringComparison.OrdinalIgnoreCase))
                    throw SyncException.Conflict("檔案在讀取之後被改過，請重新讀取再寫入");
                // 模型輸出通常只有 LF：原檔用 CRLF 時跟著原檔，避免整個檔案每一行都變成差異
                if (eol != "asis" && oldText.Contains("\r\n") && !content.Contains('\r'))
                    content = content.Replace("\n", "\r\n");
            }
            else if (baseSha256 is not null)
            {
                throw SyncException.Conflict("檔案已經不存在，請重新讀取");
            }

            var bytes = TextCodec.Encode(content, encoding);
            if (bytes.LongLength > limits.MaxFileBytes)
                throw SyncException.TooLarge($"內容超過單檔上限（{limits.MaxFileBytes / 1024} KB）");

            var backup = before is not null ? Backup(root.Name, normalized, before) : null;
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            // 先寫到同一個資料夾的暫存檔再換上去，寫到一半失敗不會留下半個檔案
            var temp = full + ".ailocalsync-" + Guid.NewGuid().ToString("N")[..8] + ".tmp";
            try
            {
                File.WriteAllBytes(temp, bytes);
                File.Move(temp, full, overwrite: true);
            }
            catch
            {
                try { File.Delete(temp); } catch { /* 暫存檔刪不掉不影響錯誤回報 */ }
                throw;
            }

            var afterHash = Sha256(bytes);
            log(before is null
                ? $"寫入 {root.Name}:{normalized} 新檔案 → {bytes.Length} bytes sha256={Short(afterHash)}"
                : $"寫入 {root.Name}:{normalized} 原本 {before.Length} bytes sha256={Short(Sha256(before))} → {bytes.Length} bytes sha256={Short(afterHash)}" +
                  (backup is null ? "（沒有備份）" : $" 備份：{backup}"));

            return new JsonObject
            {
                ["root"] = root.Name,
                ["path"] = normalized,
                ["created"] = before is null,
                ["size"] = bytes.LongLength,
                ["modified"] = new FileInfo(full).LastWriteTimeUtc.ToString("o"),
                ["sha256"] = afterHash,
                ["previousSha256"] = before is null ? null : Sha256(before),
                ["encoding"] = encoding,
                ["backedUp"] = backup is not null
            };
        }
    }

    private SyncRoot FindRoot(string name) =>
        roots.FirstOrDefault(r => r.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
        ?? throw SyncException.NotFound($"這台電腦沒有開放名稱是「{name}」的資料夾");

    private byte[] ReadTextFileBytes(FileInfo info)
    {
        if (PathGuard.IsBinaryExtension(info.Name)) throw SyncException.Unsupported("這是二進位檔，只能讀寫文字檔");
        if (info.Length > limits.MaxFileBytes)
            throw SyncException.TooLarge($"檔案 {info.Length / 1024} KB，超過單檔上限（{limits.MaxFileBytes / 1024} KB）");
        using var stream = new FileStream(info.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        // 檔案可能在檢查大小之後變大：最多只讀到上限加一個位元組
        var buffer = new byte[limits.MaxFileBytes + 1];
        var total = 0;
        int read;
        while (total < buffer.Length && (read = stream.Read(buffer, total, buffer.Length - total)) > 0) total += read;
        if (total > limits.MaxFileBytes) throw SyncException.TooLarge("檔案超過單檔上限");
        return buffer.AsSpan(0, total).ToArray();
    }

    private string? Backup(string rootName, string normalized, byte[] before)
    {
        if (backupDirectory is null) return null;
        try
        {
            Directory.CreateDirectory(backupDirectory);
            var flat = (rootName + "_" + normalized.Replace('/', '_'));
            if (flat.Length > 150) flat = flat[^150..];
            var file = Path.Combine(backupDirectory, $"{DateTime.Now:yyyyMMdd-HHmmss-fff}_{flat}");
            File.WriteAllBytes(file, before);
            var old = new DirectoryInfo(backupDirectory).GetFiles().OrderByDescending(f => f.Name, StringComparer.Ordinal).Skip(limits.MaxBackups);
            foreach (var f in old) { try { f.Delete(); } catch { /* 清不掉的舊備份下次再清 */ } }
            return file;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // 備份不了就不寫入：使用者指定要備份，寧可失敗也不要沒有退路
            throw new IOException("無法建立備份，沒有寫入：" + ex.Message);
        }
    }

    // 紀錄用：請求裡的文字是外面來的，去掉控制字元並限制長度，避免偽造紀錄的行
    private static string Safe(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var clean = new string(s.Select(c => char.IsControl(c) ? (char)0x003F : c).ToArray());
        return clean.Length > 300 ? clean[..300] + "…" : clean;
    }

    public static string Sha256(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes)).ToLowerInvariant();
    private static string Short(string hash) => hash[..12];

    private static string? Text(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static bool Flag(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.True;
    private static int? Number(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) ? n : null;
}

/// <summary>文字檔的編碼：支援 UTF-8（有沒有 BOM 都可以）與帶 BOM 的 UTF-16；寫回時維持原本的編碼。</summary>
public static class TextCodec
{
    private static readonly UTF8Encoding StrictUtf8 = new(false, throwOnInvalidBytes: true);

    public static (string Text, string Encoding) Decode(byte[] bytes)
    {
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            return (DecodeUtf8(bytes.AsSpan(3)), "utf-8-bom");
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
            return (Encoding.Unicode.GetString(bytes, 2, bytes.Length - 2), "utf-16le");
        if (bytes.Length >= 2 && bytes[0] == 0xFE && bytes[1] == 0xFF)
            return (Encoding.BigEndianUnicode.GetString(bytes, 2, bytes.Length - 2), "utf-16be");
        if (bytes.AsSpan().IndexOf((byte)0) >= 0) throw SyncException.Unsupported("這是二進位檔，只能讀寫文字檔");
        return (DecodeUtf8(bytes), "utf-8");
    }

    public static byte[] Encode(string text, string encoding) => encoding switch
    {
        "utf-8-bom" => [0xEF, 0xBB, 0xBF, .. Encoding.UTF8.GetBytes(text)],
        "utf-16le" => [0xFF, 0xFE, .. Encoding.Unicode.GetBytes(text)],
        "utf-16be" => [0xFE, 0xFF, .. Encoding.BigEndianUnicode.GetBytes(text)],
        _ => Encoding.UTF8.GetBytes(text)
    };

    private static string DecodeUtf8(ReadOnlySpan<byte> bytes)
    {
        try { return StrictUtf8.GetString(bytes); }
        catch (DecoderFallbackException) { throw SyncException.Unsupported("檔案不是 UTF-8 編碼（可能是 Big5），目前只支援 UTF-8 與 UTF-16"); }
    }
}
