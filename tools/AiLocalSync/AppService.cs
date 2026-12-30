using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.IO.Compression;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace AiLocalSync;

/// <summary>專案要怎麼啟動：依資料夾內容決定，網頁（也就是模型）不能指定指令。</summary>
public sealed record AppStart(string Runtime, string Command, IReadOnlyList<string> Args, bool NeedsNpmInstall)
{
    public string Display => string.Join(' ', new[] { Command }.Concat(Args).Select(a => a.Contains(' ') ? "\"" + a + "\"" : a));
}

public sealed record RuntimeInfo(string Name, bool Available, string? Version, string? Executable, IReadOnlyList<string> Prefix, bool Portable);

/// <summary>
/// 這台電腦有哪些執行環境（Node.js、Python、.NET SDK），以及免安裝版 Node.js 的下載。
/// 免安裝版放在 %LOCALAPPDATA%\AiLocal\runtimes\node：解壓縮官方的 zip，不需要系統管理員、不改系統設定；
/// 只把那個資料夾接在這個程式自己的 PATH 最後面，所以電腦上本來就有 Node.js 時用原本的。
/// </summary>
public static partial class Runtimes
{
    public static readonly string[] Names = ["node", "python", "dotnet"];
    private static readonly ConcurrentDictionary<string, (DateTime At, RuntimeInfo Info)> Cache = new();
    private static readonly SemaphoreSlim InstallLock = new(1, 1);

    public static string PortableRoot =>
        Environment.GetEnvironmentVariable("AILOCAL_RUNTIMES_DIR") is { Length: > 0 } dir
            ? Path.GetFullPath(dir)
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AiLocal", "runtimes");

    public static string PortableNodeDir => Path.Combine(PortableRoot, "node");

    /// <summary>免安裝版 Node.js 已經下載時，把它接在 PATH 最後面（這個程式啟動的指令都找得到）。</summary>
    public static void EnsurePath()
    {
        var dir = PortableNodeDir;
        if (!File.Exists(Path.Combine(dir, "node.exe"))) return;
        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        if (path.Split(Path.PathSeparator).Any(p => p.Trim().Equals(dir, StringComparison.OrdinalIgnoreCase))) return;
        Environment.SetEnvironmentVariable("PATH", path.TrimEnd(Path.PathSeparator) + Path.PathSeparator + dir);
    }

    public static void Forget() => Cache.Clear();

    public static async Task<RuntimeInfo> DetectAsync(string name, CancellationToken ct)
    {
        EnsurePath();
        if (Cache.TryGetValue(name, out var hit) && DateTime.UtcNow - hit.At < TimeSpan.FromSeconds(60)) return hit.Info;
        var info = name switch
        {
            "node" => await ProbeAsync("node", "node", [], ["--version"], ct),
            // Windows 沒裝 Python 時 PATH 裡也有一個 python.exe（開啟 Microsoft Store 的捷徑），所以要真的執行看有沒有版本
            "python" => await ProbeAsync("python", "python", [], ["--version"], ct) is { Available: true } p ? p
                : await ProbeAsync("python", "py", ["-3"], ["--version"], ct),
            "dotnet" => await ProbeAsync("dotnet", "dotnet", [], ["--list-sdks"], ct),
            _ => new RuntimeInfo(name, false, null, null, [], false)
        };
        Cache[name] = (DateTime.UtcNow, info);
        return info;
    }

    private static async Task<RuntimeInfo> ProbeAsync(string name, string command, string[] prefix, string[] versionArgs, CancellationToken ct)
    {
        var missing = new RuntimeInfo(name, false, null, null, [], false);
        var exe = CommandRunner.ResolveExecutable(command, Environment.SystemDirectory);
        if (exe is null) return missing;
        var run = await CommandRunner.RunAsync(exe, [.. prefix, .. versionArgs], Path.GetTempPath(), TimeSpan.FromSeconds(15), 2000, ct);
        if (run.Canceled) throw new OperationCanceledException(ct);
        if (run.StartError is not null || run.TimedOut || run.ExitCode != 0) return missing;
        // dotnet --list-sdks 沒有 SDK（只有執行階段）時輸出是空的
        var match = VersionPattern().Matches(run.Output).LastOrDefault();
        if (match is null) return missing;
        var portable = Path.GetDirectoryName(exe)!.Equals(PortableNodeDir, StringComparison.OrdinalIgnoreCase);
        return new RuntimeInfo(name, true, match.Value, exe, prefix, portable);
    }

    [GeneratedRegex(@"\d+\.\d+(\.\d+)?")]
    private static partial Regex VersionPattern();

    /// <summary>從 nodejs.org 的版本清單挑最新的 LTS（22 以上，有 Windows x64 的 zip）。</summary>
    public static string? PickNodeVersion(string indexJson)
    {
        using var doc = JsonDocument.Parse(indexJson);
        foreach (var item in doc.RootElement.EnumerateArray())
        {
            if (!item.TryGetProperty("version", out var v) || v.ValueKind != JsonValueKind.String) continue;
            if (!item.TryGetProperty("lts", out var lts) || lts.ValueKind != JsonValueKind.String) continue;
            if (!item.TryGetProperty("files", out var files) || files.ValueKind != JsonValueKind.Array) continue;
            if (!files.EnumerateArray().Any(f => f.GetString() == "win-x64-zip")) continue;
            var version = v.GetString()!;
            if (!NodeVersionPattern().IsMatch(version)) continue;
            if (int.Parse(version[1..version.IndexOf('.')]) < 22) continue;
            return version;
        }
        return null;
    }

    [GeneratedRegex(@"^v\d{1,3}\.\d{1,3}\.\d{1,3}$")]
    private static partial Regex NodeVersionPattern();

    public static string? ShaFor(string shasums, string fileName)
    {
        foreach (var line in shasums.Split('\n'))
        {
            var parts = line.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 2 && parts[1].TrimStart('*') == fileName && parts[0].Length == 64) return parts[0].ToLowerInvariant();
        }
        return null;
    }

    /// <summary>下載免安裝版 Node.js。來源固定是 nodejs.org，下載後比對官方的 SHA256 才解壓縮。回傳版本。</summary>
    public static async Task<string> InstallNodeAsync(Action<string> log, CancellationToken ct, HttpMessageHandler? handler = null)
    {
        if (!OperatingSystem.IsWindows()) throw SyncException.Unsupported("自動下載 Node.js 只支援 Windows");
        await InstallLock.WaitAsync(ct);
        try
        {
            var target = PortableNodeDir;
            if (File.Exists(Path.Combine(target, "node.exe")))
            {
                EnsurePath();
                Forget();
                return (await DetectAsync("node", ct)).Version ?? "";
            }
            using var http = handler is null ? new HttpClient() : new HttpClient(handler, false);
            http.Timeout = TimeSpan.FromMinutes(10);
            const string dist = "https://nodejs.org/dist/";
            var version = PickNodeVersion(await http.GetStringAsync(dist + "index.json", ct))
                ?? throw new IOException("在 nodejs.org 找不到可以用的 Node.js 版本");
            var file = $"node-{version}-win-x64.zip";
            var expected = ShaFor(await http.GetStringAsync($"{dist}{version}/SHASUMS256.txt", ct), file)
                ?? throw new IOException("nodejs.org 的檢查碼清單裡沒有 " + file);

            Directory.CreateDirectory(PortableRoot);
            var zip = Path.Combine(PortableRoot, file + ".download");
            var staging = Path.Combine(PortableRoot, "node.staging");
            try
            {
                log($"下載 Node.js {version}（nodejs.org，約 35 MB）…");
                await using (var source = await http.GetStreamAsync($"{dist}{version}/{file}", ct))
                await using (var output = File.Create(zip))
                    await source.CopyToAsync(output, ct);
                await using (var check = File.OpenRead(zip))
                {
                    var actual = Convert.ToHexString(await SHA256.HashDataAsync(check, ct)).ToLowerInvariant();
                    if (actual != expected) throw new IOException("下載的 Node.js 檔案和官方的檢查碼不符，已經丟棄");
                }
                if (Directory.Exists(staging)) Directory.Delete(staging, true);
                ZipFile.ExtractToDirectory(zip, staging);
                // zip 裡面只有一層 node-vX-win-x64 資料夾
                var inner = Directory.GetDirectories(staging).FirstOrDefault(d => File.Exists(Path.Combine(d, "node.exe")))
                    ?? throw new IOException("Node.js 的壓縮檔內容和預期不同");
                if (Directory.Exists(target)) Directory.Delete(target, true);
                Directory.Move(inner, target);
            }
            finally
            {
                try { File.Delete(zip); } catch (IOException) { }
                try { if (Directory.Exists(staging)) Directory.Delete(staging, true); } catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
            }
            EnsurePath();
            Forget();
            log($"Node.js {version} 已經放在 {target}");
            return version.TrimStart('v');
        }
        finally { InstallLock.Release(); }
    }
}

/// <summary>
/// 啟動使用者的專案（op = appInfo / appStart / appStop / runtimeInstall）：讓 AI 寫完能自己把伺服器跑起來檢查，
/// 不會寫程式的使用者也能按一下就使用。只有開放執行的資料夾可以用；指令依資料夾內容決定：
/// package.json 的 start（或 server.js）→ Node.js；app.py／server.py／main.py → Python；ASP.NET Core 專案 → dotnet run。
/// 連接埠由這裡挑一個空的，用環境變數 PORT（.NET 是 ASPNETCORE_URLS）告訴程式。
/// 執行中的專案記在整個程式共用的清單：桌面版換資料夾時連線會重建，專案要留著；程式結束時由 Job Object 一起結束。
/// </summary>
public sealed partial class AppService(IReadOnlyList<CheckFolder> folders, Action<string> log)
{
    private sealed class Running(Process process, ProcessJob? job, TailBuffer stdout, TailBuffer stderr, AppStart start, int port)
    {
        public Process Process { get; } = process;
        public ProcessJob? Job { get; } = job;
        public TailBuffer Stdout { get; } = stdout;
        public TailBuffer Stderr { get; } = stderr;
        public AppStart Start { get; } = start;
        public int Port { get; set; } = port;
        public bool Ready { get; set; }
        public bool Alive { get { try { return !Process.HasExited; } catch (InvalidOperationException) { return false; } } }
        public string Output(int max)
        {
            var o = CommandRunner.Decode(Stdout.ToArray()).Trim();
            var e = CommandRunner.Decode(Stderr.ToArray()).Trim();
            var text = e.Length == 0 ? o : o.Length == 0 ? e : o + "\n[錯誤輸出 stderr]\n" + e;
            return CommandRunner.KeepEnds(AnsiEscape().Replace(text, "").Replace("\r\n", "\n"), max);
        }
        public void Stop()
        {
            Job?.Terminate();
            try { if (!Process.HasExited) Process.Kill(entireProcessTree: true); } catch (Exception ex) when (ex is InvalidOperationException or Win32Exception or NotSupportedException) { }
            Job?.Dispose();
            Process.Dispose();
        }
    }

    private static readonly ConcurrentDictionary<string, Running> Apps = new(StringComparer.OrdinalIgnoreCase);
    private static readonly ConcurrentDictionary<string, SemaphoreSlim> Gates = new(StringComparer.OrdinalIgnoreCase);
    private const int MaxOutput = 6000;

    public static bool Handles(string? op) => op is "appInfo" or "appStart" or "appStop" or "runtimeInstall";

    /// <summary>程式結束前呼叫：把啟動過的專案都停掉。</summary>
    public static void StopAll()
    {
        foreach (var key in Apps.Keys.ToList())
            if (Apps.TryRemove(key, out var app)) app.Stop();
    }

    public async Task<JsonObject> DispatchAsync(JsonElement request, CancellationToken ct)
    {
        var id = Text(request, "id");
        var op = Text(request, "op") ?? "";
        var root = Text(request, "root") ?? "";
        try
        {
            var result = op switch
            {
                "appInfo" => await InfoAsync(root, ct),
                "appStart" => await StartAsync(root, ct),
                "appStop" => Stop(root),
                "runtimeInstall" => await InstallAsync(root, Text(request, "name"), ct),
                _ => throw SyncException.Bad($"不支援的操作：{op}")
            };
            return new JsonObject { ["id"] = id, ["ok"] = true, ["result"] = result };
        }
        catch (OperationCanceledException)
        {
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = "canceled", ["error"] = "已取消" };
        }
        catch (SyncException ex)
        {
            log($"{op} {root} 被拒絕（{ex.Code}）：{ex.Message}");
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = ex.Code, ["error"] = ex.Message };
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException or JsonException or HttpRequestException or InvalidDataException)
        {
            log($"{op} {root} 失敗：{ex.GetType().Name} {ex.Message}");
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = "io_error", ["error"] = ex.Message };
        }
    }

    private static string? Text(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private CheckFolder Find(string rootName, bool needRun = true)
    {
        var folder = folders.FirstOrDefault(f => f.Root.Name.Equals(rootName, StringComparison.OrdinalIgnoreCase))
            ?? throw SyncException.NotFound($"沒有開放名稱是「{rootName}」的資料夾");
        if (needRun && !folder.AllowRun)
            throw SyncException.Forbidden($"資料夾「{folder.Root.Name}」沒有開放執行程式。桌面版請重新選一次資料夾並選「讀寫，並且可以建置、測試、啟動專案」；命令列請執行 AiLocalSync allow-run {folder.Root.Name}");
        return folder;
    }

    /// <summary>依資料夾內容決定怎麼啟動；看不出來時回傳 null（例如只有靜態網頁）。</summary>
    public static AppStart? DetectStart(string rootPath)
    {
        try
        {
            var needInstall = false;
            var package = Path.Combine(rootPath, "package.json");
            if (File.Exists(package) && new FileInfo(package).Length < 1024 * 1024)
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(package), new JsonDocumentOptions { AllowTrailingCommas = true, CommentHandling = JsonCommentHandling.Skip });
                var json = doc.RootElement;
                needInstall = NeedsInstall(rootPath, json);
                var script = json.ValueKind == JsonValueKind.Object && json.TryGetProperty("scripts", out var scripts) && scripts.ValueKind == JsonValueKind.Object &&
                    scripts.TryGetProperty("start", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString()!.Trim() : "";
                // 最常見的「node 檔名」直接執行 node，不經過 npm 與 cmd.exe
                var direct = NodeScript().Match(script);
                if (direct.Success && SafeRelative(rootPath, direct.Groups[1].Value) is { } file) return new AppStart("node", "node", [file], needInstall);
                if (script.Length > 0) return new AppStart("node", "npm", ["start"], needInstall);
                if (json.ValueKind == JsonValueKind.Object && json.TryGetProperty("main", out var main) && main.ValueKind == JsonValueKind.String &&
                    SafeRelative(rootPath, main.GetString()!) is { } entry && File.Exists(Path.Combine(rootPath, entry)) && entry.StartsWith("server", StringComparison.OrdinalIgnoreCase))
                    return new AppStart("node", "node", [entry], needInstall);
            }
            // 沒有 package.json 時只認 server.*：app.js、index.js 很可能是給瀏覽器用的
            foreach (var name in new[] { "server.js", "server.mjs", "server.cjs" })
                if (File.Exists(Path.Combine(rootPath, name))) return new AppStart("node", "node", [name], needInstall);
            foreach (var name in new[] { "app.py", "server.py", "main.py" })
                if (File.Exists(Path.Combine(rootPath, name))) return new AppStart("python", "python", [name], false);
            var web = WebProjects(rootPath).FirstOrDefault();
            if (web is not null) return new AppStart("dotnet", "dotnet", ["run", "--project", web, "--no-launch-profile"], false);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException) { /* 讀不到就當成看不出來 */ }
        return null;
    }

    /// <summary>安裝成功後記下當時的套件清單（雜湊），之後 package.json 的套件有變才重新安裝。</summary>
    public const string InstallMarker = ".ailocal-installed";

    /// <summary>dependencies 與 devDependencies 的內容雜湊；兩個都沒有東西時是 null（不用安裝）。</summary>
    public static string? DependencyHash(JsonElement package)
    {
        if (package.ValueKind != JsonValueKind.Object) return null;
        var parts = new List<string>();
        foreach (var section in new[] { "dependencies", "devDependencies" })
            if (package.TryGetProperty(section, out var deps) && deps.ValueKind == JsonValueKind.Object)
                foreach (var d in deps.EnumerateObject())
                    parts.Add(section + "\n" + d.Name + "\n" + (d.Value.ValueKind == JsonValueKind.String ? d.Value.GetString() : d.Value.GetRawText()));
        if (parts.Count == 0) return null;
        parts.Sort(StringComparer.Ordinal);
        return Convert.ToHexString(SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(string.Join("\n", parts)))).ToLowerInvariant();
    }

    /// <summary>
    /// 要不要先 npm install：沒有 node_modules；上次是這個程式裝的而套件清單變了；
    /// 或 node_modules 裡沒有任何「裝完了」的記號（上次裝到一半失敗）。使用者自己用 npm、yarn、pnpm 裝好的不動。
    /// </summary>
    private static bool NeedsInstall(string rootPath, JsonElement package)
    {
        var hash = DependencyHash(package);
        if (hash is null) return false;
        var modules = Path.Combine(rootPath, "node_modules");
        if (!Directory.Exists(modules)) return true;
        var marker = Path.Combine(modules, InstallMarker);
        if (File.Exists(marker)) return File.ReadAllText(marker).Trim() != hash;
        return !new[] { ".package-lock.json", ".yarn-integrity", ".modules.yaml" }.Any(f => File.Exists(Path.Combine(modules, f)));
    }

    private static void MarkInstalled(string rootPath)
    {
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(Path.Combine(rootPath, "package.json")), new JsonDocumentOptions { AllowTrailingCommas = true, CommentHandling = JsonCommentHandling.Skip });
            var modules = Path.Combine(rootPath, "node_modules");
            if (DependencyHash(doc.RootElement) is { } hash && Directory.Exists(modules)) File.WriteAllText(Path.Combine(modules, InstallMarker), hash);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException) { /* 記不下來就下次再裝一次 */ }
    }

    /// <summary>npm install 失敗時，把最常見的原因換成看得懂的一句話（給使用者，也給模型）。</summary>
    public static string InstallFailureHint(string output)
    {
        if (output.Contains("gyp ERR", StringComparison.OrdinalIgnoreCase) || output.Contains("node-gyp", StringComparison.OrdinalIgnoreCase))
            return "：有套件要在這台電腦上編譯（需要 Python 與 C++ 編譯工具），這台沒有。請改用不需要編譯的做法——資料庫用 Node.js 內建的 node:sqlite（不要 better-sqlite3、sqlite3），密碼雜湊用內建的 node:crypto（不要 bcrypt）——並把那個套件從 package.json 拿掉";
        if (NetworkError().IsMatch(output))
            return "：連不到 npm 的下載站（registry.npmjs.org），請檢查網路或公司的防火牆";
        if (output.Contains("E404", StringComparison.Ordinal) || output.Contains("ETARGET", StringComparison.Ordinal))
            return "：package.json 裡有不存在的套件名稱或版本，請修正";
        if (output.Contains("EJSONPARSE", StringComparison.Ordinal))
            return "：package.json 的格式有錯";
        return "";
    }

    [GeneratedRegex(@"\b(ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|SELF_SIGNED_CERT_IN_CHAIN)\b")]
    private static partial Regex NetworkError();

    private static string? SafeRelative(string rootPath, string relative)
    {
        relative = relative.Trim().Trim('"', '\'').Replace('/', Path.DirectorySeparatorChar);
        if (relative.StartsWith("." + Path.DirectorySeparatorChar)) relative = relative[2..];
        if (relative.Length == 0 || Path.IsPathRooted(relative) || relative.Contains(':')) return null;
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootPath));
        var full = Path.GetFullPath(Path.Combine(root, relative));
        return full.StartsWith(root + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ? relative : null;
    }

    private static IEnumerable<string> WebProjects(string rootPath)
    {
        var options = new EnumerationOptions { RecurseSubdirectories = true, MaxRecursionDepth = 3, IgnoreInaccessible = true, AttributesToSkip = FileAttributes.Hidden | FileAttributes.System | FileAttributes.ReparsePoint };
        foreach (var file in Directory.EnumerateFiles(rootPath, "*.csproj", options).OrderBy(f => f.Count(c => c == Path.DirectorySeparatorChar)).Take(40))
        {
            var rel = Path.GetRelativePath(rootPath, file);
            if (rel.Split(Path.DirectorySeparatorChar).Any(p => p is "bin" or "obj" or "node_modules")) continue;
            string text;
            try { text = new FileInfo(file).Length < 512 * 1024 ? File.ReadAllText(file) : ""; } catch (IOException) { continue; }
            if (text.Contains("Microsoft.NET.Sdk.Web", StringComparison.OrdinalIgnoreCase)) yield return rel;
        }
    }

    [GeneratedRegex(@"^node\s+([\w./\\-]+\.[cm]?js)$", RegexOptions.IgnoreCase)]
    private static partial Regex NodeScript();

    [GeneratedRegex(@"\x1B\[[0-?]*[ -/]*[@-~]")]
    private static partial Regex AnsiEscape();

    /// <summary>程式輸出裡提到的連接埠（程式沒有照 PORT 時用來找它實際聽的那一個）。</summary>
    public static IReadOnlyList<int> PortsIn(string output)
    {
        var ports = new List<int>();
        foreach (Match m in PortPattern().Matches(output))
        {
            var text = m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value;
            if (int.TryParse(text, out var port) && port is >= 80 and <= 65535 && !ports.Contains(port)) ports.Add(port);
        }
        return ports;
    }

    [GeneratedRegex(@"(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]|\*):(\d{2,5})|\bport\s*[:=]?\s*(\d{2,5})\b", RegexOptions.IgnoreCase)]
    private static partial Regex PortPattern();

    private async Task<JsonObject> InfoAsync(string rootName, CancellationToken ct)
    {
        var folder = Find(rootName, needRun: false);
        var runtimes = new JsonObject();
        foreach (var name in Runtimes.Names)
        {
            var r = await Runtimes.DetectAsync(name, ct);
            runtimes[name] = new JsonObject { ["available"] = r.Available, ["version"] = r.Version, ["portable"] = r.Portable };
        }
        var start = DetectStart(folder.Root.Path);
        var info = new JsonObject
        {
            ["root"] = folder.Root.Name,
            ["allowRun"] = folder.AllowRun,
            ["runtimes"] = runtimes,
            ["canInstallNode"] = OperatingSystem.IsWindows(),
            ["start"] = start is null ? null : new JsonObject { ["runtime"] = start.Runtime, ["command"] = start.Display },
            ["running"] = false
        };
        if (Apps.TryGetValue(folder.Root.Path, out var app) && app.Alive && app.Ready)
        {
            info["running"] = true;
            info["port"] = app.Port;
            info["url"] = $"http://localhost:{app.Port}";
            // 伺服器執行中印出的錯誤（例如某個 API 一呼叫就丟例外）：頁面檢查看不到，交給網頁端判斷要不要告訴模型
            var stderr = AnsiEscape().Replace(CommandRunner.Decode(app.Stderr.ToArray()), "").Replace("\r\n", "\n").Trim();
            if (stderr.Length > 0) info["stderr"] = Relativize(CommandRunner.KeepEnds(stderr, 3000), folder.Root.Path);
        }
        return info;
    }

    private JsonObject Stop(string rootName)
    {
        var folder = Find(rootName);
        var stopped = false;
        if (Apps.TryRemove(folder.Root.Path, out var app))
        {
            stopped = app.Alive;
            app.Stop();
            log($"已停止專案「{folder.Root.Name}」");
        }
        return new JsonObject { ["stopped"] = stopped };
    }

    private async Task<JsonObject> InstallAsync(string rootName, string? name, CancellationToken ct)
    {
        Find(rootName);
        if (name != "node") throw SyncException.Bad("只能自動下載 Node.js；Python 與 .NET 請使用者自己安裝");
        var existing = await Runtimes.DetectAsync("node", ct);
        if (existing.Available) return new JsonObject { ["installed"] = false, ["version"] = existing.Version, ["message"] = "這台電腦已經有 Node.js " + existing.Version };
        var version = await Runtimes.InstallNodeAsync(log, ct);
        return new JsonObject { ["installed"] = true, ["version"] = version, ["message"] = "已下載 Node.js " + version };
    }

    private async Task<JsonObject> StartAsync(string rootName, CancellationToken ct)
    {
        var folder = Find(rootName);
        var root = folder.Root.Path;
        var start = DetectStart(root)
            ?? throw SyncException.NotFound("看不出這個專案要怎麼啟動。Node.js 請把伺服器寫在 server.js（或在 package.json 的 scripts 加上 start）；Python 請用 app.py；只有靜態網頁（index.html）不需要啟動。");
        var runtime = await Runtimes.DetectAsync(start.Runtime, ct);
        if (!runtime.Available)
            throw new SyncException("missing_runtime", start.Runtime switch
            {
                "node" => "這台電腦還沒有 Node.js",
                "python" => "這台電腦還沒有 Python（請到 python.org 下載安裝，安裝時勾選 Add python.exe to PATH）",
                _ => "這台電腦還沒有 .NET SDK（請到 dotnet.microsoft.com 下載安裝）"
            });

        var gate = Gates.GetOrAdd(root, _ => new SemaphoreSlim(1, 1));
        if (!await gate.WaitAsync(0, ct)) throw SyncException.Busy($"專案「{folder.Root.Name}」正在啟動中，請等它完成");
        try
        {
            if (Apps.TryRemove(root, out var old)) old.Stop();
            var watch = Stopwatch.StartNew();
            var result = new JsonObject { ["running"] = false, ["command"] = start.Display, ["runtime"] = start.Runtime, ["runtimeVersion"] = runtime.Version };

            if (start.NeedsNpmInstall)
            {
                var npm = CommandRunner.ResolveExecutable("npm", root) ?? throw new SyncException("missing_runtime", "這台電腦找不到 npm");
                log($"專案「{folder.Root.Name}」安裝套件：npm install");
                var install = await CommandRunner.RunAsync(npm, ["install", "--no-audit", "--no-fund"], root, TimeSpan.FromMinutes(5), MaxOutput, ct);
                if (install.Canceled) throw new OperationCanceledException(ct);
                if (install.StartError is not null || install.TimedOut || install.ExitCode != 0)
                {
                    result["message"] = "安裝套件（npm install）沒有成功" + (install.TimedOut ? "：超過 5 分鐘" : InstallFailureHint(install.Output));
                    // 清理失敗的警告一次好幾十行，會把真正的錯誤擠掉
                    result["output"] = Relativize(string.Join('\n', install.Output.Split('\n').Where(l => !l.StartsWith("npm warn cleanup", StringComparison.OrdinalIgnoreCase))), root);
                    return result;
                }
                MarkInstalled(root);
                result["installed"] = true;
            }

            var command = start.Command == start.Runtime ? runtime.Executable! : CommandRunner.ResolveExecutable(start.Command, root)
                ?? throw new SyncException("missing_runtime", $"這台電腦找不到 {start.Command}");
            string[] args = start.Command == start.Runtime ? [.. runtime.Prefix, .. start.Args] : [.. start.Args];
            var port = PortFor(root);
            var psi = new ProcessStartInfo
            {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            if (CommandRunner.IsBatchFile(command))
            {
                psi.FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                psi.Arguments = "/d /s /c \"" + string.Join(' ', new[] { command }.Concat(args).Select(a => "\"" + a + "\"")) + "\"";
            }
            else
            {
                psi.FileName = command;
                foreach (var a in args) psi.ArgumentList.Add(a);
            }
            psi.Environment["PORT"] = port.ToString();
            psi.Environment["ASPNETCORE_URLS"] = $"http://localhost:{port}";
            psi.Environment["ASPNETCORE_ENVIRONMENT"] = "Development";
            psi.Environment["DOTNET_NOLOGO"] = "1";
            psi.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";
            psi.Environment["PYTHONUNBUFFERED"] = "1";
            psi.Environment["PYTHONUTF8"] = "1";
            psi.Environment["NODE_NO_WARNINGS"] = "1";

            var job = ProcessJob.Create();
            var process = new Process { StartInfo = psi };
            try { process.Start(); }
            catch (Exception ex) when (ex is Win32Exception or InvalidOperationException)
            {
                job?.Dispose();
                process.Dispose();
                result["message"] = "無法啟動：" + ex.Message;
                return result;
            }
            job?.Add(process);
            try { process.StandardInput.Close(); } catch (IOException) { }
            var app = new Running(process, job, new TailBuffer(64 * 1024), new TailBuffer(64 * 1024), start, port);
            _ = Pump(process.StandardOutput.BaseStream, app.Stdout);
            _ = Pump(process.StandardError.BaseStream, app.Stderr);
            Apps[root] = app;
            log($"啟動專案「{folder.Root.Name}」：{start.Display}（連接埠 {port}）");

            // .NET 第一次要還原套件與編譯，給比較久
            var limit = TimeSpan.FromSeconds(start.Runtime == "dotnet" ? 240 : 45);
            try
            {
                while (watch.Elapsed < limit + (start.NeedsNpmInstall ? TimeSpan.FromMinutes(5) : TimeSpan.Zero))
                {
                    ct.ThrowIfCancellationRequested();
                    if (!app.Alive) break;
                    var open = await FirstOpenAsync([port, .. PortsIn(app.Output(MaxOutput))], ct);
                    if (open > 0)
                    {
                        app.Port = open;
                        app.Ready = true;
                        break;
                    }
                    await Task.Delay(300, ct);
                }
            }
            catch (OperationCanceledException)
            {
                if (Apps.TryRemove(new KeyValuePair<string, Running>(root, app))) app.Stop();
                throw;
            }

            result["durationMs"] = watch.ElapsedMilliseconds;
            if (app.Ready)
            {
                result["running"] = true;
                result["port"] = app.Port;
                result["url"] = $"http://localhost:{app.Port}";
                result["message"] = app.Port == port ? "已啟動" : $"已啟動（程式沒有使用環境變數 PORT，實際聽的是 {app.Port}）";
                result["output"] = Relativize(app.Output(2000), root);
                return result;
            }
            int? exit = null;
            try { if (process.HasExited) exit = process.ExitCode; } catch (InvalidOperationException) { }
            await Task.Delay(200, CancellationToken.None); // 讓最後的錯誤訊息讀進來
            result["exitCode"] = exit;
            result["output"] = Relativize(app.Output(MaxOutput), root);
            result["message"] = exit is not null
                ? $"程式一啟動就結束了（結束代碼 {exit}），錯誤訊息在 output"
                : $"程式執行了 {limit.TotalSeconds:0} 秒還沒有開始接受連線（要聽環境變數 PORT 指定的連接埠 {port}），已經停止";
            if (Apps.TryRemove(new KeyValuePair<string, Running>(root, app))) app.Stop();
            return result;
        }
        finally { gate.Release(); }
    }

    private static string Relativize(string output, string rootPath)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootPath));
        return output.Replace(root + Path.DirectorySeparatorChar, "", StringComparison.OrdinalIgnoreCase).Replace(root, ".", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// 同一個資料夾每次都盡量用同一個連接埠（由路徑算出來，20000～39999）：網址不變，使用者可以加到書籤。
    /// 那個連接埠被別的程式佔用時才另外挑一個空的。
    /// </summary>
    public static int PortFor(string rootPath)
    {
        var hash = SHA256.HashData(System.Text.Encoding.UTF8.GetBytes(Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootPath)).ToUpperInvariant()));
        var preferred = 20000 + (int)(BitConverter.ToUInt32(hash, 0) % 20000);
        foreach (var candidate in new[] { preferred, 0 })
        {
            try
            {
                using var listener = new TcpListener(System.Net.IPAddress.Loopback, candidate);
                listener.Start();
                return ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
            }
            catch (SocketException) { /* 被佔用，換一個 */ }
        }
        throw new IOException("找不到可以用的連接埠");
    }

    private static async Task<int> FirstOpenAsync(IEnumerable<int> ports, CancellationToken ct)
    {
        foreach (var port in ports.Take(6))
            foreach (var host in new[] { "127.0.0.1", "::1" })
            {
                using var client = new TcpClient(host.Contains(':') ? AddressFamily.InterNetworkV6 : AddressFamily.InterNetwork);
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
                limit.CancelAfter(400);
                try
                {
                    await client.ConnectAsync(host, port, limit.Token);
                    return port;
                }
                catch (Exception ex) when (ex is SocketException or OperationCanceledException)
                {
                    ct.ThrowIfCancellationRequested();
                }
            }
        return 0;
    }

    private static async Task Pump(Stream stream, TailBuffer buffer)
    {
        var chunk = new byte[8192];
        try
        {
            int n;
            while ((n = await stream.ReadAsync(chunk)) > 0) buffer.Append(chunk.AsSpan(0, n));
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or OperationCanceledException) { /* 程序結束，管線斷了 */ }
    }
}
