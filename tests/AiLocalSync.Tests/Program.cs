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

// 引導流程（按兩下執行）用到的小工具，以及網頁附在下載檔後面的設定
{
    Check("拖曳的路徑去掉引號", Guided.CleanPath("  \"C:\\My Proj\"  ") == "C:\\My Proj");
    Check("名稱取資料夾名稱", Guided.SuggestName(@"C:\Work\My App", []) == "My App");
    Check("名稱重複時加序號", Guided.SuggestName(@"C:\Work\app\", ["app", "APP-2"]) == "app-3");
    Check("特殊字元換掉後是合法名稱", SyncConfig.IsValidFolderName(Guided.SuggestName(@"C:\Work\a+b(c)!", [])));
    Check("磁碟根目錄也給得出名稱", SyncConfig.IsValidFolderName(Guided.SuggestName(@"D:\", [])));

    var exeFile = Path.Combine(Path.GetTempPath(), "ailocalsync-embed-" + Guid.NewGuid().ToString("N") + ".bin");
    try
    {
        var body = new byte[20000];
        new Random(1).NextBytes(body);
        File.WriteAllBytes(exeFile, body);
        Check("沒有附加設定時是 null", EmbeddedSetup.Read(exeFile, out _) is null);
        var json = "{\"server\":\"http://192.168.1.20:8686\",\"apiKey\":\"sk-local-test\",\"name\":\"\"}";
        File.AppendAllText(exeFile, "\n" + EmbeddedSetup.Marker + Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes(json)) + EmbeddedSetup.End + "\n", System.Text.Encoding.ASCII);
        var embedded = EmbeddedSetup.Read(exeFile, out var payloadAt);
        Check("讀到附加的伺服器與 Key", embedded is { Server: "http://192.168.1.20:8686", ApiKey: "sk-local-test", DeviceName: "" });
        Check("附加內容從原本的檔案結尾開始", payloadAt == body.Length);
        File.WriteAllBytes(exeFile, body);
        File.AppendAllText(exeFile, "\n" + EmbeddedSetup.Marker + "不是base64" + EmbeddedSetup.End, System.Text.Encoding.UTF8);
        Check("格式不對的附加內容被忽略", EmbeddedSetup.Read(exeFile, out _) is null);
        File.WriteAllBytes(exeFile, body);
        File.AppendAllText(exeFile, EmbeddedSetup.Marker + Convert.ToBase64String(System.Text.Encoding.UTF8.GetBytes("{\"apiKey\":\"x\"}")) + EmbeddedSetup.End, System.Text.Encoding.ASCII);
        Check("沒有伺服器位址的附加內容被忽略", EmbeddedSetup.Read(exeFile, out _) is null);
    }
    finally
    {
        File.Delete(exeFile);
    }
}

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

// ---------- 3. 檢查功能（指令、網址、頁面） ----------
var checkTemp = Path.Combine(Path.GetTempPath(), "ailocalsync-check-" + Guid.NewGuid().ToString("N")[..8]);
try
{
    Console.WriteLine("允許的主機");
    var policy = new HostPolicy(["dev.example.test", "192.168.1.20:5000", "bad/entry", "http://x"]);
    foreach (var ok in new[] { "http://localhost/", "http://LOCALHOST:5000/x", "https://127.0.0.1:8443/", "http://127.8.9.1/", "http://[::1]:3000/", "http://localhost./", "http://dev.example.test:8080/", "http://192.168.1.20:5000/a" })
        Check($"允許 {ok}", policy.IsAllowed(new Uri(ok)));
    foreach (var bad in new[] { "http://192.168.1.20/", "http://192.168.1.20:5001/", "http://192.168.1.1/", "http://example.com/", "http://localhost.example.com/", "http://127.0.0.1.example.com/", "http://sub.dev.example.test/", "ftp://localhost/", "file:///C:/Windows/win.ini", "http://169.254.169.254/latest/meta-data/", "http://localhost@192.168.1.1/" })
        Check($"不允許 {bad}", !policy.IsAllowed(new Uri(bad)));
    Check("十進位寫法的 127.0.0.1 仍然是本機", policy.IsAllowed(new Uri("http://2130706433/")));
    Check("十進位寫法的內網位址不允許", !policy.IsAllowed(new Uri("http://3232235777/")));
    Check("允許清單格式", HostPolicy.TryParseEntry("Dev.Example.test:8080", out var entryHost, out var entryPort) && entryHost == "dev.example.test" && entryPort == 8080
        && HostPolicy.TryParseEntry("10.0.0.5", out _, out var noPort) && noPort is null
        && !HostPolicy.TryParseEntry("http://a", out _, out _) && !HostPolicy.TryParseEntry("a/b", out _, out _) && !HostPolicy.TryParseEntry("*", out _, out _) && !HostPolicy.TryParseEntry("a:99999", out _, out _) && !HostPolicy.TryParseEntry("", out _, out _));
    foreach (var ip in new[] { "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.0.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "::1", "fe80::1", "fc00::1", "fd12::1", "::ffff:192.168.1.1", "::" })
        Check($"內部位址 {ip}", !HostPolicy.IsPublicAddress(System.Net.IPAddress.Parse(ip)));
    foreach (var ip in new[] { "8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700::1111" })
        Check($"公開位址 {ip}", HostPolicy.IsPublicAddress(System.Net.IPAddress.Parse(ip)));

    Console.WriteLine("輸出截斷與指令解析");
    var longText = string.Concat(Enumerable.Range(1, 2000).Select(i => $"line{i}\n"));
    var cut = CommandRunner.KeepEnds(longText, 1000);
    Check("太長時保留開頭與結尾", cut.StartsWith("line1\n") && cut.EndsWith("line2000\n") && cut.Contains("中間省略") && cut.Length < 1100);
    Check("不長就原樣", CommandRunner.KeepEnds("short", 1000) == "short");
    var tailBuffer = new TailBuffer(4000);
    for (var i = 0; i < 5000; i++) tailBuffer.Append(Encoding.UTF8.GetBytes($"row{i}\n"));
    var kept = Encoding.UTF8.GetString(tailBuffer.ToArray());
    Check("輸出暫存只留頭尾", tailBuffer.Dropped && kept.StartsWith("row0\n") && kept.EndsWith("row4999\n") && kept.Length < 4200);
    Check("UTF-8 輸出解碼", CommandRunner.Decode(Encoding.UTF8.GetBytes("錯誤 CS1002")) == "錯誤 CS1002");
    Check("批次檔參數", CommandRunner.IsSafeBatchArgument("--configuration") && !CommandRunner.IsSafeBatchArgument("a&calc") && !CommandRunner.IsSafeBatchArgument("%PATH%") && !CommandRunner.IsSafeBatchArgument("a\"b"));
    Check("檢查名稱", SyncConfig.IsValidCheckName("build") && SyncConfig.IsValidCheckName("dotnet-test") && !SyncConfig.IsValidCheckName("a b") && !SyncConfig.IsValidCheckName("-x") && !SyncConfig.IsValidCheckName("測試") && !SyncConfig.IsValidCheckName(""));

    var proj = Path.Combine(checkTemp, "proj");
    var plain = Path.Combine(checkTemp, "plain");
    Directory.CreateDirectory(Path.Combine(proj, "App"));
    Directory.CreateDirectory(Path.Combine(proj, "Tests"));
    Directory.CreateDirectory(Path.Combine(proj, "scripts"));
    Directory.CreateDirectory(Path.Combine(proj, "node_modules", "pkg"));
    Directory.CreateDirectory(plain);
    File.WriteAllText(Path.Combine(proj, "App.sln"), "");
    File.WriteAllText(Path.Combine(proj, "App", "App.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\" />");
    File.WriteAllText(Path.Combine(proj, "Tests", "Tests.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" Version=\"17.0.0\" /></ItemGroup></Project>");
    File.WriteAllText(Path.Combine(proj, "node_modules", "pkg", "Evil.csproj"), "<Project />");
    File.WriteAllText(Path.Combine(proj, "package.json"), "{ \"scripts\": { \"test\": \"node test.js\" } }");
    File.WriteAllText(Path.Combine(plain, "package.json"), "{ \"scripts\": { \"test\": \"echo \\\"Error: no test specified\\\" && exit 1\" } }");
    File.WriteAllText(Path.Combine(proj, "dotnet.cmd"), "@echo HIJACKED\r\n");
    File.WriteAllText(Path.Combine(proj, "scripts", "say.cmd"), "@echo off\r\necho said %1\r\nexit /b 0\r\n");
    Directory.CreateDirectory(Path.Combine(proj, "my scripts"));
    File.Copy(Path.Combine(proj, "scripts", "say.cmd"), Path.Combine(proj, "my scripts", "say it.cmd"));

    var checkGuard = new PathGuard();
    var builtins = CheckService.DetectBuiltins(proj, checkGuard);
    Check("偵測到 dotnet-build（用方案檔）", builtins.Any(b => b.Name == "dotnet-build" && b.Command == "dotnet" && b.Args.SequenceEqual(new[] { "build", "App.sln", "--nologo" })));
    Check("偵測到 dotnet-test", builtins.Any(b => b.Name == "dotnet-test" && b.Args.SequenceEqual(new[] { "test", "App.sln", "--nologo" })));
    Check("偵測到 npm-test", builtins.Any(b => b.Name == "npm-test" && b.Command == "npm" && b.Args.SequenceEqual(new[] { "test" })));
    Check("沒有專案就沒有內建檢查（npm init 的預設 test 不算）", CheckService.DetectBuiltins(plain, checkGuard).Count == 0);
    File.Delete(Path.Combine(proj, "App.sln"));
    var noSln = CheckService.DetectBuiltins(proj, checkGuard);
    Check("沒有方案檔時用專案檔，而且不會找到 node_modules 裡的", noSln.First(b => b.Name == "dotnet-build").Args[1] == Path.Combine("App", "App.csproj") && noSln.First(b => b.Name == "dotnet-test").Args[1] == Path.Combine("Tests", "Tests.csproj"));

    if (OperatingSystem.IsWindows())
    {
        var cmdExe = Path.Combine(Environment.SystemDirectory, "cmd.exe");
        Check("從 PATH 找執行檔", CommandRunner.ResolveExecutable("cmd", proj)?.Equals(cmdExe, StringComparison.OrdinalIgnoreCase) == true);
        Check("只有名稱時不找資料夾裡的同名檔案", CommandRunner.ResolveExecutable("dotnet", proj, Environment.SystemDirectory) is null);
        Check("PATH 裡的相對路徑不算", CommandRunner.ResolveExecutable("dotnet", proj, ".") is null);
        Check("資料夾裡的腳本要寫出相對路徑", CommandRunner.ResolveExecutable("scripts\\say", proj) == Path.Combine(proj, "scripts", "say.cmd"));
        Check("相對路徑不能跑到資料夾外面", CommandRunner.ResolveExecutable("..\\plain\\x.cmd", proj) is null);
        Check("不接受引號或萬用字元", CommandRunner.ResolveExecutable("cm\"d", proj) is null && CommandRunner.ResolveExecutable("c*d", proj) is null);

        var checkLog = new List<string>();
        void AddLog(string line) { lock (checkLog) checkLog.Add(line); }
        var customChecks = new Dictionary<string, CheckCommandConfig>
        {
            ["ok"] = new() { Command = "cmd", Args = ["/d", "/c", "echo hello from check"] },
            ["fail"] = new() { Command = "cmd", Args = ["/d", "/c", "echo before & echo boom 1>&2 & exit 3"] },
            ["slow"] = new() { Command = "cmd", Args = ["/d", "/c", "ping -n 60 127.0.0.1"], TimeoutSeconds = 5 },
            ["noisy"] = new() { Command = "cmd", Args = ["/d", "/c", "for /L %i in (1,1,3000) do @echo noisy-line-%i"] },
            ["script"] = new() { Command = "scripts\\say.cmd", Args = ["two words"] },
            ["spaced"] = new() { Command = "my scripts\\say it.cmd", Args = ["plain", "ignored"] },
            ["unsafe"] = new() { Command = "scripts\\say.cmd", Args = ["a&echo INJECTED"] },
            ["where"] = new() { Command = "cmd", Args = ["/d", "/c", "cd"], Cwd = "App" },
            ["escape"] = new() { Command = "cmd", Args = ["/d", "/c", "cd"], Cwd = "..\\plain" },
            ["missing"] = new() { Command = "no-such-program-xyz" },
        };
        var checkFolders = new[]
        {
            new CheckFolder(new SyncRoot("proj", proj, true), true, customChecks),
            new CheckFolder(new SyncRoot("locked", plain, true), false, customChecks)
        };
        var checkService = new CheckService(checkFolders, checkGuard, new HostPolicy(), new CheckOptions { MaxOutputChars = 2000, DefaultTimeoutSeconds = 30 }, AddLog);
        async Task<JsonObject> RunChecks(string root, params object[] checks) =>
            await checkService.DispatchAsync(JsonSerializer.SerializeToElement(new { id = "c", op = "check", root, checks }), CancellationToken.None);
        JsonNode First(JsonObject reply) => reply["result"]!["results"]![0]!;

        Console.WriteLine("指令檢查");
        var r = await RunChecks("locked", new { type = "command", name = "ok" });
        Check("沒有 allow-run 的資料夾被拒絕", r["ok"]!.GetValue<bool>() == false && r["code"]!.GetValue<string>() == "forbidden" && r["error"]!.GetValue<string>().Contains("allow-run"));
        r = await RunChecks("proj", new { type = "command", name = "nope" });
        Check("不存在的檢查名稱被拒絕", r["code"]?.GetValue<string>() == "not_found" && r["error"]!.GetValue<string>().Contains("ok"));
        r = await RunChecks("proj", new { type = "command", name = "ok", command = "calc.exe" });
        Check("網頁帶指令內容被拒絕", r["code"]?.GetValue<string>() == "bad_request");
        r = await RunChecks("proj", new { type = "command", name = "ok", args = new[] { "/c", "calc" } });
        Check("網頁帶參數被拒絕", r["code"]?.GetValue<string>() == "bad_request");
        r = await RunChecks("proj", new { type = "shell", name = "ok" });
        Check("不認得的檢查種類被拒絕", r["code"]?.GetValue<string>() == "bad_request");
        r = await RunChecks("proj", new { type = "command", name = "ok" }, new { type = "command", name = "nope" });
        Check("有一項不合格就整個不執行", r["code"]?.GetValue<string>() == "not_found" && !checkLog.Any(l => l.Contains("command:ok")));
        r = await RunChecks("nowhere", new { type = "command", name = "ok" });
        Check("沒有開放的資料夾", r["code"]?.GetValue<string>() == "not_found");
        r = await RunChecks("proj", new { type = "command", name = "escape" });
        Check("工作目錄不能在資料夾外面", r["code"]?.GetValue<string>() == "forbidden");
        r = await RunChecks("proj", Enumerable.Range(0, 11).Select(_ => (object)new { type = "command", name = "ok" }).ToArray());
        Check("一次太多項被拒絕", r["code"]?.GetValue<string>() == "bad_request");

        r = await RunChecks("proj", new { type = "command", name = "ok" });
        Check("成功的指令", r["ok"]!.GetValue<bool>() && r["result"]!["passed"]!.GetValue<bool>() && First(r)["exitCode"]!.GetValue<int>() == 0 && First(r)["output"]!.GetValue<string>().Contains("hello from check") && First(r)["command"]!.GetValue<string>().StartsWith("cmd "));
        r = await RunChecks("proj", new { type = "command", name = "OK" });
        Check("名稱不分大小寫", r["ok"]!.GetValue<bool>() && First(r)["name"]!.GetValue<string>() == "ok");
        r = await RunChecks("proj", new { type = "command", name = "fail" });
        Check("失敗的指令回報結束代碼與輸出", r["ok"]!.GetValue<bool>() && !r["result"]!["passed"]!.GetValue<bool>() && First(r)["exitCode"]!.GetValue<int>() == 3 && First(r)["output"]!.GetValue<string>().Contains("before") && First(r)["output"]!.GetValue<string>().Contains("boom"));
        r = await RunChecks("proj", new { type = "command", name = "where" });
        Check("工作目錄是設定的子資料夾", First(r)["output"]!.GetValue<string>().Trim() == "App");
        r = await RunChecks("proj", new { type = "command", name = "script" });
        Check("資料夾裡的批次檔", First(r)["passed"]!.GetValue<bool>() && First(r)["output"]!.GetValue<string>().Contains("said \"two words\""));
        r = await RunChecks("proj", new { type = "command", name = "spaced" });
        Check("路徑有空白的批次檔", First(r)["passed"]!.GetValue<bool>() && First(r)["output"]!.GetValue<string>().Contains("said \"plain\""));
        r = await RunChecks("proj", new { type = "command", name = "unsafe" });
        Check("批次檔的危險參數不會執行", !First(r)["passed"]!.GetValue<bool>() && !(First(r)["output"]?.GetValue<string>() ?? "").Contains("INJECTED") && First(r)["message"]!.GetValue<string>().Contains("批次檔"));
        r = await RunChecks("proj", new { type = "command", name = "missing" });
        Check("找不到執行檔", !First(r)["passed"]!.GetValue<bool>() && First(r)["message"]!.GetValue<string>().Contains("找不到"));
        r = await RunChecks("proj", new { type = "command", name = "dotnet-build" });
        Check("內建檢查不會執行資料夾裡同名的 dotnet.cmd", !(First(r)["output"]?.GetValue<string>() ?? "").Contains("HIJACKED"));
        r = await RunChecks("proj", new { type = "command", name = "noisy" });
        var noisy = First(r)["output"]!.GetValue<string>();
        Check("輸出太長時截斷並保留結尾", First(r)["outputTruncated"]!.GetValue<bool>() && noisy.Contains("noisy-line-3000") && noisy.Contains("noisy-line-1\n") && noisy.Contains("省略") && noisy.Length < 2200);
        r = await RunChecks("proj", new { type = "command", name = "fail" }, new { type = "command", name = "ok" });
        Check("前面失敗後面就不執行", r["result"]!["results"]!.AsArray().Count == 2 && r["result"]!["results"]![1]!["skipped"]!.GetValue<bool>());
        r = await checkService.DispatchAsync(JsonSerializer.SerializeToElement(new { id = "c", op = "check", root = "proj", stopOnFailure = false, checks = new object[] { new { type = "command", name = "fail" }, new { type = "command", name = "ok" } } }), CancellationToken.None);
        Check("stopOnFailure=false 會繼續", r["result"]!["results"]![1]!["passed"]!.GetValue<bool>() && !r["result"]!["passed"]!.GetValue<bool>());

        var pingBefore = Process.GetProcessesByName("PING").Select(p => p.Id).ToHashSet();
        var slowWatch = Stopwatch.StartNew();
        var slowTask = RunChecks("proj", new { type = "command", name = "slow" });
        await Task.Delay(1500);
        var pingDuring = Process.GetProcessesByName("PING").Select(p => p.Id).Where(id => !pingBefore.Contains(id)).ToList();
        var busy = await RunChecks("proj", new { type = "command", name = "ok" });
        Check("同一個資料夾同時只跑一組", busy["code"]?.GetValue<string>() == "busy");
        r = await slowTask;
        Check("逾時會中止", First(r)["timedOut"]!.GetValue<bool>() && !First(r)["passed"]!.GetValue<bool>() && First(r)["exitCode"] is null && slowWatch.Elapsed < TimeSpan.FromSeconds(20) && First(r)["output"]!.GetValue<string>().Contains("127.0.0.1"));
        await Task.Delay(500);
        var pingAfter = Process.GetProcessesByName("PING").Select(p => p.Id).ToHashSet();
        Check("逾時後子程序（ping）也被結束", pingDuring.Count > 0 && !pingDuring.Any(pingAfter.Contains));

        using (var cancel = new CancellationTokenSource())
        {
            var cancelWatch = Stopwatch.StartNew();
            var canceling = checkService.DispatchAsync(JsonSerializer.SerializeToElement(new { id = "c", op = "check", root = "proj", checks = new[] { new { type = "command", name = "slow" } } }), cancel.Token);
            await Task.Delay(1000);
            cancel.Cancel();
            r = await canceling;
            Check("取消會立刻中止", r["code"]?.GetValue<string>() == "canceled" && cancelWatch.Elapsed < TimeSpan.FromSeconds(4.5));
        }
        r = await RunChecks("proj", new { type = "command", name = "ok" });
        Check("中止之後可以再跑", r["ok"]!.GetValue<bool>());
        Check("每次檢查都有紀錄（包含被拒絕的）", checkLog.Any(l => l.Contains("command:fail") && l.Contains("沒有通過")) && checkLog.Any(l => l.Contains("被拒絕（forbidden）")) && checkLog.Any(l => l.Contains("已取消")));

        var described = await checkService.DispatchAsync(JsonSerializer.SerializeToElement(new { id = "d", op = "checks", root = "proj" }), CancellationToken.None);
        var describedNames = described["result"]!["commands"]!.AsArray().Select(c => c!["name"]!.GetValue<string>()).ToList();
        Check("列出可用的檢查", described["result"]!["allowRun"]!.GetValue<bool>() && describedNames.Contains("ok") && describedNames.Contains("dotnet-build") && describedNames.Contains("npm-test"));
        described = await checkService.DispatchAsync(JsonSerializer.SerializeToElement(new { id = "d", op = "checks", root = "locked" }), CancellationToken.None);
        Check("沒有 allow-run 時不列出指令", !described["result"]!["allowRun"]!.GetValue<bool>() && described["result"]!["commands"]!.AsArray().Count == 0);

        // ---- 網址檢查：用本機的小型 HTTP 伺服器 ----
        Console.WriteLine("網址檢查");
        using var web = new MiniHttpServer();
        var baseUrl = $"http://127.0.0.1:{web.Port}";
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/ok" });
        Check("網址檢查成功", First(r)["passed"]!.GetValue<bool>() && First(r)["status"]!.GetValue<int>() == 200 && First(r)["body"]!.GetValue<string>().Contains("hello world"));
        r = await RunChecks("proj", new { type = "http", url = $"http://localhost:{web.Port}/ok", expectStatus = 200, expectContains = "hello" });
        Check("狀態碼與內容都符合", First(r)["passed"]!.GetValue<bool>());
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/ok", expectStatus = 201 });
        Check("狀態碼不符", !First(r)["passed"]!.GetValue<bool>() && First(r)["message"]!.GetValue<string>().Contains("預期 201") && First(r)["status"]!.GetValue<int>() == 200);
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/ok", expectContains = "not there" });
        Check("內容不符", !First(r)["passed"]!.GetValue<bool>() && First(r)["message"]!.GetValue<string>().Contains("沒有包含"));
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/error" });
        Check("500 算失敗並回傳內容", !First(r)["passed"]!.GetValue<bool>() && First(r)["status"]!.GetValue<int>() == 500 && First(r)["body"]!.GetValue<string>().Contains("stack trace here"));
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/error", expectStatus = 500 });
        Check("預期 500 時算通過", First(r)["passed"]!.GetValue<bool>());
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/echo", method = "POST", body = "{\"name\":\"測試\"}" });
        Check("POST 與 JSON 內容", First(r)["passed"]!.GetValue<bool>() && First(r)["body"]!.GetValue<string>().Contains("POST") && First(r)["body"]!.GetValue<string>().Contains("{\"name\":\"測試\"}") && First(r)["body"]!.GetValue<string>().Contains("application/json"));
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/redirect-in" });
        Check("跟隨本機內的轉址", First(r)["passed"]!.GetValue<bool>() && First(r)["redirects"]!.GetValue<int>() == 1 && First(r)["finalUrl"]!.GetValue<string>().EndsWith("/ok"));
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/redirect-out" });
        Check("不跟到清單外的主機", !First(r)["passed"]!.GetValue<bool>() && First(r)["redirectBlocked"]!.GetValue<string>() == "http://192.168.1.1" && First(r)["status"]!.GetValue<int>() == 302 && !web.Paths.Contains("/secret"));
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/big" });
        Check("回應只取開頭", First(r)["bodyTruncated"]!.GetValue<bool>() && First(r)["body"]!.GetValue<string>().Length <= 2000);
        r = await RunChecks("proj", new { type = "http", url = "http://192.168.1.1/admin" });
        Check("不在允許清單的主機被拒絕", r["code"]?.GetValue<string>() == "forbidden" && r["error"]!.GetValue<string>().Contains("allow-host"));
        r = await RunChecks("proj", new { type = "http", url = "http://example.com/" });
        Check("外部主機被拒絕", r["code"]?.GetValue<string>() == "forbidden");
        r = await RunChecks("proj", new { type = "http", url = "file:///C:/Windows/win.ini" });
        Check("不是 http 的網址被拒絕", r["code"]?.GetValue<string>() == "bad_request");
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/ok", method = "TRACE" });
        Check("不支援的方法被拒絕", r["code"]?.GetValue<string>() == "bad_request");
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/ok", headers = new { Host = "evil.test" } });
        Check("不能指定 Host 標頭", r["code"]?.GetValue<string>() == "bad_request");
        r = await RunChecks("locked", new { type = "http", url = baseUrl + "/ok" });
        Check("網址檢查不需要 allow-run", First(r)["passed"]!.GetValue<bool>());
        Check("網址檢查的請求帶有標記標頭", web.Markers.TryGetValue("/ok", out var okMarker) && okMarker == "http");
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/ok", headers = new Dictionary<string, string> { ["x-ailocalsync-check"] = "" } });
        Check("網頁不能改掉標記標頭", r["code"]?.GetValue<string>() == "bad_request");
        web.Stop();
        r = await RunChecks("proj", new { type = "http", url = baseUrl + "/ok", timeoutSeconds = 3 });
        Check("連不上時回報失敗而不是丟例外", r["ok"]!.GetValue<bool>() && !First(r)["passed"]!.GetValue<bool>() && First(r)["message"]!.GetValue<string>().Contains("連線失敗"));
        Check("網址檢查有紀錄", checkLog.Any(l => l.Contains("http:") && l.Contains("/ok")));

        // ---- 頁面檢查：需要 Edge 或 Chrome ----
        Console.WriteLine("頁面檢查");
        File.WriteAllText(Path.Combine(proj, "good.html"), "<!doctype html><html><head><meta charset=utf-8><title>正常的頁面</title><script src=\"ok.js\"></script></head><body><p id=p>載入中</p><script>document.getElementById('p').textContent = '完成 ' + window.fromScript;</script></body></html>");
        File.WriteAllText(Path.Combine(proj, "ok.js"), "window.fromScript = 42;");
        File.WriteAllText(Path.Combine(proj, "throws.html"), "<!doctype html><html><head><title>t</title></head><body><script>\nfunction start() { undefinedFunctionCall(); }\nstart();\n</script><script>console.error('手動記錄的錯誤', 123);</script></body></html>");
        File.WriteAllText(Path.Combine(proj, "missing.html"), "<!doctype html><html><head><title>m</title><link rel=stylesheet href=\"no-such.css\"><script src=\"no-such.js\"></script></head><body>x</body></html>");
        File.WriteAllText(Path.Combine(proj, "outside.html"), $"<!doctype html><html><body><img src=\"{new Uri(Path.Combine(plain, "package.json")).AbsoluteUri}\"><img src=\"http://192.168.1.1/x.png\"><script>alert('hi'); setTimeout(() => {{ throw new Error('稍後才發生'); }}, 300);</script></body></html>");
        File.WriteAllText(Path.Combine(proj, "reject.html"), "<!doctype html><html><body><script>Promise.reject(new Error('沒有處理的 promise')); console.warn('只是警告');</script></body></html>");
        File.WriteAllText(Path.Combine(proj, "notes.txt"), "x");
        r = await RunChecks("proj", new { type = "page", path = "../plain/x.html" });
        Check("頁面路徑不能在資料夾外面", r["code"]?.GetValue<string>() == "forbidden");
        r = await RunChecks("proj", new { type = "page", path = "nope.html" });
        Check("頁面不存在", r["code"]?.GetValue<string>() == "not_found");
        r = await RunChecks("proj", new { type = "page", path = "notes.txt" });
        Check("只能開 HTML", r["code"]?.GetValue<string>() == "unsupported");
        r = await RunChecks("proj", new { type = "page", url = "http://192.168.1.1/" });
        Check("頁面網址也要在允許清單", r["code"]?.GetValue<string>() == "forbidden");
        r = await RunChecks("proj", new { type = "page", path = "good.html", url = "http://localhost/" });
        Check("path 和 url 只能擇一", r["code"]?.GetValue<string>() == "bad_request");
        var noBrowser = new CheckService(checkFolders, checkGuard, new HostPolicy(), new CheckOptions { BrowserPath = Path.Combine(checkTemp, "no-browser.exe") }, _ => { });
        r = await noBrowser.DispatchAsync(JsonSerializer.SerializeToElement(new { id = "c", op = "check", root = "proj", checks = new[] { new { type = "page", path = "good.html" } } }), CancellationToken.None);
        Check("找不到瀏覽器時回明確的錯誤", r["code"]?.GetValue<string>() == "no_browser");

        if (Environment.GetEnvironmentVariable("AILOCALSYNC_SKIP_BROWSER_TESTS") == "1") skippedNotes.Add("AILOCALSYNC_SKIP_BROWSER_TESTS=1，沒有用瀏覽器實際開頁面");
        else if (PageChecker.FindBrowser(null) is null) skippedNotes.Add("這台電腦沒有 Edge 或 Chrome，沒有用瀏覽器實際開頁面");
        else
        {
            var profilesBefore = Directory.GetDirectories(Path.GetTempPath(), "ailocalsync-page-*").Length;
            r = await RunChecks("proj", new { type = "page", path = "good.html", waitSeconds = 1 });
            var page = First(r);
            Check($"正常的頁面通過（{page["message"]}）", page["passed"]!.GetValue<bool>() && page["title"]!.GetValue<string>() == "正常的頁面" && page["bodyText"]!.GetValue<string>().Contains("完成 42") && page["exceptions"]!.AsArray().Count == 0 && page["failedRequests"]!.AsArray().Count == 0);
            r = await RunChecks("proj", new { type = "page", path = "throws.html", waitSeconds = 1 });
            page = First(r);
            var thrown = page["exceptions"]!.AsArray();
            Check($"回報沒有被捕捉的例外（{page["message"]}）", !page["passed"]!.GetValue<bool>() && thrown.Count == 1 && thrown[0]!["message"]!.GetValue<string>().Contains("undefinedFunctionCall is not defined") && thrown[0]!["url"]!.GetValue<string>() == "throws.html" && !thrown[0]!["message"]!.GetValue<string>().Contains("file://") && thrown[0]!["line"]!.GetValue<int>() == 2);
            Check("回報 console.error", page["consoleErrors"]!.AsArray().Any(e => e!["message"]!.GetValue<string>() == "手動記錄的錯誤 123"));
            r = await RunChecks("proj", new { type = "page", path = "missing.html", waitSeconds = 1 });
            page = First(r);
            var failedUrls = page["failedRequests"]!.AsArray().Select(f => f!["url"]!.GetValue<string>()).ToList();
            Check($"回報載入失敗的檔案（{page["message"]}）", !page["passed"]!.GetValue<bool>() && failedUrls.Contains("no-such.js") && failedUrls.Contains("no-such.css") && page["failedRequests"]![0]!["error"]!.GetValue<string>().Contains("ERR_FILE_NOT_FOUND"));
            r = await RunChecks("proj", new { type = "page", path = "outside.html", waitSeconds = 1 });
            page = First(r);
            var blockedUrls = page["blockedRequests"]!.AsArray().Select(f => f!["url"]!.GetValue<string>()).ToList();
            Check($"擋下資料夾外的檔案與內部網路位址（{page["message"]}）", !page["passed"]!.GetValue<bool>() && blockedUrls.Any(u => u.EndsWith("plain/package.json")) && blockedUrls.Any(u => u.StartsWith("http://192.168.1.1/")));
            Check("alert 不會卡住，之後的例外也收得到", page["dialogs"]!.AsArray().Count == 1 && page["exceptions"]!.AsArray().Any(e => e!["message"]!.GetValue<string>().Contains("稍後才發生")));

            r = await RunChecks("proj", new { type = "page", path = "reject.html", waitSeconds = 1 });
            page = First(r);
            Check($"回報沒有處理的 promise rejection；警告只算數量（{page["message"]}）", !page["passed"]!.GetValue<bool>() && page["exceptions"]!.AsArray().Any(e => e!["message"]!.GetValue<string>().Contains("沒有處理的 promise")) && page["consoleWarnings"]!.GetValue<int>() == 1 && page["consoleErrors"]!.AsArray().Count == 0);
            using var pageWeb = new MiniHttpServer();
            r = await RunChecks("proj", new { type = "page", url = $"http://127.0.0.1:{pageWeb.Port}/page", waitSeconds = 1 });
            page = First(r);
            Check($"開本機伺服器上的頁面，回報 404 的資源（{page["message"]}）", !page["passed"]!.GetValue<bool>() && page["title"]!.GetValue<string>() == "served POST" && page["failedRequests"]!.AsArray().Any(f => f!["url"]!.GetValue<string>().EndsWith("/missing.js") && f["status"]!.GetValue<int>() == 404));
            Check($"頁面發到本機的請求都帶有標記標頭，頁面自己偽造不了（{string.Join(", ", pageWeb.Markers.Select(m => m.Key + "=" + m.Value))}）", pageWeb.Markers.Count >= 3 && pageWeb.Markers.All(m => m.Value == "page"));
            await Task.Delay(500);
            Check("瀏覽器的暫存設定檔資料夾都清掉了", Directory.GetDirectories(Path.GetTempPath(), "ailocalsync-page-*").Length <= profilesBefore);
            Check("頁面檢查有紀錄", checkLog.Any(l => l.Contains("page:") && l.Contains("throws.html")));
        }
    }
    else skippedNotes.Add("不是 Windows，沒有測實際執行指令、網址與頁面檢查");
}
finally
{
    for (var i = 0; i < 5 && Directory.Exists(checkTemp); i++)
        try { Directory.Delete(checkTemp, true); } catch { await Task.Delay(300); }
}

// ---------- 旅遊剪輯：從資料夾匯入（MediaService） ----------
Console.WriteLine("照片與影片的列出與上傳");
{
    var mediaRoot = Path.Combine(Path.GetTempPath(), "ailocalsync-media-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(Path.Combine(mediaRoot, "day1"));
    Directory.CreateDirectory(Path.Combine(mediaRoot, ".git"));
    File.WriteAllBytes(Path.Combine(mediaRoot, "b.MP4"), new byte[300]);
    File.WriteAllBytes(Path.Combine(mediaRoot, "a.jpg"), new byte[100]);
    File.WriteAllBytes(Path.Combine(mediaRoot, "day1", "c.heic"), new byte[50]);
    File.WriteAllBytes(Path.Combine(mediaRoot, "empty.mov"), []);
    File.WriteAllText(Path.Combine(mediaRoot, "notes.txt"), "x");
    File.WriteAllBytes(Path.Combine(mediaRoot, ".git", "x.jpg"), new byte[10]);
    try
    {
        var capture = new CaptureHandler();
        var media = new MediaService([new SyncRoot("trip", mediaRoot, false)], new PathGuard(), "http://server.test:8686/", "k-123", _ => { }, capture);
        var listed = media.List("trip", "", null);
        var names = listed["entries"]!.AsArray().Select(e => e!["path"]!.ToString()).ToArray();
        Check("只列照片與影片，含子資料夾，略過空檔與排除的資料夾：" + string.Join(",", names), names.SequenceEqual(new[] { "a.jpg", "b.MP4", "day1/c.heic" }));
        Check("列出大小", listed["entries"]![1]!["size"]!.GetValue<long>() == 300);
        Check("只讀的資料夾也能列", listed["root"]!.ToString() == "trip");
        Rejects("找不到的資料夾", "not_found", () => media.List("nope", "", null));
        Rejects("路徑跳出資料夾", "forbidden", () => media.List("trip", "../", null));

        JsonObject Ask(string json) => media.DispatchAsync(JsonDocument.Parse(json).RootElement, CancellationToken.None).GetAwaiter().GetResult();
        const string target = "/gateway/travel/import/0123456789abcdef0123456789abcdef";
        var up = Ask("{\"id\":\"1\",\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\"b.MP4\",\"target\":\"" + target + "\"}");
        Check("上傳成功", up["ok"]!.GetValue<bool>() && up["result"]!["size"]!.GetValue<long>() == 300);
        Check("送到設定的伺服器與匯入網址：" + capture.Url, capture.Url == "http://server.test:8686" + target + "?name=b.MP4");
        Check("帶 Key、內容完整", capture.Auth == "Bearer k-123" && capture.Bytes == 300 && capture.Method == "PUT");
        string CodeOfAsk(string json) => Ask(json)["code"]?.ToString() ?? "ok";
        Check("目的地不是匯入網址", CodeOfAsk("{\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\"b.MP4\",\"target\":\"/gateway/web/fetch\"}") == "bad_request");
        Check("目的地是別台主機", CodeOfAsk("{\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\"b.MP4\",\"target\":\"http://evil.test/gateway/travel/import/0123456789abcdef\"}") == "bad_request");
        Check("不是照片或影片", CodeOfAsk("{\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\"notes.txt\",\"target\":\"" + target + "\"}") == "unsupported");
        Check("排除的資料夾", CodeOfAsk("{\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\".git/x.jpg\",\"target\":\"" + target + "\"}") == "forbidden");
        Check("跳出資料夾", CodeOfAsk("{\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\"../x.jpg\",\"target\":\"" + target + "\"}") == "forbidden");
        Check("檔案不存在", CodeOfAsk("{\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\"zz.jpg\",\"target\":\"" + target + "\"}") == "not_found");
        capture.Status = 400;
        var bad = Ask("{\"op\":\"mediaUpload\",\"root\":\"trip\",\"path\":\"a.jpg\",\"target\":\"" + target + "\"}");
        Check("伺服器拒絕時回報它的訊息", bad["code"]!.ToString() == "upload_failed" && bad["error"]!.ToString() == "無法讀取");
        Check("只處理自己的操作", MediaService.Handles("mediaList") && MediaService.Handles("mediaUpload") && !MediaService.Handles("read"));
    }
    finally { try { Directory.Delete(mediaRoot, true); } catch (IOException) { } }
}

// ---------- 啟動專案（AppService、Runtimes） ----------
Console.WriteLine("啟動專案");
{
    var appRoot = Path.Combine(Path.GetTempPath(), "ailocalsync-app-" + Guid.NewGuid().ToString("N"));
    Directory.CreateDirectory(appRoot);
    try
    {
        Check("空資料夾看不出怎麼啟動", AppService.DetectStart(appRoot) is null);
        File.WriteAllText(Path.Combine(appRoot, "index.html"), "<p>hi</p>");
        File.WriteAllText(Path.Combine(appRoot, "app.js"), "document.title = 'x';");
        Check("只有靜態網頁（含給瀏覽器的 app.js）不當成伺服器", AppService.DetectStart(appRoot) is null);
        File.WriteAllText(Path.Combine(appRoot, "app.py"), "print('x')");
        Check("app.py → python", AppService.DetectStart(appRoot) is { Runtime: "python", Display: "python app.py" });
        File.WriteAllText(Path.Combine(appRoot, "server.js"), "// server");
        Check("server.js 優先於 app.py", AppService.DetectStart(appRoot) is { Runtime: "node", Display: "node server.js", NeedsNpmInstall: false });
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ \"scripts\": { \"start\": \"node ./src/main.js\" }, \"dependencies\": { \"express\": \"^4\" } }");
        var direct = AppService.DetectStart(appRoot);
        Check("package.json 的 start 是 node 檔名時直接執行 node", direct is { Command: "node", NeedsNpmInstall: true } && direct.Args.Single() == Path.Combine("src", "main.js"));
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ \"scripts\": { \"start\": \"node ../outside.js\" } }");
        Check("start 指到資料夾外面時改走 npm start", AppService.DetectStart(appRoot) is { Command: "npm" });
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ \"scripts\": { \"start\": \"vite --port 3000 && echo hi\" } }");
        Check("其他的 start 指令走 npm start（不自己組指令）", AppService.DetectStart(appRoot) is { Command: "npm", Display: "npm start" });
        Check("沒有套件就不用安裝", AppService.DetectStart(appRoot) is { NeedsNpmInstall: false });
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ \"scripts\": { \"start\": \"vite\" }, \"devDependencies\": { \"vite\": \"^5\" } }");
        Check("只有 devDependencies 也要安裝", AppService.DetectStart(appRoot) is { Command: "npm", NeedsNpmInstall: true });
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ \"dependencies\": { \"ms\": \"^2\" } }");
        Check("沒有 start 指令、用 server.js 啟動時也要安裝", AppService.DetectStart(appRoot) is { Display: "node server.js", NeedsNpmInstall: true });
        var modules = Path.Combine(appRoot, "node_modules");
        Directory.CreateDirectory(modules);
        Check("node_modules 裡沒有裝完的記號（上次失敗）要重新安裝", AppService.DetectStart(appRoot) is { NeedsNpmInstall: true });
        File.WriteAllText(Path.Combine(modules, ".package-lock.json"), "{}");
        Check("使用者自己裝好的不重新安裝", AppService.DetectStart(appRoot) is { NeedsNpmInstall: false });
        using (var pkg = System.Text.Json.JsonDocument.Parse("{ \"dependencies\": { \"ms\": \"^2\" } }"))
            File.WriteAllText(Path.Combine(modules, AppService.InstallMarker), AppService.DependencyHash(pkg.RootElement)!);
        Check("這個程式裝過、套件沒變不重新安裝", AppService.DetectStart(appRoot) is { NeedsNpmInstall: false });
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ \"dependencies\": { \"ms\": \"^2\", \"express\": \"^4\" } }");
        Check("之後加了套件要重新安裝", AppService.DetectStart(appRoot) is { NeedsNpmInstall: true });
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ \"scripts\": { \"test\": \"x\" }, \"dependencies\": { \"ms\": \"^2\" } }");
        Check("只改 scripts 不重新安裝", AppService.DetectStart(appRoot) is { NeedsNpmInstall: false });
        Directory.Delete(modules, true);
        Check("頁面檢查不把瀏覽器自己要的 /favicon.ico 當成問題", PageChecker.IsBrowserFavicon("http://localhost:3000/favicon.ico") &&
            !PageChecker.IsBrowserFavicon("http://localhost:3000/img/favicon.ico") && !PageChecker.IsBrowserFavicon("http://localhost:3000/app.js") && !PageChecker.IsBrowserFavicon(""));
        Check("安裝失敗的說明：要編譯的套件",AppService.InstallFailureHint("npm error gyp ERR! find Python").Contains("node:sqlite"));
        Check("安裝失敗的說明：連不上下載站", AppService.InstallFailureHint("npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org/ms failed").Contains("registry.npmjs.org"));
        Check("安裝失敗的說明：套件不存在", AppService.InstallFailureHint("npm error code E404").Contains("不存在"));
        Check("安裝失敗的說明：其他原因不亂猜", AppService.InstallFailureHint("npm error something else") == "");
        File.WriteAllText(Path.Combine(appRoot, "package.json"), "{ not json");
        Check("package.json 壞掉時不丟例外", AppService.DetectStart(appRoot) is null);
        File.Delete(Path.Combine(appRoot, "package.json"));
        File.Delete(Path.Combine(appRoot, "server.js"));
        File.Delete(Path.Combine(appRoot, "app.py"));
        Directory.CreateDirectory(Path.Combine(appRoot, "src", "Web"));
        File.WriteAllText(Path.Combine(appRoot, "src", "Web", "Web.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk.Web\"></Project>");
        File.WriteAllText(Path.Combine(appRoot, "Tool.csproj"), "<Project Sdk=\"Microsoft.NET.Sdk\"></Project>");
        var web = AppService.DetectStart(appRoot);
        Check("ASP.NET Core 專案 → dotnet run（主控台專案不算）", web is { Runtime: "dotnet" } && web.Args.Contains(Path.Combine("src", "Web", "Web.csproj")));

        Check("從輸出找連接埠", AppService.PortsIn("Server running at http://localhost:3000/\nlistening on port 8080, PORT=8080").SequenceEqual(new[] { 3000, 8080 }));
        Check("輸出裡沒有連接埠", AppService.PortsIn("ready. 2026-12-30 10:20:30").Count == 0);
        Check("只處理自己的操作", AppService.Handles("appStart") && AppService.Handles("runtimeInstall") && !AppService.Handles("check"));

        const string index = "[{\"version\":\"v25.2.0\",\"files\":[\"win-x64-zip\"],\"lts\":false},{\"version\":\"v24.11.1\",\"files\":[\"linux-x64\"],\"lts\":\"Krypton\"},{\"version\":\"v24.11.0\",\"files\":[\"win-x64-zip\",\"win-x64-msi\"],\"lts\":\"Krypton\"},{\"version\":\"v20.18.0\",\"files\":[\"win-x64-zip\"],\"lts\":\"Iron\"}]";
        Check("挑最新、有 Windows zip 的 LTS", Runtimes.PickNodeVersion(index) == "v24.11.0");
        Check("太舊的 LTS 不用", Runtimes.PickNodeVersion("[{\"version\":\"v20.18.0\",\"files\":[\"win-x64-zip\"],\"lts\":\"Iron\"}]") is null);
        Check("版本字串不合格式就略過", Runtimes.PickNodeVersion("[{\"version\":\"v24.1.0/../x\",\"files\":[\"win-x64-zip\"],\"lts\":\"K\"}]") is null);
        var sha = new string('a', 64);
        Check("從檢查碼清單找檔案", Runtimes.ShaFor(sha.ToUpperInvariant() + "  node-v24.11.0-win-x64.zip\n" + new string('b', 64) + "  node-v24.11.0-x64.msi\n", "node-v24.11.0-win-x64.zip") == sha);
        Check("清單裡沒有那個檔案", Runtimes.ShaFor(sha + "  other.zip\n", "node-v24.11.0-win-x64.zip") is null);

        var apps = new AppService([new CheckFolder(new SyncRoot("ro", appRoot, true), false, new Dictionary<string, CheckCommandConfig>())], _ => { });
        using var startDoc = JsonDocument.Parse("{\"id\":\"1\",\"op\":\"appStart\",\"root\":\"ro\"}");
        var denied = await apps.DispatchAsync(startDoc.RootElement, CancellationToken.None);
        Check("沒有開放執行的資料夾不能啟動", !denied["ok"]!.GetValue<bool>() && denied["code"]!.GetValue<string>() == "forbidden");
        using var installDoc = JsonDocument.Parse("{\"id\":\"2\",\"op\":\"runtimeInstall\",\"root\":\"ro\",\"name\":\"node\"}");
        Check("沒有開放執行的資料夾不能下載 Node.js", (await apps.DispatchAsync(installDoc.RootElement, CancellationToken.None))["code"]!.GetValue<string>() == "forbidden");
        using var unknownDoc = JsonDocument.Parse("{\"id\":\"3\",\"op\":\"appStart\",\"root\":\"nope\"}");
        Check("沒有開放的資料夾名稱", (await apps.DispatchAsync(unknownDoc.RootElement, CancellationToken.None))["code"]!.GetValue<string>() == "not_found");
    }
    finally { try { Directory.Delete(appRoot, true); } catch (IOException) { } }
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

/// <summary>測試用的小型 HTTP 伺服器（只聽 127.0.0.1 的隨機埠）。</summary>
sealed class MiniHttpServer : IDisposable
{
    private readonly System.Net.Sockets.TcpListener _listener = new(System.Net.IPAddress.Loopback, 0);
    private readonly CancellationTokenSource _stop = new();
    public int Port { get; }
    public System.Collections.Concurrent.ConcurrentBag<string> Paths { get; } = [];
    public System.Collections.Concurrent.ConcurrentDictionary<string, string> Markers { get; } = new();

    public MiniHttpServer()
    {
        _listener.Start();
        Port = ((System.Net.IPEndPoint)_listener.LocalEndpoint).Port;
        _ = Task.Run(AcceptAsync);
    }

    private async Task AcceptAsync()
    {
        try
        {
            while (!_stop.IsCancellationRequested)
            {
                var client = await _listener.AcceptTcpClientAsync(_stop.Token);
                _ = Task.Run(() => HandleAsync(client));
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or System.Net.Sockets.SocketException or ObjectDisposedException) { }
    }

    private async Task HandleAsync(System.Net.Sockets.TcpClient client)
    {
        try
        {
            using (client)
            {
                var stream = client.GetStream();
                var buffer = new byte[64 * 1024];
                var total = 0;
                var headerEnd = -1;
                while (headerEnd < 0 && total < buffer.Length)
                {
                    var n = await stream.ReadAsync(buffer.AsMemory(total));
                    if (n == 0) return;
                    total += n;
                    headerEnd = Encoding.ASCII.GetString(buffer, 0, total).IndexOf("\r\n\r\n", StringComparison.Ordinal);
                }
                var head = Encoding.ASCII.GetString(buffer, 0, headerEnd);
                var lines = head.Split("\r\n");
                var parts = lines[0].Split(' ');
                var (method, path) = (parts[0], parts[1]);
                Paths.Add(path);
                var marker = lines.Skip(1).Select(l => l.Split(':', 2)).Where(p => p[0].Equals("X-AiLocalSync-Check", StringComparison.OrdinalIgnoreCase)).Select(p => p[1].Trim()).FirstOrDefault() ?? "none";
                Markers[path] = marker;
                var length = lines.Skip(1).Select(l => l.Split(':', 2)).Where(p => p[0].Equals("Content-Length", StringComparison.OrdinalIgnoreCase)).Select(p => int.Parse(p[1].Trim())).FirstOrDefault();
                var contentType = lines.Skip(1).Select(l => l.Split(':', 2)).Where(p => p[0].Equals("Content-Type", StringComparison.OrdinalIgnoreCase)).Select(p => p[1].Trim()).FirstOrDefault();
                while (total < headerEnd + 4 + length) { var n = await stream.ReadAsync(buffer.AsMemory(total)); if (n == 0) break; total += n; }
                var requestBody = Encoding.UTF8.GetString(buffer, headerEnd + 4, Math.Max(0, total - headerEnd - 4));

                var (status, type, body, extra) = path switch
                {
                    "/ok" => (200, "text/plain; charset=utf-8", "hello world", ""),
                    "/error" => (500, "text/plain; charset=utf-8", "boom: stack trace here", ""),
                    "/echo" => (200, "text/plain; charset=utf-8", $"{method} {contentType} {requestBody}", ""),
                    "/redirect-in" => (302, "text/plain", "", "Location: /ok\r\n"),
                    "/redirect-out" => (302, "text/plain", "", "Location: http://192.168.1.1/secret\r\n"),
                    "/big" => (200, "text/plain", new string('x', 50000), ""),
                    "/page" => (200, "text/html; charset=utf-8", "<!doctype html><html><head><title>served</title><script src=\"/missing.js\"></script></head><body>ok<script>fetch('/echo', {method: 'POST', headers: {'X-AiLocalSync-Check': 'forged', 'Content-Type': 'application/json'}, body: '{}'}).then(r => r.text()).then(t => document.title = 'served ' + t.split(' ')[0]);</script></body></html>", ""),
                    _ => (404, "text/plain", "not found", "")
                };
                var payload = Encoding.UTF8.GetBytes(body);
                var header = Encoding.ASCII.GetBytes($"HTTP/1.1 {status} X\r\nContent-Type: {type}\r\nContent-Length: {payload.Length}\r\nConnection: close\r\n{extra}\r\n");
                await stream.WriteAsync(header);
                await stream.WriteAsync(payload);
            }
        }
        catch (Exception ex) when (ex is IOException or System.Net.Sockets.SocketException or ObjectDisposedException or IndexOutOfRangeException or FormatException) { }
    }

    public void Stop()
    {
        if (_stop.IsCancellationRequested) return;
        _stop.Cancel();
        _listener.Stop();
    }

    public void Dispose() => Stop();
}

/// <summary>記下 MediaService 送出的請求，不真的連線。</summary>
sealed class CaptureHandler : HttpMessageHandler
{
    public string Url = "", Auth = "", Method = "";
    public long Bytes;
    public int Status = 200;

    protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
    {
        Url = request.RequestUri!.ToString();
        Method = request.Method.Method;
        Auth = request.Headers.Authorization?.ToString() ?? "";
        Bytes = (await request.Content!.ReadAsByteArrayAsync(ct)).LongLength;
        return new HttpResponseMessage((System.Net.HttpStatusCode)Status)
        {
            Content = new StringContent(Status == 200 ? "{\"id\":\"c001\"}" : "{\"error\":\"無法讀取\"}")
        };
    }
}
