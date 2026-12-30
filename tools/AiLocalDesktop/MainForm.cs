using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using AiLocalSync;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace AiLocalDesktop;

/// <summary>
/// 主視窗：用 WebView2 開伺服器的網頁，並在背景連到閘道（和 AiLocalSync 相同的連線），讓網頁能讀寫這台電腦上使用者選的資料夾。
/// 網頁用 window.chrome.webview.postMessage 送 { id, op }，這裡回 { id, ok, … }；只接受伺服器那個來源的頁面。
/// </summary>
internal sealed class MainForm : Form
{
    private readonly SyncConfig _config;
    private readonly Uri _server;
    private readonly WebView2 _web = new() { Dock = DockStyle.Fill };
    private readonly object _logLock = new();
    private CancellationTokenSource? _agentCts;
    private Task _agentTask = Task.CompletedTask;
    private TaskCompletionSource _connected = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private string _lastLog = "";

    public MainForm(SyncConfig config)
    {
        _config = config;
        _server = new Uri(config.Server.TrimEnd('/') + "/");
        Text = Program.AppName;
        StartPosition = FormStartPosition.CenterScreen;
        var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1280, 800);
        Size = new Size(Math.Min(1360, area.Width - 40), Math.Min(900, area.Height - 40));
        MinimumSize = new Size(420, 480);
        try { Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath ?? ""); } catch (Exception) { /* 沒有圖示也能用 */ }
        Controls.Add(_web);
        Load += async (_, _) => await InitAsync();
        FormClosed += (_, _) => _agentCts?.Cancel();
    }

    private async Task InitAsync()
    {
        try
        {
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(_config.DataDirectory, "WebView2"));
            await _web.EnsureCoreWebView2Async(env);
        }
        catch (Exception ex) when (ex is WebView2RuntimeNotFoundException or DllNotFoundException or System.Runtime.InteropServices.COMException)
        {
            MessageBox.Show(this, "這台電腦沒有 Microsoft Edge WebView2 Runtime（Windows 11 內建；Windows 10 可以到 Microsoft 網站搜尋「WebView2 Runtime」安裝）。\n\n" + ex.Message,
                Program.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            Close();
            return;
        }
        var core = _web.CoreWebView2;
        core.Settings.IsStatusBarEnabled = false;
        core.WebMessageReceived += OnWebMessage;
        // 視窗裡只開伺服器的網頁；其他網址（回答裡的連結、聯網搜尋的來源）交給預設瀏覽器
        core.NavigationStarting += (_, e) =>
        {
            if (IsServer(e.Uri) || e.Uri.StartsWith("about:", StringComparison.OrdinalIgnoreCase) || e.Uri.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) return;
            e.Cancel = true;
            OpenExternal(e.Uri);
        };
        core.NewWindowRequested += (_, e) =>
        {
            e.Handled = true;
            if (IsServer(e.Uri)) core.Navigate(e.Uri);
            else OpenExternal(e.Uri);
        };
        core.NavigationCompleted += (_, e) =>
        {
            if (e.IsSuccess) return;
            // 舊版伺服器沒有 desktop.html：直接開首頁（少了自動帶入 Key 與資料夾功能）
            if (e.HttpStatusCode == 404 && core.Source.EndsWith("/desktop.html", StringComparison.OrdinalIgnoreCase)) { core.Navigate(new Uri(_server, "index.html").ToString()); return; }
            if (e.HttpStatusCode >= 400 || e.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled) return;
            core.NavigateToString($$"""
                <!doctype html><meta charset="utf-8"><title>AiLocal</title>
                <body style="font-family:'Microsoft JhengHei',sans-serif;max-width:560px;margin:80px auto;line-height:1.7">
                <h2>連不上 AiLocal 伺服器</h2>
                <p>{{System.Net.WebUtility.HtmlEncode(_server.GetLeftPart(UriPartial.Authority))}}</p>
                <p>請確認這台電腦的網路，以及伺服器有沒有開機。（{{e.WebErrorStatus}}）</p>
                <p><a href="{{System.Net.WebUtility.HtmlEncode(new Uri(_server, "desktop.html").ToString())}}">重試</a></p>
                """);
        };
        StartAgent();
        core.Navigate(new Uri(_server, "desktop.html").ToString());
    }

    private bool IsServer(string uri) =>
        Uri.TryCreate(uri, UriKind.Absolute, out var u) && Uri.Compare(u, _server, UriComponents.SchemeAndServer, UriFormat.Unescaped, StringComparison.OrdinalIgnoreCase) == 0;

    private static void OpenExternal(string uri)
    {
        if (!Uri.TryCreate(uri, UriKind.Absolute, out var u) || (u.Scheme != Uri.UriSchemeHttp && u.Scheme != Uri.UriSchemeHttps)) return;
        try { Process.Start(new ProcessStartInfo(u.ToString()) { UseShellExecute = true }); } catch (Exception) { /* 沒有預設瀏覽器 */ }
    }

    private void Log(string line)
    {
        var text = $"{DateTime.Now:HH:mm:ss} {line}";
        lock (_logLock)
        {
            _lastLog = line;
            try
            {
                var dir = Path.Combine(_config.DataDirectory, "logs");
                Directory.CreateDirectory(dir);
                File.AppendAllText(Path.Combine(dir, $"desktop-{DateTime.Now:yyyyMMdd}.log"), text + Environment.NewLine, new UTF8Encoding(false));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { /* 紀錄寫不進去不影響使用 */ }
        }
    }

    /// <summary>（重新）連到閘道。資料夾清單在連線時送出，所以清單有變就要重連。沒有資料夾時不連線。</summary>
    private void StartAgent()
    {
        _agentCts?.Cancel();
        var previous = _agentTask;
        var signal = _connected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        if (_config.Folders.Count == 0) return;
        var cts = _agentCts = new CancellationTokenSource();
        _agentTask = Task.Run(async () =>
        {
            try
            {
                await Task.WhenAny(previous, Task.Delay(3000)); // 等上一條連線關掉，免得被當成重複連線
                var client = SyncHost.CreateClient(_config, Log);
                client.OnConnected = () => signal.TrySetResult();
                if (!await client.RunAsync(cts.Token)) signal.TrySetException(new InvalidOperationException(_lastLog));
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                Log("連線失敗：" + ex.Message);
                signal.TrySetException(ex);
            }
        });
    }

    private async void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        // 只回應伺服器來源的最上層頁面（回覆裡有 API Key）；自主模式的沙箱頁面在 iframe 裡，訊息不會到這裡
        if (!IsServer(e.Source)) return;
        JsonNode? id = null;
        try
        {
            var message = JsonNode.Parse(e.WebMessageAsJson) as JsonObject;
            if (message is null) return;
            id = message["id"]?.DeepClone();
            var reply = (message["op"]?.ToString() ?? "") switch
            {
                "hello" => Hello(),
                "ready" => await ReadyAsync(),
                "pickFolder" => await PickFolderAsync(message["readOnly"]?.GetValueKind() == JsonValueKind.True),
                "removeFolder" => RemoveFolder(message["name"]?.ToString() ?? ""),
                var op => throw new ArgumentException("不支援的操作：" + op)
            };
            reply["id"] = id;
            reply["ok"] = true;
            Post(reply);
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or IOException or UnauthorizedAccessException or JsonException or TimeoutException or NotSupportedException)
        {
            Post(new JsonObject { ["id"] = id, ["ok"] = false, ["error"] = ex.Message });
        }
    }

    private void Post(JsonObject reply)
    {
        if (IsDisposed || _web.CoreWebView2 is null) return;
        _web.CoreWebView2.PostWebMessageAsJson(reply.ToJsonString());
    }

    private JsonObject Hello() => new()
    {
        ["desktop"] = true,
        ["version"] = typeof(MainForm).Assembly.GetName().Version?.ToString(3),
        ["deviceId"] = _config.DeviceId,
        ["deviceName"] = _config.DeviceName,
        ["apiKey"] = _config.GetApiKey() ?? "",
        ["connected"] = _connected.Task.IsCompletedSuccessfully,
        ["folders"] = new JsonArray(_config.Folders.Select(FolderJson).ToArray())
    };

    /// <summary>等背景連線連上伺服器（最多 25 秒）再回覆和 hello 相同的內容；網頁啟動時要接回上次的資料夾，得先等這個。</summary>
    private async Task<JsonObject> ReadyAsync()
    {
        if (_config.Folders.Count > 0)
        {
            var connected = _connected.Task;
            if (await Task.WhenAny(connected, Task.Delay(TimeSpan.FromSeconds(25))) == connected && connected.IsFaulted)
                _ = connected.Exception; // 連線被拒絕：照樣回覆，connected 是 false
        }
        return Hello();
    }

    private static JsonNode FolderJson(FolderConfig f) => new JsonObject
    {
        ["name"] = f.Name, ["path"] = f.Path, ["writable"] = f.Writable, ["allowRun"] = f.AllowRun
    };

    /// <summary>用系統的資料夾選擇視窗選一個資料夾，問清楚權限後開放，等連線好了才回覆。使用者取消時回 cancelled。</summary>
    /// <remarks>readOnly：旅遊剪輯匯入照片與影片用的，只需要讀，所以不問權限、開放成唯讀（0.2.0 起）。</remarks>
    private async Task<JsonObject> PickFolderAsync(bool readOnly = false)
    {
        // AILOCALDESKTOP_PICK、AILOCALDESKTOP_PICK_RUN 是給自動測試用的（不跳視窗）
        var test = Environment.GetEnvironmentVariable("AILOCALDESKTOP_PICK");
        string? picked = test is { Length: > 0 } ? test : null;
        if (picked is null)
        {
            using var dialog = new FolderBrowserDialog
            {
                Description = readOnly ? "選擇放照片與影片的資料夾（只會讀取，不會修改）" : "選擇要讓 AI 讀寫的專案資料夾",
                UseDescriptionForTitle = true,
                ShowNewFolderButton = true,
                InitialDirectory = _config.Folders.LastOrDefault()?.Path ?? ""
            };
            if (dialog.ShowDialog(this) != DialogResult.OK) return new JsonObject { ["cancelled"] = true };
            picked = dialog.SelectedPath;
        }
        var path = SyncConfig.NormalizeFolderPath(picked);
        if (!Directory.Exists(path)) throw new ArgumentException("找不到資料夾：" + path);

        var folder = _config.Folders.FirstOrDefault(f => f.Path.Equals(path, StringComparison.OrdinalIgnoreCase));
        if (readOnly && folder is null)
        {
            folder = new FolderConfig { Name = Guided.SuggestName(path, _config.Folders.Select(f => f.Name)), Path = path, Writable = false, AllowRun = false };
            _config.Folders.Add(folder);
            _config.Save();
            StartAgent();
        }
        else if (!readOnly && (folder is null || !folder.Writable))
        {
            var allowRun = test is { Length: > 0 } ? Environment.GetEnvironmentVariable("AILOCALDESKTOP_PICK_RUN") == "1" : AskPermission(path);
            if (allowRun is null) return new JsonObject { ["cancelled"] = true };
            if (folder is null)
            {
                folder = new FolderConfig { Name = Guided.SuggestName(path, _config.Folders.Select(f => f.Name)), Path = path };
                _config.Folders.Add(folder);
            }
            folder.Writable = true;
            folder.AllowRun = allowRun.Value;
            _config.Save();
            StartAgent();
        }
        else if (!_connected.Task.IsCompletedSuccessfully && (_agentCts is null || _connected.Task.IsCompleted))
        {
            StartAgent(); // 之前連線失敗過：再試一次
        }

        var connected = _connected.Task;
        if (await Task.WhenAny(connected, Task.Delay(TimeSpan.FromSeconds(25))) != connected)
            throw new TimeoutException("連不上伺服器，請確認網路後再試一次。" + (_lastLog.Length > 0 ? "（" + _lastLog + "）" : ""));
        await connected; // 連線被拒絕時丟出原因
        return new JsonObject { ["folder"] = FolderJson(folder!), ["deviceId"] = _config.DeviceId, ["deviceName"] = _config.DeviceName };
    }

    /// <summary>問使用者要給多少權限。回傳是否允許執行建置與測試；取消時是 null。</summary>
    private bool? AskPermission(string path)
    {
        var both = new TaskDialogCommandLinkButton("允許讀寫，也允許建置、測試與啟動專案（建議）",
            "AI 改完會自己執行建置與測試來確認，也能把寫好的網站跑起來讓你直接使用（需要時自動下載免安裝的 Node.js）。這等於讓 AI 寫的程式在這台電腦上執行，請只用在你信任、而且有備份或版本控制的專案。");
        var write = new TaskDialogCommandLinkButton("只允許讀寫檔案", "AI 可以讀取與修改檔案，但不會執行任何程式。");
        var cancel = TaskDialogButton.Cancel;
        var page = new TaskDialogPage
        {
            Caption = Program.AppName,
            Heading = "讓 AI 讀寫這個資料夾？",
            Text = path + "\n\nAI 可以讀取、新增與修改裡面的檔案；每次修改前，原本的內容會備份在 " + Path.Combine(_config.DataDirectory, "backups") + "。",
            Icon = TaskDialogIcon.Shield,
            Buttons = { both, write, cancel },
            DefaultButton = both
        };
        var result = TaskDialog.ShowDialog(this, page);
        if (result == both) return true;
        if (result == write) return false;
        return null;
    }

    private JsonObject RemoveFolder(string name)
    {
        var removed = _config.Folders.RemoveAll(f => f.Name.Equals(name, StringComparison.OrdinalIgnoreCase));
        if (removed > 0)
        {
            _config.Save();
            StartAgent();
        }
        return new JsonObject { ["removed"] = removed };
    }
}
