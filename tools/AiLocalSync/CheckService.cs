using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace AiLocalSync;

public sealed record CheckFolder(SyncRoot Root, bool AllowRun, IReadOnlyDictionary<string, CheckCommandConfig> Checks);

public sealed class CheckOptions
{
    public int DefaultTimeoutSeconds { get; init; } = 300;
    public int MaxOutputChars { get; init; } = 16000;
    public string? BrowserPath { get; init; }
    public bool PageAllowInternet { get; init; } = true;
    /// <summary>一次請求（最多 <see cref="CheckService.MaxChecksPerRequest"/> 項）全部加起來的時間上限；閘道等的時間比這個稍長。</summary>
    public int MaxRequestSeconds { get; init; } = 900;
}

/// <summary>可以執行的一個指令：來自使用者的設定（custom）或依資料夾內容偵測的固定預設（builtin）。</summary>
public sealed record CheckCommand(string Name, string Source, string Command, IReadOnlyList<string> Args, string Cwd, int TimeoutSeconds)
{
    public string Display => string.Join(' ', new[] { Command }.Concat(Args).Select(a => a.Contains(' ') ? "\"" + a + "\"" : a));
}

/// <summary>
/// 處理閘道轉來的檢查請求（op = check / checks）：執行設定好的指令、對允許的網址發請求、用瀏覽器開頁面看有沒有錯誤。
/// 網頁只能用名稱指定指令；能跑什麼、能連哪裡全部由這台電腦的設定決定，並且每一次都寫進紀錄。
/// </summary>
public sealed class CheckService(IReadOnlyList<CheckFolder> folders, PathGuard guard, HostPolicy hosts, CheckOptions options, Action<string> log)
{
    public const int MaxChecksPerRequest = 10;
    private static readonly string[] PageExtensions = [".html", ".htm", ".xhtml", ".svg"];
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _running = new(StringComparer.OrdinalIgnoreCase);

    public static bool Handles(string? op) => op is "check" or "checks";

    /// <summary>處理一則請求，回傳要送回閘道的訊息。不會丟例外（被取消時回 code = canceled）。</summary>
    public async Task<JsonObject> DispatchAsync(JsonElement request, CancellationToken ct)
    {
        var id = Text(request, "id");
        var op = Text(request, "op") ?? "";
        var root = Text(request, "root") ?? "";
        try
        {
            var result = op switch
            {
                "checks" => Describe(root),
                "check" => await RunAsync(root, request.TryGetProperty("checks", out var list) ? list : default,
                    !(request.TryGetProperty("stopOnFailure", out var stop) && stop.ValueKind == JsonValueKind.False), ct),
                _ => throw SyncException.Bad($"不支援的操作：{op}")
            };
            return new JsonObject { ["id"] = id, ["ok"] = true, ["result"] = result };
        }
        catch (OperationCanceledException)
        {
            log($"check {Safe(root)} 已取消");
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = "canceled", ["error"] = "檢查已取消" };
        }
        catch (SyncException ex)
        {
            log($"{Safe(op)} {Safe(root)} 被拒絕（{ex.Code}）：{Safe(ex.Message)}");
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = ex.Code, ["error"] = ex.Message };
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or InvalidOperationException or JsonException)
        {
            log($"{Safe(op)} {Safe(root)} 失敗：{ex.GetType().Name} {Safe(ex.Message)}");
            return new JsonObject { ["id"] = id, ["ok"] = false, ["code"] = "io_error", ["error"] = "檢查失敗：" + ex.Message };
        }
    }

    /// <summary>這個資料夾現在可以做哪些檢查（給網頁顯示、也給模型知道有哪些名稱可以用）。</summary>
    public JsonObject Describe(string rootName)
    {
        var folder = FindFolder(rootName);
        var commands = new JsonArray();
        if (folder.AllowRun)
            foreach (var c in Commands(folder))
                commands.Add(new JsonObject
                {
                    ["name"] = c.Name, ["source"] = c.Source, ["command"] = c.Display, ["cwd"] = c.Cwd, ["timeoutSeconds"] = c.TimeoutSeconds,
                    ["available"] = CommandRunner.ResolveExecutable(c.Command, folder.Root.Path) is not null
                });
        var browser = PageChecker.FindBrowser(options.BrowserPath);
        return new JsonObject
        {
            ["root"] = folder.Root.Name,
            ["allowRun"] = folder.AllowRun,
            ["commands"] = commands,
            ["http"] = new JsonObject { ["allowedHosts"] = new JsonArray(new[] { "localhost", "127.0.0.1", "[::1]" }.Concat(AllowedHostEntries).Select(h => (JsonNode)h).ToArray()) },
            ["page"] = new JsonObject { ["available"] = browser is not null, ["browser"] = browser is null ? null : Path.GetFileName(browser), ["allowInternet"] = options.PageAllowInternet },
            ["limits"] = new JsonObject { ["maxChecksPerRequest"] = MaxChecksPerRequest, ["maxOutputChars"] = options.MaxOutputChars, ["maxRequestSeconds"] = options.MaxRequestSeconds }
        };
    }

    /// <summary>設定檔裡額外允許的主機（只用來顯示）。</summary>
    public IReadOnlyList<string> AllowedHostEntries { get; init; } = [];

    public async Task<JsonObject> RunAsync(string rootName, JsonElement checks, bool stopOnFailure, CancellationToken ct)
    {
        var folder = FindFolder(rootName);
        if (checks.ValueKind != JsonValueKind.Array || checks.GetArrayLength() == 0) throw SyncException.Bad("缺少 checks（要執行的檢查清單）");
        if (checks.GetArrayLength() > MaxChecksPerRequest) throw SyncException.Bad($"一次最多 {MaxChecksPerRequest} 項檢查");

        // 先把每一項都檢查過：有任何一項不允許或格式不對，整個請求就拒絕，什麼都不執行
        var plan = checks.EnumerateArray().Select((c, i) => Plan(folder, c, i)).ToList();

        var gate = _running.GetOrAdd(folder.Root.Name, _ => new SemaphoreSlim(1, 1));
        if (!gate.Wait(0)) throw SyncException.Busy($"資料夾「{folder.Root.Name}」正在執行另一組檢查，請等它結束");
        try
        {
            var total = Stopwatch.StartNew();
            var results = new JsonArray();
            var allPassed = true;
            var stopped = false;
            foreach (var item in plan)
            {
                if (stopped)
                {
                    results.Add(new JsonObject { ["type"] = item.Type, ["name"] = item.Name, ["passed"] = false, ["skipped"] = true, ["message"] = "前面的檢查沒有通過，這一項沒有執行" });
                    continue;
                }
                var remaining = TimeSpan.FromSeconds(options.MaxRequestSeconds) - total.Elapsed;
                JsonObject result;
                if (remaining < TimeSpan.FromSeconds(2))
                    result = new JsonObject { ["type"] = item.Type, ["name"] = item.Name, ["passed"] = false, ["skipped"] = true, ["message"] = $"整個請求已經超過 {options.MaxRequestSeconds} 秒，這一項沒有執行" };
                else
                {
                    using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
                    limit.CancelAfter(remaining);
                    try { result = await item.Run(remaining, limit.Token); }
                    catch (OperationCanceledException) when (!ct.IsCancellationRequested)
                    {
                        result = new JsonObject { ["type"] = item.Type, ["name"] = item.Name, ["passed"] = false, ["timedOut"] = true, ["message"] = $"整個請求超過 {options.MaxRequestSeconds} 秒，已中止" };
                    }
                }
                var passed = result["passed"]?.GetValue<bool>() == true;
                log($"check {folder.Root.Name} {item.Type}:{Safe(item.Name)}{(item.LogDetail == item.Name || item.Name.EndsWith(" " + item.LogDetail) ? "" : " " + Safe(item.LogDetail))} → {(passed ? "通過" : "沒有通過")}（{Safe(result["message"]?.ToString())}，{result["durationMs"]?.ToString() ?? "0"} ms）");
                results.Add(result);
                if (!passed)
                {
                    allPassed = false;
                    stopped = stopOnFailure;
                }
            }
            return new JsonObject { ["root"] = folder.Root.Name, ["passed"] = allPassed, ["durationMs"] = total.ElapsedMilliseconds, ["results"] = results };
        }
        finally { gate.Release(); }
    }

    private sealed record Planned(string Type, string Name, string LogDetail, Func<TimeSpan, CancellationToken, Task<JsonObject>> Run);

    private Planned Plan(CheckFolder folder, JsonElement check, int index)
    {
        if (check.ValueKind != JsonValueKind.Object) throw SyncException.Bad($"第 {index + 1} 項檢查的格式不對");
        var type = Text(check, "type");
        return type switch
        {
            "command" => PlanCommand(folder, check),
            "http" => PlanHttp(check),
            "page" => PlanPage(folder, check),
            _ => throw SyncException.Bad($"第 {index + 1} 項檢查的 type 要是 command、http 或 page")
        };
    }

    // ---------- 指令 ----------

    private Planned PlanCommand(CheckFolder folder, JsonElement check)
    {
        // 網頁（也就是模型）不能決定要執行什麼：只接受名稱，帶了指令內容就整個拒絕，避免有人以為這樣可行
        foreach (var field in new[] { "command", "args", "cwd", "exe", "shell", "env" })
            if (check.TryGetProperty(field, out _))
                throw SyncException.Bad($"不可以從網頁指定指令內容（{field}）；只能用 name 指定工具端設定好的檢查");
        var name = Text(check, "name");
        if (string.IsNullOrEmpty(name)) throw SyncException.Bad("指令檢查缺少 name");
        if (!folder.AllowRun)
            throw SyncException.Forbidden($"資料夾「{folder.Root.Name}」沒有開放執行指令。要開放請在那台電腦執行：AiLocalSync allow-run {folder.Root.Name}");
        var command = Commands(folder).FirstOrDefault(c => c.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
            ?? throw SyncException.NotFound($"資料夾「{folder.Root.Name}」沒有名稱是「{Safe(name)}」的檢查。可以用的名稱：{AvailableNames(folder)}");

        var cwd = guard.Resolve(folder.Root.Path, command.Cwd, out _);
        if (!Directory.Exists(cwd)) throw SyncException.NotFound($"檢查「{command.Name}」的工作目錄不存在：{command.Cwd}");

        return new Planned("command", command.Name, command.Display, async (remaining, ct) =>
        {
            var result = new JsonObject { ["type"] = "command", ["name"] = command.Name, ["passed"] = false, ["command"] = command.Display };
            var executable = CommandRunner.ResolveExecutable(command.Command, folder.Root.Path);
            if (executable is null)
            {
                result["durationMs"] = 0;
                result["message"] = $"這台電腦找不到「{command.Command}」（不在 PATH 裡，或檔案不存在）";
                return result;
            }
            var timeout = TimeSpan.FromSeconds(Math.Min(command.TimeoutSeconds, Math.Max(1, remaining.TotalSeconds - 1)));
            var run = await CommandRunner.RunAsync(executable, command.Args, cwd, timeout, options.MaxOutputChars, ct);
            if (run.Canceled) throw new OperationCanceledException(ct);
            result["passed"] = run.StartError is null && !run.TimedOut && run.ExitCode == 0;
            result["exitCode"] = run.ExitCode;
            result["timedOut"] = run.TimedOut;
            result["durationMs"] = run.DurationMs;
            result["output"] = Relativize(run.Output, folder.Root.Path);
            result["outputTruncated"] = run.OutputTruncated;
            result["message"] = run.StartError ?? (run.TimedOut ? $"超過 {timeout.TotalSeconds:0} 秒，已經連同子程序一起中止"
                : run.ExitCode == 0 ? "結束代碼 0" : $"結束代碼 {run.ExitCode?.ToString() ?? "不明"}");
            return result;
        });
    }

    // 輸出裡的完整路徑換成相對於資料夾的路徑：和模型自己寫的檔名對得起來，也不把這台電腦的資料夾位置送出去
    private static string Relativize(string output, string rootPath)
    {
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(rootPath));
        return output.Replace(root + Path.DirectorySeparatorChar, "", StringComparison.OrdinalIgnoreCase).Replace(root, ".", StringComparison.OrdinalIgnoreCase);
    }

    private string AvailableNames(CheckFolder folder)
    {
        var names = Commands(folder).Select(c => c.Name).ToList();
        return names.Count == 0 ? "（沒有；請在那台電腦用 AiLocalSync check add 設定）" : string.Join("、", names);
    }

    /// <summary>這個資料夾可以用的指令：使用者自訂的在前，同名時蓋過內建的。</summary>
    public IReadOnlyList<CheckCommand> Commands(CheckFolder folder)
    {
        var list = new List<CheckCommand>();
        foreach (var (name, c) in folder.Checks.OrderBy(p => p.Key, StringComparer.OrdinalIgnoreCase))
        {
            if (!SyncConfig.IsValidCheckName(name) || string.IsNullOrWhiteSpace(c.Command)) continue;
            list.Add(new CheckCommand(name, "custom", c.Command.Trim(), c.Args ?? [], c.Cwd ?? "", ClampTimeout(c.TimeoutSeconds ?? options.DefaultTimeoutSeconds)));
        }
        foreach (var b in DetectBuiltins(folder.Root.Path, guard, ClampTimeout(options.DefaultTimeoutSeconds)))
            if (!list.Any(c => c.Name.Equals(b.Name, StringComparison.OrdinalIgnoreCase))) list.Add(b);
        return list;
    }

    public static int ClampTimeout(int seconds) => Math.Clamp(seconds, 5, 1800);

    /// <summary>
    /// 依資料夾內容偵測的內建檢查，參數固定：有 .sln 或專案檔 → dotnet-build；有測試專案 → dotnet-test；
    /// package.json 有 test script → npm-test。只往下找三層，略過排除清單與符號連結。
    /// </summary>
    public static IReadOnlyList<CheckCommand> DetectBuiltins(string rootPath, PathGuard guard, int timeoutSeconds = 300)
    {
        var found = new List<CheckCommand>();
        var solutions = new List<string>();
        var projects = new List<string>();
        var enumeration = new EnumerationOptions { AttributesToSkip = FileAttributes.Hidden | FileAttributes.System | FileAttributes.ReparsePoint, IgnoreInaccessible = true };
        var queue = new Queue<(string Dir, string Rel, int Depth)>();
        queue.Enqueue((rootPath, "", 0));
        var seen = 0;
        try
        {
            while (queue.Count > 0 && seen < 5000)
            {
                var (dir, rel, depth) = queue.Dequeue();
                foreach (var item in new DirectoryInfo(dir).EnumerateFileSystemInfos("*", enumeration).OrderBy(i => i.Name, StringComparer.OrdinalIgnoreCase))
                {
                    if (++seen >= 5000) break;
                    if (guard.IsHiddenFromListing(item.Name, item is DirectoryInfo)) continue;
                    var itemRel = rel.Length == 0 ? item.Name : rel + "/" + item.Name;
                    if (item is DirectoryInfo) { if (depth < 3) queue.Enqueue((item.FullName, itemRel, depth + 1)); }
                    else if (item.Extension.Equals(".sln", StringComparison.OrdinalIgnoreCase) || item.Extension.Equals(".slnx", StringComparison.OrdinalIgnoreCase)) solutions.Add(itemRel);
                    else if (item.Extension.ToLowerInvariant() is ".csproj" or ".fsproj" or ".vbproj") projects.Add(itemRel);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* 資料夾讀不到就當成沒有 */ }

        // 先淺後深列舉，所以第一個就是最上層的；方案檔優先於專案檔
        var buildTarget = solutions.FirstOrDefault() ?? projects.FirstOrDefault();
        if (buildTarget is not null)
        {
            found.Add(new CheckCommand("dotnet-build", "builtin", "dotnet", ["build", Native(buildTarget), "--nologo"], "", timeoutSeconds));
            var testProject = projects.FirstOrDefault(p => IsTestProject(Path.Combine(rootPath, Native(p))));
            if (testProject is not null)
                found.Add(new CheckCommand("dotnet-test", "builtin", "dotnet", ["test", Native(solutions.FirstOrDefault() ?? testProject), "--nologo"], "", timeoutSeconds));
        }
        if (HasNpmTestScript(Path.Combine(rootPath, "package.json")))
            found.Add(new CheckCommand("npm-test", "builtin", "npm", ["test"], "", timeoutSeconds));
        return found;
    }

    private static string Native(string relative) => relative.Replace('/', Path.DirectorySeparatorChar);

    private static bool IsTestProject(string path)
    {
        try
        {
            var info = new FileInfo(path);
            if (!info.Exists || info.Length > 512 * 1024) return false;
            var text = File.ReadAllText(path);
            return text.Contains("Microsoft.NET.Test.Sdk", StringComparison.OrdinalIgnoreCase)
                || text.Contains("MSTest.Sdk", StringComparison.OrdinalIgnoreCase)
                || text.Replace(" ", "").Contains("<IsTestProject>true", StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { return false; }
    }

    private static bool HasNpmTestScript(string packageJson)
    {
        try
        {
            var info = new FileInfo(packageJson);
            if (!info.Exists || info.Length > 1024 * 1024 || (info.Attributes & FileAttributes.ReparsePoint) != 0) return false;
            using var doc = JsonDocument.Parse(File.ReadAllBytes(packageJson), new JsonDocumentOptions { AllowTrailingCommas = true, CommentHandling = JsonCommentHandling.Skip });
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("scripts", out var scripts) && scripts.ValueKind == JsonValueKind.Object
                && scripts.TryGetProperty("test", out var test) && test.ValueKind == JsonValueKind.String
                && test.GetString() is { } script && !string.IsNullOrWhiteSpace(script)
                // npm init 產生的預設內容：echo "Error: no test specified" && exit 1
                && !script.Contains("no test specified", StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException) { return false; }
    }

    // ---------- 網址 ----------

    private Planned PlanHttp(JsonElement check)
    {
        var uri = ParseAllowedUrl(Text(check, "url"));
        var method = (Text(check, "method") ?? "GET").ToUpperInvariant();
        if (!HttpChecker.Methods.Contains(method)) throw SyncException.Bad("method 只能是 " + string.Join("、", HttpChecker.Methods));

        string? body = null;
        var contentType = Text(check, "contentType") ?? "application/json; charset=utf-8";
        if (check.TryGetProperty("body", out var b) && b.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined))
        {
            body = b.ValueKind == JsonValueKind.String ? b.GetString() : b.GetRawText();
            if (Encoding.UTF8.GetByteCount(body!) > HttpChecker.MaxBodyBytes) throw SyncException.TooLarge($"body 超過 {HttpChecker.MaxBodyBytes / 1024} KB");
        }
        if (contentType.Length > 200 || contentType.Any(char.IsControl)) throw SyncException.Bad("contentType 格式不對");

        var headers = new List<KeyValuePair<string, string>>();
        if (check.TryGetProperty("headers", out var h) && h.ValueKind == JsonValueKind.Object)
            foreach (var p in h.EnumerateObject())
            {
                if (headers.Count >= 20) throw SyncException.Bad("headers 最多 20 個");
                if (p.Value.ValueKind != JsonValueKind.String) throw SyncException.Bad($"標頭 {Safe(p.Name)} 的值要是字串");
                var value = p.Value.GetString()!;
                if (p.Name.Length is 0 or > 100 || !p.Name.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_') || value.Length > 4000 || value.Any(char.IsControl))
                    throw SyncException.Bad($"標頭 {Safe(p.Name)} 的格式不對");
                var lower = p.Name.ToLowerInvariant();
                if (lower is "host" or "content-length" or "transfer-encoding" or "connection" or "upgrade" || lower.StartsWith("proxy-") || lower.Equals(HttpChecker.MarkerHeader, StringComparison.OrdinalIgnoreCase))
                    throw SyncException.Bad($"不可以指定 {p.Name} 標頭");
                if (lower == "content-type") { contentType = value; continue; }
                headers.Add(new(p.Name, value));
            }

        int? expectStatus = null;
        if (check.TryGetProperty("expectStatus", out var es) && es.ValueKind == JsonValueKind.Number)
        {
            if (!es.TryGetInt32(out var code) || code is < 100 or > 599) throw SyncException.Bad("expectStatus 要是 100～599 的整數");
            expectStatus = code;
        }
        var expectContains = Text(check, "expectContains");
        if (expectContains is { Length: > 1000 }) throw SyncException.Bad("expectContains 最長 1000 個字");

        var display = uri.GetLeftPart(UriPartial.Path);
        var spec = new HttpCheckSpec(Text(check, "name") is { Length: > 0 and <= 80 } n ? n : $"{method} {display}", uri, method, body, contentType, headers,
            expectStatus, expectContains, Math.Clamp(Number(check, "timeoutSeconds") ?? 15, 1, 120), Math.Clamp(Number(check, "retrySeconds") ?? 0, 0, 60));
        // 紀錄只留到路徑，不留查詢字串（可能帶 token）
        return new Planned("http", spec.Name, $"{method} {display}", (_, ct) => HttpChecker.RunAsync(spec, hosts, options.MaxOutputChars, ct));
    }

    private Uri ParseAllowedUrl(string? url)
    {
        if (string.IsNullOrWhiteSpace(url)) throw SyncException.Bad("缺少 url");
        if (url.Length > 2000 || !Uri.TryCreate(url, UriKind.Absolute, out var uri) || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps))
            throw SyncException.Bad("url 要是完整的 http:// 或 https:// 網址");
        if (uri.UserInfo.Length > 0) throw SyncException.Bad("url 不可以帶帳號密碼");
        if (!hosts.IsAllowed(uri))
            throw SyncException.Forbidden($"主機 {uri.Authority} 不在允許清單。預設只能連這台電腦自己（localhost、127.0.0.1）；要允許其他主機，請在那台電腦執行：AiLocalSync allow-host {uri.Authority}");
        return uri;
    }

    // ---------- 頁面 ----------

    private Planned PlanPage(CheckFolder folder, JsonElement check)
    {
        var path = Text(check, "path");
        var url = Text(check, "url");
        if (string.IsNullOrEmpty(path) == string.IsNullOrEmpty(url)) throw SyncException.Bad("頁面檢查要指定 path（資料夾裡的 HTML 檔）或 url 其中一個");

        Uri target;
        string display;
        string? rootPath = null;
        if (!string.IsNullOrEmpty(path))
        {
            var full = guard.Resolve(folder.Root.Path, path, out var normalized);
            if (Directory.Exists(full)) throw SyncException.Bad("path 要是 HTML 檔，不是資料夾");
            if (!File.Exists(full)) throw SyncException.NotFound($"找不到檔案：{normalized}");
            if (!PageExtensions.Contains(Path.GetExtension(full), StringComparer.OrdinalIgnoreCase))
                throw SyncException.Unsupported("頁面檢查只能開 .html、.htm、.xhtml、.svg");
            target = new Uri(full);
            display = normalized;
            rootPath = Path.TrimEndingDirectorySeparator(Path.GetFullPath(folder.Root.Path));
        }
        else
        {
            target = ParseAllowedUrl(url);
            display = target.GetLeftPart(UriPartial.Path);
        }

        var browser = PageChecker.FindBrowser(options.BrowserPath)
            ?? throw SyncException.NoBrowser(string.IsNullOrWhiteSpace(options.BrowserPath)
                ? "這台電腦找不到 Microsoft Edge 或 Google Chrome，沒辦法做頁面檢查（可以在設定檔的 browserPath 指定瀏覽器的位置）"
                : $"設定檔 browserPath 指定的瀏覽器不存在：{options.BrowserPath}");
        var spec = new PageCheckSpec(Text(check, "name") is { Length: > 0 and <= 80 } n ? n : "page " + display, target, display, rootPath, Math.Clamp(Number(check, "waitSeconds") ?? 3, 0, 30));
        return new Planned("page", spec.Name, display, (_, ct) => PageChecker.RunAsync(spec, browser, hosts, options.PageAllowInternet, ct));
    }

    private CheckFolder FindFolder(string name) =>
        folders.FirstOrDefault(f => f.Root.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
        ?? throw SyncException.NotFound($"這台電腦沒有開放名稱是「{Safe(name)}」的資料夾");

    private static string Safe(string? s)
    {
        if (string.IsNullOrEmpty(s)) return "";
        var clean = new string(s.Select(c => char.IsControl(c) ? '?' : c).ToArray());
        return clean.Length > 300 ? clean[..300] + "…" : clean;
    }

    private static string? Text(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
    private static int? Number(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) ? n : null;
}
