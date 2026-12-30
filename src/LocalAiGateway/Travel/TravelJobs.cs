using System.Collections.Concurrent;

namespace LocalAiGateway.Travel;

/// <summary>工作執行中回報進度與紀錄；網頁輪詢專案即可看到。</summary>
public sealed class JobContext(TravelProject project, CancellationToken token)
{
    public CancellationToken Token { get; } = token;

    public void Update(double progress, string message)
    {
        lock (project)
        {
            if (project.Job is null) return;
            if (progress >= 0) project.Job.Progress = Math.Round(Math.Clamp(progress, 0, 1), 3); // 負數：只換訊息，進度不動
            project.Job.Message = message;
        }
    }

    public void Log(string line)
    {
        lock (project)
        {
            if (project.Job is null) return;
            project.Job.Log.Add($"{DateTime.Now:HH:mm:ss} {line}");
            if (project.Job.Log.Count > 100) project.Job.Log.RemoveRange(0, project.Job.Log.Count - 100);
        }
    }
}

/// <summary>
/// 背景工作佇列：分析、產生腳本、輸出影片都很吃 GPU/CPU，全伺服器同一時間只跑一個，其餘排隊。
/// </summary>
public sealed class TravelJobs(TravelStore store, RequestLog fileLog, ILogger<TravelJobs> logger)
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly ConcurrentDictionary<string, CancellationTokenSource> _running = new();

    public bool IsBusy(string projectId) => _running.ContainsKey(projectId);

    public bool TryStart(TravelProject p, string kind, Func<JobContext, Task> work)
    {
        var cts = new CancellationTokenSource();
        if (!_running.TryAdd(p.Id, cts))
        {
            cts.Dispose();
            return false;
        }
        lock (p) p.Job = new JobState { Kind = kind, Status = "queued", Message = "排隊中…", Started = DateTimeOffset.Now };
        store.Save(p);
        _ = Task.Run(() => RunAsync(p, kind, work, cts));
        return true;
    }

    public bool Cancel(string projectId)
    {
        if (!_running.TryGetValue(projectId, out var cts)) return false;
        try { cts.Cancel(); }
        catch (ObjectDisposedException) { /* 剛好結束 */ }
        return true;
    }

    private async Task RunAsync(TravelProject p, string kind, Func<JobContext, Task> work, CancellationTokenSource cts)
    {
        var ctx = new JobContext(p, cts.Token);
        var status = "done";
        string? error = null;
        try
        {
            if (_gate.CurrentCount == 0) ctx.Update(0, "排隊中：其他專案正在處理，完成後會自動開始");
            await _gate.WaitAsync(cts.Token);
            try
            {
                lock (p)
                {
                    p.Job!.Status = "running";
                    p.Job.Message = "開始處理…";
                }
                fileLog.Write($"travel {p.Id} {kind} start");
                await work(ctx);
            }
            finally
            {
                _gate.Release();
            }
        }
        catch (OperationCanceledException) when (cts.IsCancellationRequested)
        {
            status = "canceled";
            error = "已取消";
        }
        catch (Exception ex) when (ex is TravelException or FfmpegException or TimeoutException or InvalidOperationException)
        {
            status = "error";
            error = ex.Message;
        }
        catch (Exception ex)
        {
            status = "error";
            error = "發生未預期的錯誤：" + ex.Message;
            logger.LogError(ex, "旅遊剪輯工作失敗 {Project} {Kind}", p.Id, kind);
        }
        finally
        {
            lock (p)
            {
                if (p.Job is not null)
                {
                    p.Job.Status = status;
                    p.Job.Error = error;
                    p.Job.Finished = DateTimeOffset.Now;
                    if (status == "done") p.Job.Progress = 1;
                }
            }
            try { store.Save(p); }
            catch (IOException ex) { logger.LogWarning(ex, "儲存專案 {Project} 失敗", p.Id); }
            fileLog.Write($"travel {p.Id} {kind} {status}{(error is null ? "" : " " + error)}");
            _running.TryRemove(p.Id, out _);
            cts.Dispose();
        }
    }
}
