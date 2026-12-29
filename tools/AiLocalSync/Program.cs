using System.Text;
using AiLocalSync;

// AiLocalSync：把這台電腦上指定的資料夾開放給 AiLocal 網頁讀寫。
// 用法見 Usage()；設計與安全模型見 docs/SYNC.md
Console.OutputEncoding = new UTF8Encoding(false);

var list = args.ToList();
string? configPath = TakeOption(list, "--config");
// 不加任何參數（按兩下執行檔或捷徑）：走引導流程，問完需要的設定就直接連線
var guided = list.Count == 0;
var command = guided ? "run" : list[0].ToLowerInvariant();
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
        case "allow-run": return AllowRun(config, rest);
        case "check": return await CheckAsync(config, rest);
        case "allow-host": return AllowHost(config, rest);
        case "run": return guided ? await GuidedAsync(config) : await RunAsync(config);
        default: Usage(); return command is "help" or "--help" or "-h" or "/?" ? 0 : 2;
    }
}
catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or IOException or UnauthorizedAccessException or System.Text.Json.JsonException)
{
    Console.Error.WriteLine("錯誤：" + ex.Message);
    if (guided) PauseBeforeClose();
    return 1;
}

// 按兩下執行時視窗會在程式結束後立刻消失：先停一下讓使用者看得到訊息
static void PauseBeforeClose()
{
    if (Console.IsInputRedirected) return;
    Console.WriteLine();
    Console.Write("按任意鍵關閉這個視窗 …");
    try { Console.ReadKey(intercept: true); } catch (InvalidOperationException) { }
}

static async Task<int> GuidedAsync(SyncConfig config)
{
    var exe = Environment.ProcessPath ?? "";
    long payloadStart = -1;
    var setup = exe.Length > 0 ? EmbeddedSetup.Read(exe, out payloadStart) : null;
    if (setup is not null && Guided.ApplyEmbedded(config, setup))
        Console.WriteLine($"已套用下載時的設定：伺服器 {config.Server}{(setup.ApiKey.Length > 0 ? "，API Key 已加密存在這台電腦" : "")}");

    // 輸入被導向（排程、腳本）時不問問題，和 AiLocalSync run 一樣；AILOCALSYNC_GUIDED=1 是給自動測試用的
    var piped = Console.IsInputRedirected;
    if (piped && Environment.GetEnvironmentVariable("AILOCALSYNC_GUIDED") != "1") return await RunAsync(config);

    Console.WriteLine("AiLocalSync：把這台電腦上你指定的資料夾開放給 AiLocal 網頁（讀取、寫回、自動檢查）");
    Console.WriteLine();
    if (config.Server.Length == 0)
    {
        Console.WriteLine("這個程式還沒有伺服器的設定。建議改從 AiLocal 網頁的「🔗 連接我的電腦」下載，會自動帶入設定。");
        Console.Write("伺服器網址（例如 http://192.168.1.10:8686）：");
        var server = (Console.ReadLine() ?? "").Trim();
        if (server.Length == 0) throw new ArgumentException("沒有輸入伺服器網址");
        var code = Setup(config, ["--server", server]);
        if (code != 0) return code;
        Console.WriteLine();
    }

    if (config.Folders.Count == 0)
    {
        while (config.Folders.Count == 0)
            if (!AddFolderGuided(config)) Console.WriteLine("至少要開放一個資料夾才能使用。");
    }
    else
    {
        Console.WriteLine("目前開放的資料夾：");
        foreach (var f in config.Folders)
            Console.WriteLine($"  {f.Name}  →  {f.Path}（{(f.Writable ? "可讀寫" : "唯讀")}{(f.AllowRun ? "，可執行檢查" : "")}）");
        if (WantsToAddFolder(piped))
            while (AddFolderGuided(config) && Guided.AskYesNo("還要再開放一個資料夾嗎？", false)) { }
    }

    if (exe.Length > 0 && Guided.InstallCopy(exe, payloadStart, Console.WriteLine) is not null && setup is { ApiKey.Length: > 0 })
        Console.WriteLine($"你下載的檔案（{exe}）裡附有你的 API Key，現在可以刪除；請不要把它傳給別人。");
    Console.WriteLine();

    var result = await RunAsync(config);
    if (result != 0)
    {
        Console.WriteLine("連線沒有成功。請確認這台電腦開得了伺服器的網頁、API Key 沒有被停用；要重新設定請從網頁再下載一次。");
        PauseBeforeClose();
    }
    return result;
}

// 已經有資料夾時：等幾秒讓使用者決定要不要再加一個，不按就直接連線（捷徑每次開都不用多按一次）
static bool WantsToAddFolder(bool piped)
{
    if (piped)
    {
        Console.WriteLine("要再開放一個資料夾請輸入 A，直接按 Enter 開始連線：");
        return (Console.ReadLine() ?? "").Trim().Equals("a", StringComparison.OrdinalIgnoreCase);
    }
    Console.Write("5 秒後開始連線；要再開放一個資料夾請按 A，要馬上連線請按其他鍵 ");
    var until = DateTime.UtcNow.AddSeconds(5);
    while (DateTime.UtcNow < until)
    {
        if (Console.KeyAvailable)
        {
            var key = Console.ReadKey(intercept: true);
            Console.WriteLine();
            return key.Key == ConsoleKey.A;
        }
        Thread.Sleep(100);
    }
    Console.WriteLine();
    return false;
}

// 問一個要開放的資料夾並存進設定。使用者沒有輸入路徑時回傳 false。
static bool AddFolderGuided(SyncConfig config)
{
    while (true)
    {
        Console.WriteLine("把要開放的資料夾從檔案總管拖進這個視窗（或貼上完整路徑），再按 Enter：");
        // 輸入已經結束（視窗被關掉、或導向的輸入讀完了）：不要一直重問
        var line = Console.ReadLine() ?? throw new InvalidOperationException("沒有輸入，已取消。");
        var input = Guided.CleanPath(line);
        if (input.Length == 0) return false;
        string path;
        try
        {
            path = SyncConfig.NormalizeFolderPath(input);
            if (!Directory.Exists(path)) throw new ArgumentException($"找不到資料夾：{path}");
        }
        catch (Exception ex) when (ex is ArgumentException or IOException or NotSupportedException or UnauthorizedAccessException)
        {
            Console.WriteLine("這個路徑不能開放：" + ex.Message);
            continue;
        }
        var existing = config.Folders.FirstOrDefault(f => f.Path.Equals(path, StringComparison.OrdinalIgnoreCase));
        var name = existing?.Name ?? Guided.SuggestName(path, config.Folders.Select(f => f.Name));
        var writable = Guided.AskYesNo("允許 AI 把改好的檔案寫回這個資料夾嗎？（覆寫前會自動備份）", true);
        var allowRun = Guided.AskYesNo("允許在這個資料夾自動建置與測試嗎？（網頁的「自主模式」需要）", false)
            && ConfirmAllowRun(name, path, writable, false);
        config.Folders.RemoveAll(f => f.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
        config.Folders.Add(new FolderConfig { Name = name, Path = path, Writable = writable, AllowRun = allowRun, Checks = existing?.Checks ?? [] });
        config.Save();
        Console.WriteLine($"已開放「{name}」→ {path}（{(writable ? "可讀寫" : "唯讀")}{(allowRun ? "，允許執行檢查指令" : "")}）");
        Console.WriteLine();
        return true;
    }
}

static void Usage() => Console.WriteLine("""
    AiLocalSync：把這台電腦上指定的資料夾開放給 AiLocal 網頁讀寫

      AiLocalSync setup --server <網址> [--name <裝置名稱>]   設定伺服器與 API Key（Key 會另外詢問，不會顯示）
      AiLocalSync add <名稱> <資料夾路徑> [--write] [--allow-run]
                                                              開放一個資料夾（預設唯讀；加 --write 才能寫入）
      AiLocalSync remove <名稱>                               取消開放
      AiLocalSync show                                        顯示目前的設定（不會顯示 Key）
      AiLocalSync run                                         連線並開始服務（不加指令時就是 run）

    讓網頁自動檢查寫出來的程式（說明見 docs\/SYNC.md）：
      AiLocalSync allow-run <名稱> [--off]                    允許（或取消）在這個資料夾執行檢查指令
      AiLocalSync check add <名稱> <檢查名稱> [--timeout 秒] [--cwd 子資料夾] -- <執行檔> [參數...]
                                                              新增自訂的檢查，例如：check add myproj build -- dotnet build
      AiLocalSync check remove <名稱> <檢查名稱>              移除自訂的檢查
      AiLocalSync check list [名稱]                           列出每個資料夾可以用的檢查
      AiLocalSync check run <名稱> <檢查名稱>                 在這台電腦直接跑一次，看結果
      AiLocalSync allow-host <主機[:埠]> [--remove]           允許網址檢查與頁面檢查連到這台主機（預設只能連本機）

    共用選項：--config <設定檔路徑>（預設 %APPDATA%\AiLocalSync\config.json）
    API Key 也可以用環境變數 AILOCAL_API_KEY 提供。
    """);

// 「--」後面是要原樣保存的指令（check add），不當成這個工具的選項
static bool BeyondSeparator(List<string> args, int index)
{
    var separator = args.IndexOf("--");
    return separator >= 0 && index > separator;
}

static string? TakeOption(List<string> args, string name)
{
    var i = args.FindIndex(a => a.Equals(name, StringComparison.OrdinalIgnoreCase));
    if (i < 0 || BeyondSeparator(args, i)) return null;
    if (i + 1 >= args.Count) throw new ArgumentException($"{name} 後面要接內容");
    var value = args[i + 1];
    args.RemoveRange(i, 2);
    return value;
}

static bool TakeFlag(List<string> args, string name)
{
    var i = args.FindIndex(a => a.Equals(name, StringComparison.OrdinalIgnoreCase));
    if (i < 0 || BeyondSeparator(args, i)) return false;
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
    var allowRun = TakeFlag(args, "--allow-run");
    var yes = TakeFlag(args, "--yes");
    if (args.Count != 2) throw new ArgumentException("用法：AiLocalSync add <名稱> <資料夾路徑> [--write] [--allow-run]");

    var name = args[0];
    if (!SyncConfig.IsValidFolderName(name))
        throw new ArgumentException("名稱只能用文字、數字、空白、- _ .，最長 40 個字");
    var path = SyncConfig.NormalizeFolderPath(args[1]);
    if (allowRun && !ConfirmAllowRun(name, path, writable, yes)) return 1;
    // 重新 add 同一個名稱：自訂的檢查留著，但「允許執行」要重新指定
    var previous = config.Folders.FirstOrDefault(f => f.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
    config.Folders.RemoveAll(f => f.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
    config.Folders.Add(new FolderConfig { Name = name, Path = path, Writable = writable, AllowRun = allowRun, Checks = previous?.Checks ?? [] });
    config.Save();
    Console.WriteLine($"已開放「{name}」→ {path}（{(writable ? "可讀寫" : "唯讀")}{(allowRun ? "，允許執行檢查指令" : "")}）");
    if (previous is { AllowRun: true } && !allowRun) Console.WriteLine("注意：這個資料夾原本允許執行檢查指令，這次沒有加 --allow-run，已經取消。");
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
    {
        Console.WriteLine($"  {f.Name}  →  {f.Path}  （{(f.Writable ? "可讀寫" : "唯讀")}；執行檢查指令：{(f.AllowRun ? "允許" : "不允許")}）");
        foreach (var (checkName, c) in f.Checks)
            Console.WriteLine($"      檢查 {checkName}：{string.Join(' ', new[] { c.Command }.Concat(c.Args))}{(f.AllowRun ? "" : "（還沒 allow-run，不會執行）")}");
    }
    Console.WriteLine($"檢查：指令逾時 {CheckService.ClampTimeout(config.CheckTimeoutSeconds)} 秒；輸出上限 {config.MaxCheckOutputChars} 字元");
    Console.WriteLine($"網址與頁面檢查可以連的主機：這台電腦自己（localhost）{string.Concat(config.AllowHosts.Select(h => "、" + h))}");
    Console.WriteLine($"頁面檢查用的瀏覽器：{PageChecker.FindBrowser(config.BrowserPath) ?? "（找不到 Edge 或 Chrome）"}");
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

    var guard = new PathGuard(config.Exclude);
    var files = new FileService(roots, limits, guard, Log, config.Backup ? Path.Combine(config.DataDirectory, "backups") : null);
    var checks = BuildCheckService(config, guard, Log);
    foreach (var f in config.Folders.Where(f => f.AllowRun))
        Log($"注意：「{f.Name}」允許執行檢查指令，網頁可以在這個資料夾執行：{string.Join("、", checks.Service.Commands(checks.Folders.First(c => c.Root.Name == f.Name)).Select(c => c.Name).DefaultIfEmpty("（目前沒有可用的檢查）"))}");
    var client = new AgentClient(config, config.GetApiKey(), files, roots, limits, Log, checks.Service, config.Folders.Where(f => f.AllowRun).Select(f => f.Name).ToList());

    using var cts = new CancellationTokenSource();
    Console.CancelKeyPress += (_, e) => { e.Cancel = true; cts.Cancel(); };
    var ok = await client.RunAsync(cts.Token);
    Log("已結束");
    return ok ? 0 : 1;
}

static (CheckService Service, List<CheckFolder> Folders) BuildCheckService(SyncConfig config, PathGuard guard, Action<string> log)
{
    var folders = config.Folders
        .Select(f => new CheckFolder(new SyncRoot(f.Name, SyncConfig.NormalizeFolderPath(f.Path), f.Writable), f.AllowRun, f.Checks))
        .ToList();
    var options = new CheckOptions
    {
        DefaultTimeoutSeconds = CheckService.ClampTimeout(config.CheckTimeoutSeconds),
        MaxOutputChars = Math.Clamp(config.MaxCheckOutputChars, 2000, 200000),
        BrowserPath = config.BrowserPath,
        PageAllowInternet = config.PageAllowInternet
    };
    return (new CheckService(folders, guard, new HostPolicy(config.AllowHosts), options, log) { AllowedHostEntries = config.AllowHosts }, folders);
}

static FolderConfig FindFolder(SyncConfig config, string name) =>
    config.Folders.FirstOrDefault(f => f.Name.Equals(name, StringComparison.OrdinalIgnoreCase))
    ?? throw new ArgumentException($"沒有名稱是「{name}」的資料夾，請先執行 AiLocalSync add");

// 開放執行指令是這個工具權限最大的設定：一定要使用者自己看過警告、輸入 yes（或明確加 --yes）才生效
static bool ConfirmAllowRun(string name, string path, bool writable, bool yes)
{
    Console.WriteLine($"""

        ※※ 請先看清楚 ※※
        你要允許網頁在「{name}」（{path}）執行檢查指令（建置、測試）。

        這等於允許 AI 寫的程式在這台電腦上執行：
          ‧ 建置與測試會執行專案裡的程式碼與建置腳本，而那些檔案{(writable ? "可以由網頁（AI）寫入" : "目前是唯讀；之後加上 --write 就可以由網頁（AI）寫入")}。
          ‧ 程式會用你現在的 Windows 帳號執行，能做你自己能做的事（讀寫你的檔案、連網路）。
          ‧ 任何拿到同一把 API Key 的人，都可以透過伺服器觸發這些檢查。
        網頁只能指定檢查的「名稱」，不能自己傳指令；可以用的檢查是內建的 dotnet build／dotnet test／npm test
        （資料夾裡有對應的專案才會出現），加上你用 AiLocalSync check add 設定的。

        只在你信任這台伺服器、而且這個資料夾裡的專案弄壞了也沒關係的情況下開啟。
        之後要取消：AiLocalSync allow-run {name} --off

        """);
    if (yes) return true;
    if (Console.IsInputRedirected)
    {
        Console.WriteLine("沒有開啟：需要你本人確認。請在終端機直接執行這個指令，或確定要略過確認時加上 --yes。");
        return false;
    }
    Console.Write("確定要開啟請輸入 yes：");
    if ((Console.ReadLine() ?? "").Trim().Equals("yes", StringComparison.OrdinalIgnoreCase)) return true;
    Console.WriteLine("沒有開啟。");
    return false;
}

static int AllowRun(SyncConfig config, List<string> args)
{
    var off = TakeFlag(args, "--off");
    var yes = TakeFlag(args, "--yes");
    if (args.Count != 1) throw new ArgumentException("用法：AiLocalSync allow-run <名稱> [--off]");
    var folder = FindFolder(config, args[0]);
    if (off)
    {
        folder.AllowRun = false;
        config.Save();
        Console.WriteLine($"已取消：「{folder.Name}」不再允許執行檢查指令。（正在執行的 AiLocalSync run 要重新啟動才會生效）");
        return 0;
    }
    if (!ConfirmAllowRun(folder.Name, folder.Path, folder.Writable, yes)) return 1;
    folder.AllowRun = true;
    config.Save();
    Console.WriteLine($"已開啟：「{folder.Name}」允許執行檢查指令。（正在執行的 AiLocalSync run 要重新啟動才會生效）");
    PrintChecks(config, folder);
    return 0;
}

static void PrintChecks(SyncConfig config, FolderConfig folder)
{
    var (service, folders) = BuildCheckService(config, new PathGuard(config.Exclude), _ => { });
    var commands = service.Commands(folders.First(f => f.Root.Name == folder.Name));
    Console.WriteLine($"「{folder.Name}」可以用的檢查{(folder.AllowRun ? "" : "（還沒 allow-run，網頁不能執行）")}：{(commands.Count == 0 ? "（沒有）" : "")}");
    foreach (var c in commands)
    {
        var found = CommandRunner.ResolveExecutable(c.Command, folder.Path) is not null;
        Console.WriteLine($"  {c.Name}  （{(c.Source == "custom" ? "自訂" : "內建")}，逾時 {c.TimeoutSeconds} 秒）  {c.Display}{(c.Cwd.Length > 0 ? $"  工作目錄：{c.Cwd}" : "")}{(found ? "" : $"  ← 找不到 {c.Command}")}");
    }
}

static async Task<int> CheckAsync(SyncConfig config, List<string> args)
{
    const string usage = "用法：AiLocalSync check add|remove|list|run …（見 AiLocalSync help）";
    if (args.Count == 0) throw new ArgumentException(usage);
    var action = args[0].ToLowerInvariant();
    args.RemoveAt(0);
    switch (action)
    {
        case "add":
        {
            // -- 後面全部是指令與它的參數，原樣保存成陣列（執行時不經過 shell）
            var split = args.IndexOf("--");
            if (split < 0 || split == args.Count - 1) throw new ArgumentException("用法：AiLocalSync check add <名稱> <檢查名稱> [--timeout 秒] [--cwd 子資料夾] -- <執行檔> [參數...]");
            var command = args.Skip(split + 1).ToList();
            var head = args.Take(split).ToList();
            var timeoutText = TakeOption(head, "--timeout");
            var cwd = TakeOption(head, "--cwd");
            if (head.Count != 2) throw new ArgumentException("用法：AiLocalSync check add <名稱> <檢查名稱> [--timeout 秒] [--cwd 子資料夾] -- <執行檔> [參數...]");
            var folder = FindFolder(config, head[0]);
            if (!SyncConfig.IsValidCheckName(head[1])) throw new ArgumentException("檢查名稱只能用英文字母、數字、- _ .，最長 40 個字");
            int? timeout = null;
            if (timeoutText is not null)
            {
                if (!int.TryParse(timeoutText, out var seconds) || seconds is < 5 or > 1800) throw new ArgumentException("--timeout 要是 5～1800 的秒數");
                timeout = seconds;
            }
            if (!string.IsNullOrEmpty(cwd))
            {
                var full = new PathGuard(config.Exclude).Resolve(folder.Path, cwd, out var normalized);
                if (!Directory.Exists(full)) throw new ArgumentException($"--cwd 指定的資料夾不存在：{cwd}");
                cwd = normalized;
            }
            if (CommandRunner.ResolveExecutable(command[0], folder.Path) is not { } executable)
                Console.WriteLine($"注意：現在找不到「{command[0]}」（不在 PATH 裡，或檔案不存在），執行時會失敗。");
            else if (CommandRunner.IsBatchFile(executable) && command.Skip(1).Any(a => !CommandRunner.IsSafeBatchArgument(a)))
                throw new ArgumentException("批次檔（.cmd、.bat）的參數不可以包含 \" % ^ & | < > ! ( ) 這些字元");
            foreach (var existing in folder.Checks.Keys.Where(k => k.Equals(head[1], StringComparison.OrdinalIgnoreCase)).ToList()) folder.Checks.Remove(existing);
            folder.Checks[head[1]] = new CheckCommandConfig { Command = command[0], Args = command.Skip(1).ToList(), Cwd = string.IsNullOrEmpty(cwd) ? null : cwd, TimeoutSeconds = timeout };
            config.Save();
            Console.WriteLine($"已設定「{folder.Name}」的檢查 {head[1]}。（正在執行的 AiLocalSync run 要重新啟動才會生效）");
            if (!folder.AllowRun) Console.WriteLine($"這個資料夾還沒有允許執行指令，網頁還不能用。要開啟請執行：AiLocalSync allow-run {folder.Name}");
            return 0;
        }
        case "remove":
        {
            if (args.Count != 2) throw new ArgumentException("用法：AiLocalSync check remove <名稱> <檢查名稱>");
            var folder = FindFolder(config, args[0]);
            var keys = folder.Checks.Keys.Where(k => k.Equals(args[1], StringComparison.OrdinalIgnoreCase)).ToList();
            if (keys.Count == 0) { Console.WriteLine($"「{folder.Name}」沒有自訂的檢查 {args[1]}（內建的檢查不能個別移除）"); return 1; }
            foreach (var k in keys) folder.Checks.Remove(k);
            config.Save();
            Console.WriteLine($"已移除「{folder.Name}」的檢查 {args[1]}");
            return 0;
        }
        case "list":
        {
            if (args.Count > 1) throw new ArgumentException("用法：AiLocalSync check list [名稱]");
            foreach (var folder in args.Count == 1 ? [FindFolder(config, args[0])] : config.Folders) PrintChecks(config, folder);
            return 0;
        }
        case "run":
        {
            // 使用者自己在這台電腦執行，不需要 allow-run（那是給網頁的開關）
            if (args.Count != 2) throw new ArgumentException("用法：AiLocalSync check run <名稱> <檢查名稱>");
            var folder = FindFolder(config, args[0]);
            var copy = new FolderConfig { Name = folder.Name, Path = folder.Path, Writable = folder.Writable, AllowRun = true, Checks = folder.Checks };
            var local = new SyncConfig { Folders = [copy], Exclude = config.Exclude, AllowHosts = config.AllowHosts, CheckTimeoutSeconds = config.CheckTimeoutSeconds, MaxCheckOutputChars = config.MaxCheckOutputChars, BrowserPath = config.BrowserPath, PageAllowInternet = config.PageAllowInternet };
            var (service, _) = BuildCheckService(local, new PathGuard(config.Exclude), _ => { });
            using var cts = new CancellationTokenSource();
            Console.CancelKeyPress += (_, e) => { e.Cancel = true; cts.Cancel(); };
            var request = System.Text.Json.JsonSerializer.SerializeToElement(new { id = "local", op = "check", root = folder.Name, checks = new[] { new { type = "command", name = args[1] } } });
            var reply = await service.DispatchAsync(request, cts.Token);
            if (reply["ok"]?.GetValue<bool>() != true) { Console.WriteLine("錯誤：" + reply["error"]); return 1; }
            var result = reply["result"]!["results"]![0]!;
            Console.WriteLine($"$ {result["command"]}");
            Console.WriteLine(result["output"]?.ToString());
            Console.WriteLine($"→ {(result["passed"]!.GetValue<bool>() ? "通過" : "沒有通過")}：{result["message"]}（{result["durationMs"]} ms）");
            return result["passed"]!.GetValue<bool>() ? 0 : 1;
        }
        default: throw new ArgumentException(usage);
    }
}

static int AllowHost(SyncConfig config, List<string> args)
{
    var remove = TakeFlag(args, "--remove");
    if (args.Count != 1) throw new ArgumentException("用法：AiLocalSync allow-host <主機[:埠]> [--remove]");
    if (!HostPolicy.TryParseEntry(args[0], out var host, out var port))
        throw new ArgumentException("請輸入主機名稱或 IP，可以加「:埠」，例如 192.168.1.20:5000（不要加 http:// 或路徑）");
    var entry = HostPolicy.FormatEntry(host, port);
    var had = config.AllowHosts.RemoveAll(h => h.Equals(entry, StringComparison.OrdinalIgnoreCase)) > 0;
    if (remove)
    {
        if (!had) { Console.WriteLine($"允許清單裡沒有 {entry}"); return 1; }
        config.Save();
        Console.WriteLine($"已從允許清單移除 {entry}");
        return 0;
    }
    if (HostPolicy.IsLoopbackHost(host)) { Console.WriteLine("這台電腦自己（localhost、127.0.0.1）本來就允許，不用加。"); return 0; }
    config.AllowHosts.Add(entry);
    config.Save();
    Console.WriteLine($"已允許 {entry}：網頁可以要求這台電腦對它發 HTTP 請求、用瀏覽器開它的頁面，並看到回應的內容。");
    Console.WriteLine("只加你自己的開發伺服器；不要加路由器、NAS、公司內部系統這類位址。（正在執行的 AiLocalSync run 要重新啟動才會生效）");
    return 0;
}
