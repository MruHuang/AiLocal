using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using AiLocalSync;

// 不用測試套件的小型測試：每個 Check 失敗就記下來，最後以結束碼回報（0 = 全部通過）。
Console.OutputEncoding = new UTF8Encoding(false);
var passed = 0;
var failures = new List<string>();
var skippedNotes = new List<string>();

void Check(string name, bool ok)
{
    if (ok) passed++;
    else { failures.Add(name); Console.WriteLine("  失敗：" + name); }
}

string? CodeOf(Action action)
{
    try { action(); return null; }
    catch (SyncException ex) { return ex.Code; }
}

void Rejects(string name, string expected, Action action)
{
    var code = CodeOf(action);
    Check($"{name}（預期 {expected}，實際 {code ?? "沒有被拒絕"}）", code == expected);
}

// ---------- 1. 只看字串的路徑檢查 ----------
Console.WriteLine("路徑字串檢查");
foreach (var ok in new[] { "", ".", "a.txt", "src/app/main.cs", "src\\app\\main.cs", "src/", "資料/報告 2026.md", "a/.gitignore", "file~1.txt", "..hidden", "a/b..c" })
    Check($"接受「{ok}」", CodeOf(() => PathGuard.ParseRelative(ok)) is null);
Check("拆成每一段", PathGuard.ParseRelative("a/b\\c.txt").SequenceEqual(new[] { "a", "b", "c.txt" }));
Check("空字串是資料夾本身", PathGuard.ParseRelative("").Length == 0);

foreach (var bad in new[]
{
    "..", "../x", "a/../b", "a/..", "a\\..\\..\\x", "./a", "a/./b",
    "/etc/passwd", "\\Windows\\win.ini", "\\\\server\\share\\x", "//server/share/x", "\\\\?\\C:\\x", "\\\\.\\PhysicalDrive0",
    "C:\\Windows\\win.ini", "C:/x", "C:x", "c:", "a/b:stream", "file.txt::$DATA",
    "a//b", "a\\\\b", "*.cs", "a/?.txt", "a<b", "a|b", "a\"b",
    "CON", "con", "nul.txt", "a/NUL", "src/COM1", "LPT9.log", "aux.h", "CONIN$", "COM\u00b9",
    "a/b.", "a/b ", "a/ b", "...", "a/.git.", "x/bin "
})
    Rejects($"拒絕「{bad}」", "forbidden", () => PathGuard.ParseRelative(bad));
Rejects("拒絕控制字元", "bad_request", () => PathGuard.ParseRelative("a\u0000b"));
Rejects("拒絕換行", "bad_request", () => PathGuard.ParseRelative("a\nb"));
Rejects("拒絕太長的路徑", "bad_request", () => PathGuard.ParseRelative(new string('a', 2000)));
Check("裝置名稱：nul.tar.gz", PathGuard.IsDeviceName("nul.tar.gz"));
Check("不是裝置名稱：console.txt", !PathGuard.IsDeviceName("console.txt"));
Check("不是裝置名稱：com10", !PathGuard.IsDeviceName("com10"));
Check("機密檔：.env.local", PathGuard.IsSensitiveFile(".env.local"));
Check("機密檔：server.PFX", PathGuard.IsSensitiveFile("server.PFX"));
Check("不是機密檔：environment.ts", !PathGuard.IsSensitiveFile("environment.ts"));

// ---------- 2. 實際檔案系統 ----------
var temp = Path.Combine(Path.GetTempPath(), "ailocalsync-test-" + Guid.NewGuid().ToString("N")[..8]);
var rootDir = Path.Combine(temp, "root");
var readOnlyDir = Path.Combine(temp, "readonly");
var outside = Path.Combine(temp, "outside");
var backups = Path.Combine(temp, "backups");
try
{
    foreach (var d in new[] { "sub", ".git", "node_modules", "bin", "obj", ".vs", "custom-skip", "VeryLongDirectoryName" })
        Directory.CreateDirectory(Path.Combine(rootDir, d));
    Directory.CreateDirectory(readOnlyDir);
    Directory.CreateDirectory(outside);
    File.WriteAllText(Path.Combine(rootDir, "a.txt"), "hello\n");
    File.WriteAllText(Path.Combine(rootDir, "sub", "b.txt"), "第二個檔案\n");
    File.WriteAllText(Path.Combine(rootDir, "crlf.txt"), "line1\r\nline2\r\n");
    File.WriteAllBytes(Path.Combine(rootDir, "bom.cs"), [0xEF, 0xBB, 0xBF, .. Encoding.UTF8.GetBytes("// 註解\r\n")]);
    File.WriteAllBytes(Path.Combine(rootDir, "big5.txt"), [0xA4, 0xA4, 0xA4, 0xE5]); // 「中文」的 Big5
    File.WriteAllBytes(Path.Combine(rootDir, "data.txt"), [1, 2, 0, 3]);              // 副檔名是文字，內容是二進位
    File.WriteAllBytes(Path.Combine(rootDir, "photo.png"), [0x89, 0x50, 0x4E, 0x47]);
    File.WriteAllText(Path.Combine(rootDir, "big.txt"), new string('x', 5000));
    File.WriteAllText(Path.Combine(rootDir, ".git", "config"), "[core]");
    File.WriteAllText(Path.Combine(rootDir, "node_modules", "x.js"), "x");
    File.WriteAllText(Path.Combine(rootDir, "custom-skip", "y.txt"), "y");
    File.WriteAllText(Path.Combine(rootDir, "VeryLongDirectoryName", "z.txt"), "z");
    File.WriteAllText(Path.Combine(rootDir, ".env"), "SECRET=1");
    File.WriteAllText(Path.Combine(rootDir, "cert.pfx"), "x");
    File.WriteAllText(Path.Combine(readOnlyDir, "r.txt"), "唯讀\n");
    File.WriteAllText(Path.Combine(outside, "secret.txt"), "外面的機密");

    var junction = Path.Combine(rootDir, "jlink");
    var hasJunction = Cmd($"mklink /J \"{junction}\" \"{outside}\"") && Directory.Exists(junction);
    var fileLink = Path.Combine(rootDir, "slink.txt");
    var hasFileLink = false;
    try { File.CreateSymbolicLink(fileLink, Path.Combine(outside, "secret.txt")); hasFileLink = true; }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    var dirLink = Path.Combine(rootDir, "dlink");
    var hasDirLink = false;
    try { Directory.CreateSymbolicLink(dirLink, outside); hasDirLink = true; }
    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }

    var guard = new PathGuard(["custom-skip"]);
    var logLines = new List<string>();
    var limits = new SyncLimits { MaxFileBytes = 4096, MaxListEntries = 100 };
    var roots = new[] { new SyncRoot("proj", rootDir, true), new SyncRoot("ro", readOnlyDir, false) };
    var service = new FileService(roots, limits, guard, logLines.Add, backups);

    Console.WriteLine("路徑解析（檔案系統）");
    Check("解析既有檔案", guard.Resolve(rootDir, "sub/b.txt", out var norm) == Path.Combine(rootDir, "sub", "b.txt") && norm == "sub/b.txt");
    Check("大小寫不同也可以", CodeOf(() => guard.Resolve(rootDir, "SUB\\B.TXT", out _)) is null);
    Check("還不存在的路徑（寫新檔）", guard.Resolve(rootDir, "new/dir/file.txt", out _) == Path.Combine(rootDir, "new", "dir", "file.txt"));
    Check("空路徑是資料夾本身", guard.Resolve(rootDir, "", out _) == rootDir);
    foreach (var p in new[] { ".git/config", ".GIT/config", ".git", "node_modules/x.js", "bin/x", "obj", ".vs/a", "custom-skip/y.txt", "sub/.git/hooks/pre-commit", ".env", ".env.local", "cert.pfx", "sub/id_rsa" })
        Rejects($"排除「{p}」", "forbidden", () => guard.Resolve(rootDir, p, out _));
    Rejects("檔案當成資料夾", "bad_request", () => guard.Resolve(rootDir, "a.txt/x", out _));
    Rejects("資料夾不存在", "not_found", () => guard.Resolve(Path.Combine(temp, "nope"), "a.txt", out _));

    if (hasJunction)
    {
        Rejects("junction 本身", "forbidden", () => guard.Resolve(rootDir, "jlink", out _));
        Rejects("經過 junction 讀外面的檔案", "forbidden", () => guard.Resolve(rootDir, "jlink/secret.txt", out _));
        Rejects("經過 junction 寫新檔", "forbidden", () => guard.Resolve(rootDir, "jlink/new.txt", out _));
    }
    else skippedNotes.Add("這台電腦建不出 junction，沒有測 junction");
    if (hasFileLink) Rejects("檔案符號連結", "forbidden", () => guard.Resolve(rootDir, "slink.txt", out _));
    else skippedNotes.Add("沒有建立符號連結的權限（需要開發人員模式或系統管理員），沒有測檔案符號連結");
    if (hasDirLink) Rejects("經過資料夾符號連結", "forbidden", () => guard.Resolve(rootDir, "dlink/secret.txt", out _));
    else skippedNotes.Add("沒有建立符號連結的權限，沒有測資料夾符號連結");

    var shortName = ShortName(Path.Combine(rootDir, "VeryLongDirectoryName"));
    if (shortName is not null && !shortName.Equals("VeryLongDirectoryName", StringComparison.OrdinalIgnoreCase))
        Rejects($"短檔名「{shortName}」", "forbidden", () => guard.Resolve(rootDir, shortName + "/z.txt", out _));
    else skippedNotes.Add("這個磁碟沒有啟用 8.3 短檔名，沒有測短檔名");

    Console.WriteLine("列出資料夾");
    var listed = service.List("proj", "", false, null);
    var names = listed["entries"]!.AsArray().Select(e => e!["name"]!.GetValue<string>()).ToList();
    Check("列出一般檔案與資料夾", names.Contains("a.txt") && names.Contains("sub") && names.Contains("big5.txt"));
    foreach (var hidden in new[] { ".git", "node_modules", "bin", "obj", ".vs", "custom-skip", ".env", "cert.pfx", "photo.png", "jlink", "slink.txt", "dlink" })
        Check($"不列出「{hidden}」", !names.Contains(hidden));
    Check("資料夾排在前面", listed["entries"]![0]!["type"]!.GetValue<string>() == "dir");
    Check("回報略過的數量", listed["skipped"]!.GetValue<int>() >= 9);
    var deep = service.List("proj", "", true, null)["entries"]!.AsArray().Select(e => e!["path"]!.GetValue<string>()).ToList();
    Check("遞迴列出子資料夾", deep.Contains("sub/b.txt") && !deep.Any(p => p.StartsWith(".git/") || p.StartsWith("jlink/") || p.StartsWith("node_modules/")));
    var limited = service.List("proj", "", true, 2);
    Check("數量上限與 truncated", limited["entries"]!.AsArray().Count == 2 && limited["truncated"]!.GetValue<bool>());
    Check("子資料夾的路徑相對於資料夾根目錄", service.List("proj", "sub", false, null)["entries"]![0]!["path"]!.GetValue<string>() == "sub/b.txt");
    Rejects("列出排除的資料夾", "forbidden", () => service.List("proj", ".git", false, null));
    Rejects("列出上層", "forbidden", () => service.List("proj", "..", false, null));
    Rejects("列出不存在的資料夾", "not_found", () => service.List("proj", "nope", false, null));
    Rejects("沒有開放的名稱", "not_found", () => service.List("other", "", false, null));
    if (hasJunction) Rejects("列出 junction", "forbidden", () => service.List("proj", "jlink", false, null));

    Console.WriteLine("讀檔");
    var read = service.Read("proj", "a.txt");
    Check("讀到內容", read["content"]!.GetValue<string>() == "hello\n" && read["encoding"]!.GetValue<string>() == "utf-8");
    Check("sha256 是原始位元組的雜湊", read["sha256"]!.GetValue<string>() == FileService.Sha256(File.ReadAllBytes(Path.Combine(rootDir, "a.txt"))));
    var bom = service.Read("proj", "bom.cs");
    Check("BOM 不算在內容裡", bom["content"]!.GetValue<string>() == "// 註解\r\n" && bom["encoding"]!.GetValue<string>() == "utf-8-bom");
    Rejects("超過大小上限", "too_large", () => service.Read("proj", "big.txt"));
    Rejects("二進位副檔名", "unsupported", () => service.Read("proj", "photo.png"));
    Rejects("內容是二進位", "unsupported", () => service.Read("proj", "data.txt"));
    Rejects("不是 UTF-8", "unsupported", () => service.Read("proj", "big5.txt"));
    Rejects("讀資料夾", "bad_request", () => service.Read("proj", "sub"));
    Rejects("讀不存在的檔案", "not_found", () => service.Read("proj", "nope.txt"));
    Rejects("讀 .env", "forbidden", () => service.Read("proj", ".env"));
    Rejects("讀 .git/config", "forbidden", () => service.Read("proj", ".git/config"));
    Rejects("讀上層", "forbidden", () => service.Read("proj", "../outside/secret.txt"));
    Rejects("讀絕對路徑", "forbidden", () => service.Read("proj", Path.Combine(outside, "secret.txt")));
    if (hasJunction) Rejects("經 junction 讀檔", "forbidden", () => service.Read("proj", "jlink/secret.txt"));
    if (hasFileLink) Rejects("讀符號連結", "forbidden", () => service.Read("proj", "slink.txt"));
    Check("唯讀資料夾可以讀", service.Read("ro", "r.txt")["writable"]!.GetValue<bool>() == false);

    Console.WriteLine("寫檔");
    Rejects("唯讀資料夾不能寫", "forbidden", () => service.Write("ro", "r.txt", "x", null, false, null));
    Rejects("唯讀資料夾不能建新檔", "forbidden", () => service.Write("ro", "new.txt", "x", null, false, null));
    Check("唯讀資料夾的檔案沒被動到", File.ReadAllText(Path.Combine(readOnlyDir, "r.txt")) == "唯讀\n" && !File.Exists(Path.Combine(readOnlyDir, "new.txt")));

    var created = service.Write("proj", "new/dir/file.txt", "新內容\n", null, false, null);
    Check("建立新檔（連同資料夾）", created["created"]!.GetValue<bool>() && File.ReadAllText(Path.Combine(rootDir, "new", "dir", "file.txt")) == "新內容\n");
    Check("新檔是沒有 BOM 的 UTF-8", File.ReadAllBytes(Path.Combine(rootDir, "new", "dir", "file.txt"))[0] != 0xEF);

    var sha = read["sha256"]!.GetValue<string>();
    Rejects("baseSha256 不符", "conflict", () => service.Write("proj", "a.txt", "x", new string('0', 64), false, null));
    Check("衝突時沒有寫入", File.ReadAllText(Path.Combine(rootDir, "a.txt")) == "hello\n");
    var updated = service.Write("proj", "a.txt", "changed\n", sha, false, null);
    Check("baseSha256 相符就覆寫", File.ReadAllText(Path.Combine(rootDir, "a.txt")) == "changed\n" && updated["previousSha256"]!.GetValue<string>() == sha && !updated["created"]!.GetValue<bool>());
    Check("覆寫前有備份", updated["backedUp"]!.GetValue<bool>() && Directory.GetFiles(backups).Any(f => File.ReadAllText(f) == "hello\n"));
    Check("寫入有留紀錄", logLines.Any(l => l.StartsWith("寫入 proj:a.txt") && l.Contains("備份")));
    Rejects("createOnly 遇到既有檔案", "conflict", () => service.Write("proj", "a.txt", "x", null, true, null));
    Rejects("baseSha256 但檔案不存在", "conflict", () => service.Write("proj", "gone.txt", "x", sha, false, null));
    Rejects("內容超過上限", "too_large", () => service.Write("proj", "huge.txt", new string('x', 5000), null, false, null));
    Check("超過上限時沒有建立檔案", !File.Exists(Path.Combine(rootDir, "huge.txt")));

    service.Write("proj", "crlf.txt", "one\ntwo\n", null, false, null);
    Check("原檔是 CRLF 時維持 CRLF", File.ReadAllText(Path.Combine(rootDir, "crlf.txt")) == "one\r\ntwo\r\n");
    service.Write("proj", "crlf.txt", "one\ntwo\n", null, false, "asis");
    Check("eol=asis 照原樣寫", File.ReadAllText(Path.Combine(rootDir, "crlf.txt")) == "one\ntwo\n");
    service.Write("proj", "bom.cs", "// 改過\r\n", null, false, null);
    Check("原檔有 BOM 時保留 BOM", File.ReadAllBytes(Path.Combine(rootDir, "bom.cs")).Take(3).SequenceEqual(new byte[] { 0xEF, 0xBB, 0xBF }));

    foreach (var p in new[] { "../escape.txt", "..\\outside\\secret.txt", Path.Combine(outside, "abs.txt"), ".git/hooks/pre-commit", "sub/.git/config", "node_modules/evil.js", ".env", "a.txt:ads", "NUL", "sub/con.txt", "trailing.", "\\\\localhost\\c$\\x.txt" })
        Rejects($"不能寫到「{p}」", "forbidden", () => service.Write("proj", p, "x", null, false, null));
    Check("外面沒有多出檔案", Directory.GetFiles(outside).Length == 1 && File.ReadAllText(Path.Combine(outside, "secret.txt")) == "外面的機密" && !File.Exists(Path.Combine(temp, "escape.txt")));
    Check(".git 沒被動到", !Directory.Exists(Path.Combine(rootDir, ".git", "hooks")));
    if (hasJunction)
    {
        Rejects("經 junction 寫到外面", "forbidden", () => service.Write("proj", "jlink/new.txt", "x", null, false, null));
        Rejects("經 junction 覆寫外面的檔案", "forbidden", () => service.Write("proj", "jlink/secret.txt", "x", null, false, null));
    }
    if (hasFileLink) Rejects("覆寫符號連結", "forbidden", () => service.Write("proj", "slink.txt", "x", null, false, null));
    Check("外面的檔案仍然沒變", Directory.GetFiles(outside).Length == 1 && File.ReadAllText(Path.Combine(outside, "secret.txt")) == "外面的機密");
    Rejects("不能寫二進位副檔名", "unsupported", () => service.Write("proj", "tool.exe", "x", null, false, null));
    Rejects("不能覆寫不是 UTF-8 的檔案", "unsupported", () => service.Write("proj", "big5.txt", "x", null, false, null));
    Rejects("不能覆寫超過上限的檔案", "too_large", () => service.Write("proj", "big.txt", "x", null, false, null));
    Rejects("不能把資料夾當檔案寫", "bad_request", () => service.Write("proj", "sub", "x", null, false, null));
    Rejects("缺少路徑", "bad_request", () => service.Write("proj", "", "x", null, false, null));
    Check("沒有留下暫存檔", !Directory.EnumerateFiles(rootDir, "*.tmp", SearchOption.AllDirectories).Any());

    Console.WriteLine("請求分派");
    JsonObject Send(object request) => service.Dispatch(JsonSerializer.SerializeToElement(request));
    var okReply = Send(new { id = "1", op = "read", root = "proj", path = "sub/b.txt" });
    Check("成功的回應格式", okReply["id"]!.GetValue<string>() == "1" && okReply["ok"]!.GetValue<bool>() && okReply["result"]!["content"]!.GetValue<string>() == "第二個檔案\n");
    var denied = Send(new { id = "2", op = "read", root = "proj", path = "..\\..\\x" });
    Check("被拒絕的回應格式", !denied["ok"]!.GetValue<bool>() && denied["code"]!.GetValue<string>() == "forbidden" && denied["error"] is not null);
    Check("不支援的操作", Send(new { id = "3", op = "delete", root = "proj", path = "a.txt" })["code"]!.GetValue<string>() == "bad_request");
    Check("path 不是字串時當成資料夾本身而不是出錯", Send(new { id = "4", op = "read", root = "proj", path = 5 })["code"]!.GetValue<string>() == "bad_request");
    Check("缺少欄位不會丟例外", Send(new { })["ok"]!.GetValue<bool>() == false && Send("text")["ok"]!.GetValue<bool>() == false);
    Check("被拒絕的請求也有紀錄", logLines.Any(l => l.Contains("被拒絕或失敗（forbidden）")));

    Console.WriteLine("設定");
    Check("資料夾名稱", SyncConfig.IsValidFolderName("my-proj 1") && SyncConfig.IsValidFolderName("專案") && !SyncConfig.IsValidFolderName("a/b") && !SyncConfig.IsValidFolderName("..") && !SyncConfig.IsValidFolderName("") && !SyncConfig.IsValidFolderName("a:b"));
    Check("不可以開放整個磁碟", Throws<ArgumentException>(() => SyncConfig.NormalizeFolderPath(Path.GetPathRoot(temp)!)));
    Check("不可以開放整個使用者資料夾", Throws<ArgumentException>(() => SyncConfig.NormalizeFolderPath(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile))));
    Check("連線網址 http → ws", AgentClient.AgentUri("http://example.test:8686/").ToString() == "ws://example.test:8686/gateway/sync/agent");
    Check("連線網址 https → wss", AgentClient.AgentUri("https://example.test").ToString() == "wss://example.test/gateway/sync/agent");
    Check("拒絕不是 http 的網址", Throws<ArgumentException>(() => AgentClient.AgentUri("ftp://example.test")));
    if (OperatingSystem.IsWindows() && string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AILOCAL_API_KEY")))
    {
        var configPath = Path.Combine(temp, "cfg", "config.json");
        var config = SyncConfig.Load(configPath);
        config.Server = "http://example.test:8686";
        config.SetApiKey("test-key-123");
        config.Save();
        var saved = File.ReadAllText(configPath);
        Check("設定檔裡沒有明碼的 Key", !saved.Contains("test-key-123") && saved.Contains("apiKeyProtected"));
        Check("Key 解得回來", SyncConfig.Load(configPath).GetApiKey() == "test-key-123");
    }
}
finally
{
    // junction 與符號連結要先移除，避免遞迴刪除時刪到外面
    foreach (var link in new[] { "jlink", "dlink" })
        try { var p = Path.Combine(rootDir, link); if (Directory.Exists(p)) Directory.Delete(p, false); } catch { }
    try { File.Delete(Path.Combine(rootDir, "slink.txt")); } catch { }
    try { Directory.Delete(temp, true); } catch { }
}

Console.WriteLine();
foreach (var note in skippedNotes) Console.WriteLine("略過：" + note);
Console.WriteLine($"通過 {passed}，失敗 {failures.Count}");
return failures.Count == 0 ? 0 : 1;

static bool Throws<T>(Action action) where T : Exception
{
    try { action(); return false; }
    catch (T) { return true; }
}

static bool Cmd(string command)
{
    if (!OperatingSystem.IsWindows()) return false;
    try
    {
        using var p = Process.Start(new ProcessStartInfo("cmd.exe", "/c " + command) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true })!;
        p.WaitForExit(10000);
        return p.ExitCode == 0;
    }
    catch { return false; }
}

static string? ShortName(string path)
{
    if (!OperatingSystem.IsWindows()) return null;
    var sb = new StringBuilder(1024);
    var n = Native.GetShortPathName(path, sb, sb.Capacity);
    return n > 0 && n < sb.Capacity ? Path.GetFileName(sb.ToString()) : null;
}

static class Native
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern int GetShortPathName(string longPath, StringBuilder shortPath, int size);
}
