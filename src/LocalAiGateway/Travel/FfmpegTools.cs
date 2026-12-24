using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LocalAiGateway.Travel;

public sealed class FfmpegException(string detail) : Exception("FFmpeg 執行失敗：" + detail);

/// <summary>尋找並執行 ffmpeg / ffprobe（一律用 ArgumentList，不經過命令列殼層）。</summary>
public sealed class FfmpegTools
{
    private readonly TravelOptions _options;
    private readonly SemaphoreSlim _detect = new(1, 1);
    private bool? _zscale;
    private bool? _nvenc;
    private string? _version;

    public FfmpegTools(TravelOptions options)
    {
        _options = options;
        (FfmpegPath, FfprobePath) = Resolve(options.FfmpegPath);
    }

    public string? FfmpegPath { get; }
    public string? FfprobePath { get; }
    public bool Available => FfmpegPath is not null && FfprobePath is not null;

    private static (string?, string?) Resolve(string configured)
    {
        var dirs = new List<string>();
        if (!string.IsNullOrWhiteSpace(configured))
        {
            var c = Environment.ExpandEnvironmentVariables(configured.Trim());
            dirs.Add(File.Exists(c) ? Path.GetDirectoryName(Path.GetFullPath(c))! : c);
        }
        var baseDir = AppContext.BaseDirectory;
        dirs.Add(Path.Combine(baseDir, "ffmpeg", "bin"));
        dirs.Add(Path.GetFullPath(Path.Combine(baseDir, "..", "ffmpeg", "bin"))); // C:\AiLocal\ffmpeg\bin
        dirs.AddRange((Environment.GetEnvironmentVariable("PATH") ?? "")
            .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

        foreach (var dir in dirs)
        {
            try
            {
                var ff = Path.Combine(dir, "ffmpeg.exe");
                var fp = Path.Combine(dir, "ffprobe.exe");
                if (File.Exists(ff) && File.Exists(fp)) return (ff, fp);
            }
            catch (ArgumentException) { /* PATH 中的無效路徑 */ }
        }
        return (null, null);
    }

    public sealed record RunResult(int ExitCode, string StdOut, string StdErrTail);

    public async Task<RunResult> RunAsync(string exe, IEnumerable<string> args, string? workDir, CancellationToken ct,
        Action<string>? onStdOutLine = null, bool captureStdOut = true)
    {
        var psi = new ProcessStartInfo(exe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        if (workDir is not null) psi.WorkingDirectory = workDir;
        foreach (var a in args) psi.ArgumentList.Add(a);

        using var proc = new Process { StartInfo = psi };
        var stdout = new StringBuilder();
        var stderr = new Queue<string>();
        proc.OutputDataReceived += (_, e) =>
        {
            if (e.Data is null) return;
            onStdOutLine?.Invoke(e.Data);
            if (captureStdOut) lock (stdout) stdout.AppendLine(e.Data);
        };
        proc.ErrorDataReceived += (_, e) =>
        {
            if (e.Data is null) return;
            lock (stderr)
            {
                stderr.Enqueue(e.Data);
                while (stderr.Count > 30) stderr.Dequeue();
            }
        };

        proc.Start();
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();
        using (ct.Register(() =>
        {
            try { if (!proc.HasExited) proc.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) { /* 已結束 */ }
        }))
        {
            await proc.WaitForExitAsync(CancellationToken.None);
        }
        proc.WaitForExit(); // 確保輸出事件都處理完
        ct.ThrowIfCancellationRequested();

        string tail;
        lock (stderr) tail = string.Join('\n', stderr);
        lock (stdout) return new RunResult(proc.ExitCode, stdout.ToString(), tail);
    }

    /// <summary>執行 ffmpeg 轉檔，並依 -progress 輸出回報 0~1 的進度。</summary>
    public async Task EncodeAsync(IEnumerable<string> args, string workDir, double expectedSeconds,
        Action<double>? onProgress, CancellationToken ct)
    {
        var full = new List<string> { "-hide_banner", "-nostdin", "-loglevel", "error", "-y", "-progress", "pipe:1", "-nostats" };
        full.AddRange(args);
        var result = await RunAsync(FfmpegPath!, full, workDir, ct, line =>
        {
            if (onProgress is null || expectedSeconds <= 0) return;
            if (line.StartsWith("out_time_us=", StringComparison.Ordinal) &&
                long.TryParse(line.AsSpan(12), NumberStyles.Integer, CultureInfo.InvariantCulture, out var us))
                onProgress(Math.Clamp(us / 1_000_000.0 / expectedSeconds, 0, 1));
        }, captureStdOut: false);
        if (result.ExitCode != 0) throw new FfmpegException(LastLines(result.StdErrTail, 6));
    }

    public async Task<JsonDocument> ProbeAsync(string file, CancellationToken ct)
    {
        var r = await RunAsync(FfprobePath!, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", file], null, ct);
        if (r.ExitCode != 0) throw new FfmpegException(LastLines(r.StdErrTail, 4));
        return JsonDocument.Parse(r.StdOut);
    }

    /// <summary>是否有 zscale 濾鏡（HDR 轉 SDR 需要）。</summary>
    public async Task<bool> HasZscaleAsync(CancellationToken ct)
    {
        if (_zscale is bool known) return known;
        await _detect.WaitAsync(ct);
        try
        {
            if (_zscale is null)
            {
                var r = await RunAsync(FfmpegPath!, ["-hide_banner", "-filters"], null, ct);
                _zscale = Regex.IsMatch(r.StdOut, @"\szscale\s");
            }
            return _zscale.Value;
        }
        finally { _detect.Release(); }
    }

    /// <summary>實際試編一小段，確認 NVENC 可用（需要 NVIDIA 顯示卡與足夠新的驅動程式）。</summary>
    public async Task<bool> HasNvencAsync(CancellationToken ct)
    {
        if (!_options.UseNvenc) return false;
        if (_nvenc is bool known) return known;
        await _detect.WaitAsync(ct);
        try
        {
            if (_nvenc is null)
            {
                var r = await RunAsync(FfmpegPath!, ["-hide_banner", "-nostdin", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=black:s=320x240:d=0.2", "-c:v", "h264_nvenc", "-f", "null", "-"], null, ct);
                _nvenc = r.ExitCode == 0;
            }
            return _nvenc.Value;
        }
        finally { _detect.Release(); }
    }

    public async Task<string?> VersionAsync(CancellationToken ct)
    {
        if (_version is not null) return _version;
        var r = await RunAsync(FfmpegPath!, ["-hide_banner", "-version"], null, ct);
        _version = r.StdOut.Split('\n').FirstOrDefault()?.Trim();
        return _version;
    }

    // 失敗時最後幾行多半是連帶訊息（Task finished with error…），真正的原因在更前面
    private static readonly string[] Noise =
    [
        "Task finished with error", "Terminating thread with error", "Last message repeated",
        "Nothing was written into output file", "Could not open encoder before EOF", "Error while filtering",
        "Error while processing the decoded data", "Conversion failed"
    ];

    private static string LastLines(string text, int count)
    {
        var lines = text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (lines.Length == 0) return "（沒有錯誤訊息）";
        var useful = lines.Where(l => !Noise.Any(n => l.Contains(n, StringComparison.OrdinalIgnoreCase))).ToArray();
        return string.Join(" / ", (useful.Length > 0 ? useful : lines).TakeLast(count)
            .Select(l => Regex.Replace(l, @" @ (0x)?[0-9A-Fa-f]+\]", "]")));
    }
}
