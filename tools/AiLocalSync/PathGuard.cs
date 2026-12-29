namespace AiLocalSync;

/// <summary>工具回給閘道的錯誤：Code 是固定代碼（閘道對應成 HTTP 狀態），Message 給使用者看。</summary>
public sealed class SyncException(string code, string message) : Exception(message)
{
    public string Code { get; } = code;

    public static SyncException Bad(string m) => new("bad_request", m);
    public static SyncException Forbidden(string m) => new("forbidden", m);
    public static SyncException NotFound(string m) => new("not_found", m);
    public static SyncException Conflict(string m) => new("conflict", m);
    public static SyncException TooLarge(string m) => new("too_large", m);
    public static SyncException Unsupported(string m) => new("unsupported", m);
    public static SyncException Busy(string m) => new("busy", m);
    public static SyncException NoBrowser(string m) => new("no_browser", m);
}

/// <summary>
/// 路徑檢查：網頁（經閘道）送來的相對路徑，一律要落在開放的資料夾裡面。
/// 這裡是唯一的把關處，閘道不可信任時也要安全，所以不依賴閘道先過濾。
/// </summary>
public sealed class PathGuard
{
    public const int MaxPathChars = 1024;
    public const int MaxSegmentChars = 255;

    // 整個資料夾略過：版本控制、建置輸出、套件、編輯器資料、放憑證的資料夾
    public static readonly string[] DefaultExcludedNames =
    [
        ".git", ".svn", ".hg", ".vs", ".idea", "bin", "obj", "node_modules", "__pycache__", ".venv",
        ".ssh", ".aws", ".gnupg", ".azure"
    ];

    // 常見的機密檔：不列出、不能讀、不能寫
    private static readonly HashSet<string> SensitiveNames = new(StringComparer.OrdinalIgnoreCase)
    {
        ".env", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".netrc", ".npmrc", ".pypirc", ".git-credentials",
        "secrets.json", "appsettings.Production.json", "API_KEY.txt"
    };
    private static readonly HashSet<string> SensitiveExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".pfx", ".p12", ".pem", ".key", ".ppk", ".kdbx", ".jks", ".keystore", ".snk"
    };

    private static readonly HashSet<string> BinaryExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".exe", ".dll", ".pdb", ".so", ".dylib", ".lib", ".a", ".o", ".class", ".jar", ".pyc", ".wasm", ".msi", ".sys", ".com", ".scr",
        ".zip", ".7z", ".rar", ".gz", ".tar", ".bz2", ".xz", ".cab", ".iso", ".nupkg", ".vsix",
        ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".ico", ".webp", ".heic", ".tif", ".tiff", ".psd",
        ".mp3", ".wav", ".flac", ".ogg", ".m4a", ".mp4", ".mov", ".mkv", ".avi", ".webm", ".wmv",
        ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods",
        ".ttf", ".otf", ".woff", ".woff2", ".eot",
        ".db", ".sqlite", ".sqlite3", ".mdf", ".ldf", ".bak", ".suo", ".cache", ".bin", ".dat", ".lnk"
    };

    private static readonly HashSet<string> DeviceNames = BuildDeviceNames();

    private readonly HashSet<string> _excluded;

    public PathGuard(IEnumerable<string>? extraExcludedNames = null)
    {
        _excluded = new HashSet<string>(DefaultExcludedNames, StringComparer.OrdinalIgnoreCase);
        foreach (var n in extraExcludedNames ?? [])
            if (!string.IsNullOrWhiteSpace(n)) _excluded.Add(n.Trim());
    }

    public bool IsExcludedName(string name) => _excluded.Contains(name);

    public static bool IsSensitiveFile(string name) =>
        SensitiveNames.Contains(name) ||
        name.StartsWith(".env.", StringComparison.OrdinalIgnoreCase) ||
        SensitiveExtensions.Contains(Path.GetExtension(name));

    public static bool IsBinaryExtension(string name) => BinaryExtensions.Contains(Path.GetExtension(name));

    /// <summary>列目錄時用：這個名稱會不會被 <see cref="Resolve"/> 拒絕（排除、機密、名稱不合法）。</summary>
    public bool IsHiddenFromListing(string name, bool isDirectory)
    {
        if (IsExcludedName(name) || SegmentProblem(name) is not null) return true;
        return !isDirectory && (IsSensitiveFile(name) || IsBinaryExtension(name));
    }

    /// <summary>
    /// 只看字串：把相對路徑拆成一段一段並檢查，不碰檔案系統。空字串或 "." 代表資料夾本身。
    /// </summary>
    public static string[] ParseRelative(string? path)
    {
        if (string.IsNullOrEmpty(path) || path == ".") return [];
        if (path.Length > MaxPathChars) throw SyncException.Bad("路徑太長");
        if (path[0] is '/' or '\\') throw SyncException.Forbidden("不接受絕對路徑或網路路徑，請用相對於開放資料夾的路徑");
        foreach (var c in path)
        {
            if (c < 0x20 || c == 0x7f) throw SyncException.Bad("路徑含有控制字元");
            // 冒號同時擋掉磁碟代號（C:）與 NTFS 資料流（file.txt:stream）
            if (c is ':' or '*' or '?' or '"' or '<' or '>' or '|')
                throw SyncException.Forbidden("路徑含有不允許的字元（磁碟代號、資料流或萬用字元）");
        }

        var trimmed = path[^1] is '/' or '\\' ? path[..^1] : path;
        var segments = trimmed.Split('/', '\\');
        foreach (var s in segments)
        {
            var problem = SegmentProblem(s);
            if (problem is not null) throw SyncException.Forbidden(problem);
        }
        return segments;
    }

    private static string? SegmentProblem(string s)
    {
        if (s.Length == 0) return "路徑有空白的一段（連續的斜線）";
        if (s is "." or "..") return "路徑不可以包含 . 或 ..";
        if (s.Length > MaxSegmentChars) return "檔名太長";
        // Windows 會自動去掉結尾的空白與句點，「.git.」「bin 」會變成另一個名稱，藉此繞過檢查
        if (s[^1] is ' ' or '.' || s[0] == ' ') return "檔名不可以用空白開頭，也不可以用空白或句點結尾";
        if (IsDeviceName(s)) return "不可以使用 Windows 的裝置名稱（CON、NUL、COM1…）";
        return null;
    }

    public static bool IsDeviceName(string segment)
    {
        var dot = segment.IndexOf('.');
        var name = (dot < 0 ? segment : segment[..dot]).TrimEnd(' ');
        return DeviceNames.Contains(name);
    }

    /// <summary>
    /// 把相對路徑換成完整路徑，並確認：每一段都不在排除清單、不經過符號連結或 junction、
    /// 名稱和磁碟上的實際名稱一致（擋 8.3 短檔名，例如用 GIT~1 繞過 .git）、結果仍在資料夾內。
    /// 路徑後半段還不存在是允許的（寫入新檔案）。
    /// </summary>
    public string Resolve(string root, string? relative, out string normalized)
    {
        var segments = ParseRelative(relative);
        foreach (var s in segments)
            if (IsExcludedName(s)) throw SyncException.Forbidden($"「{s}」在排除清單內，不開放存取");
        if (segments.Length > 0 && IsSensitiveFile(segments[^1]))
            throw SyncException.Forbidden("這個檔案可能含有金鑰或密碼，不開放存取");

        var rootFull = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        if (!Directory.Exists(rootFull)) throw SyncException.NotFound("開放的資料夾不存在或已經離線");

        var current = rootFull;
        var missing = false;
        for (var i = 0; i < segments.Length; i++)
        {
            var next = Path.Combine(current, segments[i]);
            if (!missing)
            {
                var info = FindExact(current, segments[i]);
                if (info is null)
                {
                    // 列舉找不到同名的項目，系統卻說存在：這是短檔名之類的別名
                    if (File.Exists(next) || Directory.Exists(next))
                        throw SyncException.Forbidden("路徑名稱和磁碟上的實際名稱不一致（不接受短檔名）");
                    missing = true;
                }
                else
                {
                    if ((info.Attributes & FileAttributes.ReparsePoint) != 0)
                        throw SyncException.Forbidden("路徑經過符號連結或 junction，不開放存取");
                    if (i < segments.Length - 1 && (info.Attributes & FileAttributes.Directory) == 0)
                        throw SyncException.Bad($"「{segments[i]}」不是資料夾");
                }
            }
            current = next;
        }

        var full = Path.GetFullPath(current);
        var prefix = rootFull.EndsWith(Path.DirectorySeparatorChar) ? rootFull : rootFull + Path.DirectorySeparatorChar;
        if (!full.Equals(rootFull, StringComparison.OrdinalIgnoreCase) && !full.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            throw SyncException.Forbidden("路徑超出開放的資料夾");

        normalized = string.Join('/', segments);
        return full;
    }

    private static FileSystemInfo? FindExact(string directory, string name)
    {
        var options = new EnumerationOptions
        {
            AttributesToSkip = 0,
            IgnoreInaccessible = false,
            MatchType = MatchType.Simple,
            MatchCasing = MatchCasing.CaseInsensitive,
            RecurseSubdirectories = false,
            ReturnSpecialDirectories = false
        };
        // name 已經排除 * 和 ?，這裡是用「樣式」當成完整名稱比對
        foreach (var info in new DirectoryInfo(directory).EnumerateFileSystemInfos(name, options))
            if (info.Name.Equals(name, StringComparison.OrdinalIgnoreCase)) return info;
        return null;
    }

    private static HashSet<string> BuildDeviceNames()
    {
        var set = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "CLOCK$" };
        foreach (var prefix in new[] { "COM", "LPT" })
        {
            for (var i = 0; i <= 9; i++) set.Add(prefix + i);
            foreach (var sup in "\u00b9\u00b2\u00b3") set.Add(prefix + sup); // 上標數字也會被 Windows 當成裝置
        }
        return set;
    }
}
