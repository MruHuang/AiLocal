using System.Runtime.InteropServices;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace AiLocalSync;

public sealed class FolderConfig
{
    public string Name { get; set; } = "";
    public string Path { get; set; } = "";
    public bool Writable { get; set; }

    /// <summary>允許網頁在這個資料夾執行檢查指令（建置、測試）。預設關閉：開啟等於允許 AI 寫的程式在這台電腦上執行。</summary>
    public bool AllowRun { get; set; }

    /// <summary>這個資料夾自訂的檢查：名稱 → 指令。網頁只能用名稱指定，不能傳指令內容。</summary>
    public Dictionary<string, CheckCommandConfig> Checks { get; set; } = [];
}

public sealed class CheckCommandConfig
{
    /// <summary>執行檔：名稱（從 PATH 找）、完整路徑，或相對於資料夾的路徑。</summary>
    public string Command { get; set; } = "";
    public List<string> Args { get; set; } = [];
    /// <summary>工作目錄，相對於資料夾；空白就是資料夾本身。</summary>
    public string? Cwd { get; set; }
    public int? TimeoutSeconds { get; set; }
}

/// <summary>
/// 設定檔（預設 %APPDATA%\AiLocalSync\config.json）。API Key 用 Windows DPAPI 加密後才存檔，
/// 只有同一個 Windows 帳號解得開；紀錄與備份放在設定檔旁邊的 logs、backups。
/// </summary>
public sealed class SyncConfig
{
    public string Server { get; set; } = "";
    public string? ApiKeyProtected { get; set; }
    public string DeviceId { get; set; } = Guid.NewGuid().ToString("N");
    public string DeviceName { get; set; } = Environment.MachineName;
    public List<FolderConfig> Folders { get; set; } = [];
    public long MaxFileBytes { get; set; } = 1024 * 1024;
    public int MaxListEntries { get; set; } = 2000;
    public List<string> Exclude { get; set; } = [];
    public bool Backup { get; set; } = true;

    /// <summary>網址檢查與頁面檢查另外允許的主機（「主機」或「主機:埠」）。這台電腦自己（localhost、127.0.0.1）一律允許。</summary>
    public List<string> AllowHosts { get; set; } = [];
    /// <summary>檢查指令的預設逾時（秒）。</summary>
    public int CheckTimeoutSeconds { get; set; } = 300;
    /// <summary>每項檢查回傳的輸出上限（字元）。</summary>
    public int MaxCheckOutputChars { get; set; } = 16000;
    /// <summary>頁面檢查用的瀏覽器；不填就自動找 Edge 或 Chrome。</summary>
    public string? BrowserPath { get; set; }
    /// <summary>頁面檢查時，頁面可不可以載入公開網際網路上的資源（CDN 的函式庫等）。內部網路位址一律要在允許清單內。</summary>
    public bool PageAllowInternet { get; set; } = true;

    [JsonIgnore] public string FilePath { get; private set; } = "";
    [JsonIgnore] public string DataDirectory => System.IO.Path.GetDirectoryName(FilePath)!;

    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        WriteIndented = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping
    };

    public static string DefaultPath =>
        Environment.GetEnvironmentVariable("AILOCALSYNC_CONFIG") is { Length: > 0 } env
            ? env
            : System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "AiLocalSync", "config.json");

    public static SyncConfig Load(string path)
    {
        path = System.IO.Path.GetFullPath(path);
        var config = File.Exists(path)
            ? JsonSerializer.Deserialize<SyncConfig>(File.ReadAllText(path), Json) ?? new SyncConfig()
            : new SyncConfig();
        config.FilePath = path;
        return config;
    }

    public void Save()
    {
        Directory.CreateDirectory(DataDirectory);
        File.WriteAllText(FilePath, JsonSerializer.Serialize(this, Json), new UTF8Encoding(false));
    }

    /// <summary>環境變數 AILOCAL_API_KEY 優先（給排程或測試用），否則解開設定檔裡的 Key。沒有設定時回傳 null。</summary>
    public string? GetApiKey()
    {
        if (Environment.GetEnvironmentVariable("AILOCAL_API_KEY") is { Length: > 0 } env) return env.Trim();
        return string.IsNullOrEmpty(ApiKeyProtected) ? null : Dpapi.Unprotect(ApiKeyProtected);
    }

    /// <summary>設定檔裡存的 Key（不看環境變數）；沒有或解不開時回傳 null。</summary>
    public string? GetStoredApiKey()
    {
        if (string.IsNullOrEmpty(ApiKeyProtected)) return null;
        try { return Dpapi.Unprotect(ApiKeyProtected); }
        catch (Exception) { return null; }
    }

    public void SetApiKey(string? key) => ApiKeyProtected = string.IsNullOrWhiteSpace(key) ? null : Dpapi.Protect(key.Trim());

    public static bool IsValidFolderName(string name) =>
        name.Length is > 0 and <= 40 && name.Trim() == name &&
        name.All(c => char.IsLetterOrDigit(c) || c is '-' or '_' or '.' or ' ') && name[0] != '.' && name[^1] != '.';

    public static bool IsValidCheckName(string name) =>
        name.Length is > 0 and <= 40 && char.IsAsciiLetterOrDigit(name[0]) && name.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '.');

    /// <summary>檢查要開放的資料夾，回傳整理過的完整路徑；不適合開放時丟出 <see cref="ArgumentException"/>。</summary>
    public static string NormalizeFolderPath(string path)
    {
        var full = System.IO.Path.TrimEndingDirectorySeparator(System.IO.Path.GetFullPath(path));
        if (!Directory.Exists(full)) throw new ArgumentException($"資料夾不存在：{full}");
        if (System.IO.Path.GetPathRoot(full) is { } driveRoot && System.IO.Path.TrimEndingDirectorySeparator(driveRoot).Equals(full, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("不可以開放整個磁碟，請指定裡面的資料夾");
        foreach (var special in new[] { Environment.SpecialFolder.Windows, Environment.SpecialFolder.UserProfile, Environment.SpecialFolder.ProgramFiles, Environment.SpecialFolder.ProgramFilesX86 })
        {
            var p = Environment.GetFolderPath(special);
            if (p.Length > 0 && System.IO.Path.TrimEndingDirectorySeparator(p).Equals(full, StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("不可以開放 Windows、Program Files 或整個使用者資料夾，請指定裡面的專案資料夾");
        }
        return full;
    }
}

/// <summary>Windows DPAPI（CryptProtectData）：不另外加套件，直接呼叫系統函式。</summary>
internal static class Dpapi
{
    [StructLayout(LayoutKind.Sequential)]
    private struct Blob { public int Size; public IntPtr Data; }

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CryptProtectData(ref Blob input, string? description, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool CryptUnprotectData(ref Blob input, IntPtr description, IntPtr entropy, IntPtr reserved, IntPtr prompt, int flags, out Blob output);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr handle);

    private const int UiForbidden = 0x1;

    public static string Protect(string text) => Convert.ToBase64String(Transform(Encoding.UTF8.GetBytes(text), protect: true));

    public static string Unprotect(string base64)
    {
        try { return Encoding.UTF8.GetString(Transform(Convert.FromBase64String(base64), protect: false)); }
        catch (Exception ex) when (ex is FormatException or InvalidOperationException)
        {
            throw new InvalidOperationException("設定檔裡的 API Key 解不開（設定檔是從別台電腦或別的帳號複製來的？），請重新執行 AiLocalSync setup");
        }
    }

    private static byte[] Transform(byte[] data, bool protect)
    {
        if (!OperatingSystem.IsWindows())
            throw new InvalidOperationException("只有 Windows 能把 API Key 存進設定檔；其他系統請改用環境變數 AILOCAL_API_KEY");
        var handle = GCHandle.Alloc(data, GCHandleType.Pinned);
        try
        {
            var input = new Blob { Size = data.Length, Data = handle.AddrOfPinnedObject() };
            var ok = protect
                ? CryptProtectData(ref input, null, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, UiForbidden, out var output)
                : CryptUnprotectData(ref input, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, UiForbidden, out output);
            if (!ok) throw new InvalidOperationException("DPAPI 失敗，錯誤碼 " + Marshal.GetLastWin32Error());
            try
            {
                var result = new byte[output.Size];
                Marshal.Copy(output.Data, result, 0, output.Size);
                return result;
            }
            finally { LocalFree(output.Data); }
        }
        finally { handle.Free(); }
    }
}
