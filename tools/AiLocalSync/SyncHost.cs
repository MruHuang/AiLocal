namespace AiLocalSync;

/// <summary>依設定檔建立檔案服務、檢查服務與連線；命令列工具與桌面版共用。</summary>
public static class SyncHost
{
    public static (CheckService Service, List<CheckFolder> Folders) BuildCheckService(SyncConfig config, PathGuard guard, Action<string> log)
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

    /// <summary>建立連到閘道的用戶端。資料夾清單在建立時就固定，設定有變動要重新建立一個。</summary>
    public static AgentClient CreateClient(SyncConfig config, Action<string> log)
    {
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
        var guard = new PathGuard(config.Exclude);
        var files = new FileService(roots, limits, guard, log, config.Backup ? Path.Combine(config.DataDirectory, "backups") : null);
        var checks = BuildCheckService(config, guard, log);
        return new AgentClient(config, config.GetApiKey(), files, roots, limits, log, checks.Service,
            config.Folders.Where(f => f.AllowRun).Select(f => f.Name).ToList(),
            new MediaService(roots, guard, config.Server, config.GetApiKey(), log), new AppService(checks.Folders, log));
    }
}
