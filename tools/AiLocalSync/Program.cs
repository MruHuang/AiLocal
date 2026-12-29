using System.Text;
using AiLocalSync;

// AiLocalSync：把這台電腦上指定的資料夾開放給 AiLocal 網頁讀寫。
// 用法見 Usage()；設計與安全模型見 docs/SYNC.md
Console.OutputEncoding = new UTF8Encoding(false);

var list = args.ToList();
string? configPath = TakeOption(list, "--config");
var command = list.Count > 0 ? list[0].ToLowerInvariant() : "run";
var rest = list.Skip(1).ToList();

try
{
    var config = SyncConfig.Load(configPath ?? SyncConfig.DefaultPath);
    switch (command)
    {
        case "setup": return Setup(config, rest);
        case "add": return Add(config, rest);
        case "remove": return Remove(config, rest);
        case "show": return Show(config);
        case "run": return await RunAsync(config);
        default: Usage(); return command is "help" or "--help" or "-h" or "/?" ? 0 : 2;
    }
}
catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or IOException or UnauthorizedAccessException or System.Text.Json.JsonException)
{
    Console.Error.WriteLine("錯誤：" + ex.Message);
    return 1;
}

static void Usage() => Console.WriteLine("""
    AiLocalSync：把這台電腦上指定的資料夾開放給 AiLocal 網頁讀寫

      AiLocalSync setup --server <網址> [--name <裝置名稱>]   設定伺服器與 API Key（Key 會另外詢問，不會顯示）
      AiLocalSync add <名稱> <資料夾路徑> [--write]           開放一個資料夾（預設唯讀；加 --write 才能寫入）
      AiLocalSync remove <名稱>                               取消開放
      AiLocalSync show                                        顯示目前的設定（不會顯示 Key）
      AiLocalSync run                                         連線並開始服務（不加指令時就是 run）

    共用選項：--config <設定檔路徑>（預設 %APPDATA%\AiLocalSync\config.json）
    API Key 也可以用環境變數 AILOCAL_API_KEY 提供。
    """);

static string? TakeOption(List<string> args, string name)
{
    var i = args.FindIndex(a => a.Equals(name, StringComparison.OrdinalIgnoreCase));
    if (i < 0) return null;
    if (i + 1 >= args.Count) throw new ArgumentException($"{name} 後面要接內容");
    var value = args[i + 1];
    args.RemoveRange(i, 2);
    return value;
}

static bool TakeFlag(List<string> args, string name)
{
    var i = args.FindIndex(a => a.Equals(name, StringComparison.OrdinalIgnoreCase));
    if (i < 0) return false;
    args.RemoveAt(i);
    return true;
}

static int Setup(SyncConfig config, List<string> args)
{
    var server = TakeOption(args, "--server") ?? (config.Server.Length > 0 ? config.Server : null)
        ?? throw new ArgumentException("請用 --server 指定伺服器網址，例如 --server http://192.168.1.10:8686");
    AgentClient.AgentUri(server); // 格式不對會丟例外
    config.Server = server.Trim().TrimEnd('/');
    if (TakeOption(args, "--name") is { } name) config.DeviceName = name.Trim();

    Console.Write("API Key（輸入時不會顯示；伺服器本機免 Key 時直接按 Enter）：");
    var key = ReadSecret();
    if (key.Length > 0) config.SetApiKey(key);
    else if (config.ApiKeyProtected is null) Console.WriteLine("沒有設定 Key。");
    else Console.WriteLine("保留原本的 Key。");
    config.Save();
    Console.WriteLine($"已儲存到 {config.FilePath}");
    if (config.Server.StartsWith("http://", StringComparison.OrdinalIgnoreCase) && !new Uri(config.Server).IsLoopback)
        Console.WriteLine("注意：http:// 連線沒有加密，API Key 與檔案內容在網路上是明碼，請只在信任的區網或 VPN 使用。");
    return 0;
}

static string ReadSecret()
{
    if (Console.IsInputRedirected) return (Console.ReadLine() ?? "").Trim();
    var sb = new StringBuilder();
    while (true)
    {
        var k = Console.ReadKey(intercept: true);
        if (k.Key == ConsoleKey.Enter) break;
        if (k.Key == ConsoleKey.Backspace) { if (sb.Length > 0) sb.Length--; }
        else if (!char.IsControl(k.KeyChar)) sb.Append(k.KeyChar);
    }
    Console.WriteLine();
    return sb.ToString().Trim();
}

static int Add(SyncConfig config, List<string> args)
{
    var writable = TakeFlag(args, "--write");
    if (args.Count != 2) throw new ArgumentException("用法：AiLocalSync add <名稱> <資料夾路徑> [--write]");
    var name = args[0];
    if (!SyncConfig.IsValidFolderName(name))
        throw new ArgumentException("名稱只能用文字、數字、空白、- _ .，最長 40 個字");
    var path = SyncConfig.NormalizeFolderPath(args[1]);
    config.Folders.RemoveAll(f => f.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
    config.Folders.Add(new FolderConfig { Name = name, Path = path, Writable = writable });
    config.Save();
    Console.WriteLine($"已開放「{name}」→ {path}（{(writable ? "可讀寫" : "唯讀")}）");
    return 0;
}

static int Remove(SyncConfig config, List<string> args)
{
    if (args.Count != 1) throw new ArgumentException("用法：AiLocalSync remove <名稱>");
    var removed = config.Folders.RemoveAll(f => f.Name.Equals(args[0], StringComparison.OrdinalIgnoreCase));
    if (removed == 0) { Console.WriteLine($"沒有名稱是「{args[0]}」的資料夾"); return 1; }
    config.Save();
    Console.WriteLine($"已取消開放「{args[0]}」");
    return 0;
}

static int Show(SyncConfig config)
{
    Console.WriteLine($"設定檔：{config.FilePath}");
    Console.WriteLine($"伺服器：{(config.Server.Length > 0 ? config.Server : "（還沒設定）")}");
    var hasKey = config.ApiKeyProtected is not null || !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AILOCAL_API_KEY"));
    Console.WriteLine($"API Key：{(hasKey ? "已設定" : "沒有設定")}");
    Console.WriteLine($"裝置名稱：{config.DeviceName}");
    Console.WriteLine($"單檔上限：{config.MaxFileBytes / 1024} KB；單次最多列出 {config.MaxListEntries} 個項目；寫入前備份：{(config.Backup ? "是" : "否")}");
    Console.WriteLine(config.Folders.Count == 0 ? "開放的資料夾：（沒有）" : "開放的資料夾：");
    foreach (var f in config.Folders)
        Console.WriteLine($"  {f.Name}  →  {f.Path}  （{(f.Writable ? "可讀寫" : "唯讀")}）");
    return 0;
}

static async Task<int> RunAsync(SyncConfig config)
{
    if (config.Server.Length == 0) throw new ArgumentException("還沒設定伺服器，請先執行：AiLocalSync setup --server <網址>");
    if (config.Folders.Count == 0) throw new ArgumentException("還沒開放任何資料夾，請先執行：AiLocalSync add <名稱> <資料夾路徑>");

    var roots = new List<SyncRoot>();
    foreach (var f in config.Folders)
    {
        if (!SyncConfig.IsValidFolderName(f.Name)) throw new ArgumentException($"資料夾名稱不合法：{f.Name}");
        roots.Add(new SyncRoot(f.Name, SyncConfig.NormalizeFolderPath(f.Path), f.Writable));
    }

    var limits = new SyncLimits
    {
        MaxFileBytes = Math.Clamp(config.MaxFileBytes, 1024, 4 * 1024 * 1024),
        MaxListEntries = Math.Clamp(config.MaxListEntries, 10, 20000)
    };
    var logDir = Path.Combine(config.DataDirectory, "logs");
    var logLock = new object();
    void Log(string line)
    {
        var text = $"{DateTime.Now:HH:mm:ss} {line}";
        lock (logLock)
        {
            Console.WriteLine(text);
            try
            {
                Directory.CreateDirectory(logDir);
                File.AppendAllText(Path.Combine(logDir, $"sync-{DateTime.Now:yyyyMMdd}.log"), text + Environment.NewLine, new UTF8Encoding(false));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* 紀錄寫不進去不影響服務 */ }
        }
    }

    foreach (var r in roots) Log($"開放「{r.Name}」→ {r.Path}（{(r.Writable ? "可讀寫" : "唯讀")}）");
    Log($"紀錄：{logDir}" + (config.Backup ? $"；寫入前的備份：{Path.Combine(config.DataDirectory, "backups")}" : ""));

    var files = new FileService(roots, limits, new PathGuard(config.Exclude), Log, config.Backup ? Path.Combine(config.DataDirectory, "backups") : null);
    var client = new AgentClient(config, config.GetApiKey(), files, roots, limits, Log);

    using var cts = new CancellationTokenSource();
    Console.CancelKeyPress += (_, e) => { e.Cancel = true; cts.Cancel(); };
    var ok = await client.RunAsync(cts.Token);
    Log("已結束");
    return ok ? 0 : 1;
}
