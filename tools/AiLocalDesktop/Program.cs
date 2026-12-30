using AiLocalSync;

namespace AiLocalDesktop;

internal static class Program
{
    public const string AppName = "AiLocal";

    [STAThread]
    private static int Main()
    {
        ApplicationConfiguration.Initialize();
        // 同一個使用者只開一個視窗：兩個視窗會用同一個裝置代號連線，互相把對方擠下線
        using var single = new Mutex(true, "AiLocalDesktop-" + Environment.UserName, out var first);
        if (!first)
        {
            MessageBox.Show("AiLocal 已經開著了，請看工作列。", AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        }
        try
        {
            var config = SyncConfig.Load(ConfigPath);
            var exe = Environment.ProcessPath ?? "";
            long payloadStart = -1;
            // 從網頁下載的執行檔後面附有伺服器位址與 API Key：套用後 Key 加密存在這台電腦
            var setup = exe.Length > 0 ? EmbeddedSetup.Read(exe, out payloadStart) : null;
            if (setup is not null) Guided.ApplyEmbedded(config, setup);
            if (config.Server.Length == 0)
            {
                using var form = new SetupForm();
                if (form.ShowDialog() != DialogResult.OK) return 1;
                config.Server = form.Server;
                config.SetApiKey(form.ApiKey);
                config.Save();
            }
            // 把不含 Key 的副本放到固定位置並建立桌面捷徑，之後從捷徑開
            if (exe.Length > 0) Guided.InstallCopy(exe, payloadStart, _ => { }, AppName, "AiLocal 桌面版");
            Application.Run(new MainForm(config));
            return 0;
        }
        catch (Exception ex) when (ex is ArgumentException or InvalidOperationException or IOException or UnauthorizedAccessException or System.Text.Json.JsonException)
        {
            MessageBox.Show("無法啟動：" + ex.Message, AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    /// <summary>設定檔和 AiLocalSync 分開（各有自己的裝置代號）；AILOCALDESKTOP_CONFIG 是給自動測試用的。</summary>
    public static string ConfigPath =>
        Environment.GetEnvironmentVariable("AILOCALDESKTOP_CONFIG") is { Length: > 0 } env
            ? env
            : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "AiLocalDesktop", "config.json");
}

/// <summary>沒有附帶設定時（不是從網頁下載的）問伺服器位址與 API Key。</summary>
internal sealed class SetupForm : Form
{
    private readonly TextBox _server = new() { Width = 360, PlaceholderText = "http://192.168.1.10:8686" };
    private readonly TextBox _key = new() { Width = 360, UseSystemPasswordChar = true };

    public string Server => _server.Text.Trim().TrimEnd('/');
    public string ApiKey => _key.Text.Trim();

    public SetupForm()
    {
        Text = "AiLocal：連線設定";
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = MinimizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        AutoSize = true;
        AutoSizeMode = AutoSizeMode.GrowAndShrink;
        Padding = new Padding(16);
        var ok = new Button { Text = "連線", AutoSize = true, DialogResult = DialogResult.None };
        var cancel = new Button { Text = "取消", AutoSize = true, DialogResult = DialogResult.Cancel };
        ok.Click += (_, _) =>
        {
            try
            {
                AgentClient.AgentUri(Server);
                DialogResult = DialogResult.OK;
            }
            catch (Exception ex) when (ex is ArgumentException or UriFormatException)
            {
                MessageBox.Show(this, "伺服器位址不正確：" + ex.Message, Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        };
        var buttons = new FlowLayoutPanel { FlowDirection = FlowDirection.RightToLeft, AutoSize = true, Dock = DockStyle.Fill };
        buttons.Controls.Add(cancel);
        buttons.Controls.Add(ok);
        var panel = new TableLayoutPanel { ColumnCount = 1, AutoSize = true, Dock = DockStyle.Fill };
        panel.Controls.Add(new Label { Text = "從 AiLocal 網頁的「連接我的電腦」下載，就不用填這些。", AutoSize = true, Margin = new Padding(3, 3, 3, 12) });
        panel.Controls.Add(new Label { Text = "伺服器位址", AutoSize = true });
        panel.Controls.Add(_server);
        panel.Controls.Add(new Label { Text = "API Key", AutoSize = true, Margin = new Padding(3, 10, 3, 0) });
        panel.Controls.Add(_key);
        panel.Controls.Add(buttons);
        Controls.Add(panel);
        AcceptButton = ok;
        CancelButton = cancel;
    }
}
