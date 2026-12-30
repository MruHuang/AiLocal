using System.Reflection;
using System.Text;
using System.Text.Json;

namespace AiLocalSync;

/// <summary>
/// 網頁下載時附在執行檔最後面的設定（伺服器位址、API Key）：使用者下載後按兩下就能用，不必自己輸入。
/// 格式是一行文字「#AILOCALSYNC-SETUP#＜base64 的 JSON＞#END#」，接在原本的執行檔後面。
/// </summary>
public sealed record EmbeddedSetup(string Server, string ApiKey, string DeviceName)
{
    public const string Marker = "#AILOCALSYNC-SETUP#";
    public const string End = "#END#";
    private const int TailBytes = 8192;

    /// <summary>從檔案結尾找出附加的設定；沒有或格式不對就回傳 null。start 是附加內容開始的位置（原本的執行檔到這裡為止）。</summary>
    public static EmbeddedSetup? Read(string exePath, out long start)
    {
        start = -1;
        try
        {
            using var fs = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var size = (int)Math.Min(TailBytes, fs.Length);
            var tail = new byte[size];
            fs.Seek(-size, SeekOrigin.End);
            fs.ReadExactly(tail);
            var text = Encoding.Latin1.GetString(tail);
            var at = text.LastIndexOf(Marker, StringComparison.Ordinal);
            if (at < 0) return null;
            var end = text.IndexOf(End, at, StringComparison.Ordinal);
            if (end < 0) return null;
            var json = Encoding.UTF8.GetString(Convert.FromBase64String(text[(at + Marker.Length)..end]));
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            string Get(string name) => root.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString()!.Trim() : "";
            var server = Get("server");
            if (server.Length == 0) return null;
            start = fs.Length - size + at;
            // 附加內容前面有一個換行，一起算進去
            if (at > 0 && text[at - 1] == '\n') start--;
            return new EmbeddedSetup(server, Get("apiKey"), Get("name"));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or FormatException or JsonException or ArgumentException)
        {
            return null;
        }
    }
}

/// <summary>不加任何參數執行（按兩下）時的引導流程：套用下載時附帶的設定、問要開放的資料夾、安裝到固定位置並建立捷徑。</summary>
public static class Guided
{
    /// <summary>套用附在執行檔裡的設定。回傳 true 表示設定有變動。</summary>
    public static bool ApplyEmbedded(SyncConfig config, EmbeddedSetup setup)
    {
        AgentClient.AgentUri(setup.Server); // 格式不對會丟例外
        var server = setup.Server.TrimEnd('/');
        var changed = false;
        if (!config.Server.Equals(server, StringComparison.OrdinalIgnoreCase)) { config.Server = server; changed = true; }
        if (setup.ApiKey.Length > 0 && config.GetStoredApiKey() != setup.ApiKey) { config.SetApiKey(setup.ApiKey); changed = true; }
        if (setup.DeviceName.Length > 0 && config.DeviceName != setup.DeviceName) { config.DeviceName = setup.DeviceName; changed = true; }
        if (changed) config.Save();
        return changed;
    }

    /// <summary>把使用者貼上或拖進視窗的路徑整理乾淨（拖曳時 Windows 會加上引號）。</summary>
    public static string CleanPath(string input) => input.Trim().Trim('"').Trim();

    /// <summary>用資料夾名稱產生一個合法、沒用過的名稱。</summary>
    public static string SuggestName(string path, IEnumerable<string> used)
    {
        var leaf = Path.GetFileName(path.TrimEnd('\\', '/'));
        var sb = new StringBuilder();
        foreach (var c in leaf) sb.Append(char.IsLetterOrDigit(c) || c is '-' or '_' or '.' or ' ' ? c : '-');
        var name = sb.ToString().Trim(' ', '.', '-');
        if (name.Length > 36) name = name[..36].Trim();
        if (name.Length == 0 || !SyncConfig.IsValidFolderName(name)) name = "folder";
        var taken = new HashSet<string>(used, StringComparer.OrdinalIgnoreCase);
        var result = name;
        for (var i = 2; taken.Contains(result); i++) result = $"{name}-{i}";
        return result;
    }

    /// <summary>問是或否；直接按 Enter 用預設值。</summary>
    public static bool AskYesNo(string question, bool defaultYes)
    {
        Console.Write($"{question}（{(defaultYes ? "Y/n" : "y/N")}）：");
        var answer = (Console.ReadLine() ?? throw new InvalidOperationException("沒有輸入，已取消。")).Trim().ToLowerInvariant();
        if (answer.Length == 0) return defaultYes;
        return answer is "y" or "yes" or "是" or "好";
    }

    /// <summary>
    /// 把執行檔（去掉附加的設定，裡面有 Key）複製到 %LOCALAPPDATA%\AiLocalSync，並在桌面建立捷徑。
    /// 失敗不影響使用。回傳安裝後的路徑；已經是從那裡執行、或複製不了時回傳 null。
    /// 環境變數 AILOCALSYNC_INSTALL_DIR、AILOCALSYNC_DESKTOP_DIR 可以改位置（自動測試用，免得動到真正的桌面）。
    /// </summary>
    public static string? InstallCopy(string exePath, long payloadStart, Action<string> say, string appName = "AiLocalSync", string description = "把這台電腦的資料夾開放給 AiLocal 網頁")
    {
        try
        {
            var dir = Environment.GetEnvironmentVariable("AILOCALSYNC_INSTALL_DIR") is { Length: > 0 } custom
                ? custom
                : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), appName);
            var target = Path.Combine(dir, appName + ".exe");
            if (Path.GetFullPath(exePath).Equals(Path.GetFullPath(target), StringComparison.OrdinalIgnoreCase)) return null;
            Directory.CreateDirectory(dir);
            using (var src = new FileStream(exePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                var length = payloadStart > 0 ? payloadStart : src.Length;
                using var dst = new FileStream(target, FileMode.Create, FileAccess.Write, FileShare.None);
                var buffer = new byte[1 << 16];
                long done = 0;
                while (done < length)
                {
                    var n = src.Read(buffer, 0, (int)Math.Min(buffer.Length, length - done));
                    if (n <= 0) break;
                    dst.Write(buffer, 0, n);
                    done += n;
                }
            }
            var shortcut = CreateShortcut(target, dir, appName, description);
            say(shortcut is null ? $"已安裝到 {target}，之後執行它就可以連線。" : $"已在桌面建立捷徑「{appName}」，之後按兩下它就可以連線。");
            return target;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException)
        {
            // 通常是已安裝的那一份正在執行（檔案被鎖住）：維持原樣即可
            return null;
        }
    }

    /// <summary>用 Windows 內建的 WScript.Shell 建立桌面捷徑；不是 Windows 或建立失敗就回傳 null。</summary>
    private static string? CreateShortcut(string target, string workDir, string appName, string description)
    {
        if (!OperatingSystem.IsWindows()) return null;
        try
        {
            var desktop = Environment.GetEnvironmentVariable("AILOCALSYNC_DESKTOP_DIR") is { Length: > 0 } custom
                ? custom
                : Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            if (desktop.Length == 0) return null;
            var path = Path.Combine(desktop, appName + ".lnk");
            var shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType is null) return null;
            var shell = Activator.CreateInstance(shellType);
            if (shell is null) return null;
            var link = shellType.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, [path]);
            if (link is null) return null;
            var t = link.GetType();
            t.InvokeMember("TargetPath", BindingFlags.SetProperty, null, link, [target]);
            t.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, link, [workDir]);
            t.InvokeMember("Description", BindingFlags.SetProperty, null, link, [description]);
            t.InvokeMember("Save", BindingFlags.InvokeMethod, null, link, null);
            return path;
        }
        catch (Exception)
        {
            return null;
        }
    }
}
