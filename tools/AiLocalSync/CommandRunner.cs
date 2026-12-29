using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace AiLocalSync;

public sealed record CommandResult(int? ExitCode, bool TimedOut, bool Canceled, long DurationMs, string Output, bool OutputTruncated, string? StartError);

/// <summary>
/// 執行一個檢查用的指令：執行檔加參數陣列（不經過 shell 組字串）、工作目錄固定、有逾時、輸出有上限。
/// 逾時或結束時用 Windows Job Object 把整棵子程序樹一起結束，不留下背景程序。
/// </summary>
public static partial class CommandRunner
{
    private static readonly string[] Extensions = [".exe", ".com", ".cmd", ".bat"];

    /// <summary>
    /// 把設定裡的指令換成執行檔的完整路徑。只有名稱時只找 PATH（不找工作目錄，避免資料夾裡被放了同名的檔案）；
    /// 有路徑分隔符號的相對路徑以資料夾為準，而且不能跑到資料夾外面。找不到時回傳 null。
    /// </summary>
    public static string? ResolveExecutable(string command, string root, string? pathVariable = null)
    {
        if (string.IsNullOrWhiteSpace(command) || command.IndexOfAny(['"', '\0', '\r', '\n', '*', '?', '<', '>', '|']) >= 0) return null;
        if (command.Contains('/') || command.Contains('\\') || command.Contains(':'))
        {
            string full;
            if (Path.IsPathFullyQualified(command)) full = Path.GetFullPath(command);
            else
            {
                if (command.Contains(':')) return null;
                var rootFull = Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
                full = Path.GetFullPath(Path.Combine(rootFull, command));
                if (!full.StartsWith(rootFull + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) return null;
            }
            return WithExtension(full);
        }
        foreach (var dir in (pathVariable ?? Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries))
        {
            // PATH 裡的相對路徑（例如 "."）會指到工作目錄，略過
            if (!Path.IsPathFullyQualified(dir)) continue;
            try
            {
                if (WithExtension(Path.Combine(dir, command)) is { } found) return found;
            }
            catch (ArgumentException) { /* PATH 裡有不合法的項目 */ }
        }
        return null;
    }

    private static string? WithExtension(string path)
    {
        if (!OperatingSystem.IsWindows()) return File.Exists(path) ? path : null;
        var ext = Path.GetExtension(path);
        if (ext.Length > 0 && Extensions.Contains(ext, StringComparer.OrdinalIgnoreCase)) return File.Exists(path) ? path : null;
        foreach (var e in Extensions)
            if (File.Exists(path + e)) return path + e;
        return null;
    }

    public static bool IsBatchFile(string path) =>
        Path.GetExtension(path).Equals(".cmd", StringComparison.OrdinalIgnoreCase) || Path.GetExtension(path).Equals(".bat", StringComparison.OrdinalIgnoreCase);

    /// <summary>批次檔的參數會被 cmd.exe 再解讀一次：含有這些字元時沒有可靠的跳脫方式，直接拒絕。</summary>
    public static bool IsSafeBatchArgument(string arg) => arg.IndexOfAny(['"', '%', '^', '&', '|', '<', '>', '!', '(', ')', '\r', '\n', '\0']) < 0;

    public static async Task<CommandResult> RunAsync(string executable, IReadOnlyList<string> args, string workingDirectory,
        TimeSpan timeout, int maxOutputChars, CancellationToken ct)
    {
        var psi = new ProcessStartInfo
        {
            WorkingDirectory = workingDirectory,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        if (IsBatchFile(executable))
        {
            if (args.Any(a => !IsSafeBatchArgument(a)))
                return new CommandResult(null, false, false, 0, "", false, "批次檔（.cmd、.bat）的參數不可以包含 \" % ^ & | < > ! ( ) 這些字元");
            // cmd /s /c "…"：最外層的引號會被去掉，裡面的路徑與每個參數各自加引號
            psi.FileName = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            psi.Arguments = "/d /s /c \"" + string.Join(' ', new[] { executable }.Concat(args).Select(a => "\"" + a + "\"")) + "\"";
        }
        else
        {
            psi.FileName = executable;
            foreach (var a in args) psi.ArgumentList.Add(a);
        }
        // 沒有人可以回答提示：讓常見的工具走非互動模式（npm test 不進入監看模式、dotnet 不顯示首次執行訊息）
        psi.Environment["CI"] = "true";
        psi.Environment["DOTNET_NOLOGO"] = "1";
        psi.Environment["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1";

        var watch = Stopwatch.StartNew();
        using var job = ProcessJob.Create();
        using var process = new Process { StartInfo = psi };
        try { process.Start(); }
        catch (Exception ex) when (ex is Win32Exception or InvalidOperationException or IOException)
        {
            return new CommandResult(null, false, false, watch.ElapsedMilliseconds, "", false, "無法啟動：" + ex.Message);
        }
        job?.Add(process);
        try { process.StandardInput.Close(); } catch (IOException) { /* 程序已經結束 */ }

        var stdout = new TailBuffer(maxOutputChars * 4);
        var stderr = new TailBuffer(maxOutputChars * 4);
        var pumps = Task.WhenAll(Pump(process.StandardOutput.BaseStream, stdout), Pump(process.StandardError.BaseStream, stderr));

        var timedOut = false;
        var canceled = false;
        using (var limit = CancellationTokenSource.CreateLinkedTokenSource(ct))
        {
            limit.CancelAfter(timeout);
            try { await process.WaitForExitAsync(limit.Token); }
            catch (OperationCanceledException)
            {
                canceled = ct.IsCancellationRequested;
                timedOut = !canceled;
            }
        }
        // 不管正常結束還是逾時，都把還活著的子程序一起結束（背景的編譯伺服器、測試啟動的程式…），
        // 否則它們握著輸出管線，讀取永遠不會結束，也會在使用者電腦留下一堆程序
        if (timedOut || canceled)
        {
            job?.Terminate();
            try { process.Kill(entireProcessTree: true); } catch (Exception ex) when (ex is InvalidOperationException or Win32Exception or NotSupportedException) { }
        }
        else
        {
            await Task.WhenAny(pumps, Task.Delay(1500, CancellationToken.None));
            job?.Terminate();
        }
        await Task.WhenAny(pumps, Task.Delay(3000, CancellationToken.None));
        int? exit = null;
        try { if (process.WaitForExit(3000)) exit = process.ExitCode; } catch (InvalidOperationException) { }
        if (timedOut || canceled) exit = null;

        var (text, truncated) = Combine(stdout, stderr, maxOutputChars);
        return new CommandResult(exit, timedOut, canceled, watch.ElapsedMilliseconds, text, truncated, null);
    }

    private static async Task Pump(Stream stream, TailBuffer buffer)
    {
        var chunk = new byte[8192];
        try
        {
            int n;
            while ((n = await stream.ReadAsync(chunk)) > 0) buffer.Append(chunk.AsSpan(0, n));
        }
        catch (Exception ex) when (ex is IOException or ObjectDisposedException or OperationCanceledException) { /* 程序被結束，管線斷了 */ }
    }

    private static (string Text, bool Truncated) Combine(TailBuffer stdout, TailBuffer stderr, int maxChars)
    {
        var outText = Clean(Decode(stdout.ToArray()));
        var errText = Clean(Decode(stderr.ToArray()));
        var truncated = stdout.Dropped || stderr.Dropped;
        if (errText.Length == 0) return (KeepEnds(outText, maxChars, ref truncated), truncated);
        if (outText.Length == 0) return (KeepEnds(errText, maxChars, ref truncated), truncated);
        // 兩邊都有內容：錯誤輸出最多佔一半，其餘給標準輸出
        var errPart = KeepEnds(errText, Math.Max(maxChars / 2, maxChars - outText.Length), ref truncated);
        var outPart = KeepEnds(outText, Math.Max(200, maxChars - errPart.Length), ref truncated);
        return (outPart.TrimEnd() + "\n[錯誤輸出 stderr]\n" + errPart, truncated);
    }

    /// <summary>太長時留開頭四分之一與結尾四分之三（錯誤通常在最後），中間標明省略了多少。</summary>
    public static string KeepEnds(string text, int maxChars, ref bool truncated)
    {
        if (text.Length <= maxChars) return text;
        truncated = true;
        var head = maxChars / 4;
        var tail = maxChars - head;
        // 不要切在代理對（surrogate pair）中間
        if (head > 0 && char.IsHighSurrogate(text[head - 1])) head--;
        var tailStart = text.Length - tail;
        if (char.IsLowSurrogate(text[tailStart])) tailStart++;
        return text[..head] + $"\n…（中間省略 {tailStart - head} 個字元）…\n" + text[tailStart..];
    }

    public static string KeepEnds(string text, int maxChars)
    {
        var ignored = false;
        return KeepEnds(text, maxChars, ref ignored);
    }

    /// <summary>主控台程式的輸出可能是 UTF-8，也可能是系統的 OEM 字碼頁（繁體中文 Windows 是 Big5）：UTF-8 解不乾淨就改用 OEM。</summary>
    public static string Decode(byte[] bytes)
    {
        if (bytes.Length == 0) return "";
        var start = bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF ? 3 : 0;
        var utf8 = Encoding.UTF8.GetString(bytes, start, bytes.Length - start);
        var bad = utf8.Count(c => c == '\uFFFD');
        // 截斷的邊界最多造成幾個壞字元；更多就表示根本不是 UTF-8
        if (bad <= 4 || !OperatingSystem.IsWindows()) return utf8;
        try
        {
            Encoding.RegisterProvider(CodePagesEncodingProvider.Instance);
            return Encoding.GetEncoding(GetOEMCP()).GetString(bytes);
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException) { return utf8; }
    }

    private static string Clean(string text)
    {
        text = AnsiEscape().Replace(text, "").Replace("\r\n", "\n").Replace('\r', '\n');
        var sb = new StringBuilder(text.Length);
        foreach (var c in text)
            if (c == '\n' || c == '\t' || !char.IsControl(c)) sb.Append(c);
        return sb.ToString().Trim('\n');
    }

    [GeneratedRegex(@"\x1B\[[0-?]*[ -/]*[@-~]|\x1B\][^\x07\x1B]*(\x07|\x1B\\)|\x1B[@-Z\\-_]")]
    private static partial Regex AnsiEscape();

    [DllImport("kernel32.dll")]
    private static extern int GetOEMCP();
}

/// <summary>只保留開頭與結尾各一段位元組，中間丟掉；程式輸出再多也不會佔滿記憶體。</summary>
public sealed class TailBuffer(int capacity)
{
    private readonly int _headMax = Math.Max(256, capacity / 4);
    private readonly int _tailMax = Math.Max(256, capacity - capacity / 4);
    private readonly MemoryStream _head = new();
    private readonly Queue<byte[]> _tail = new();
    private int _tailBytes;
    private readonly object _lock = new();

    public bool Dropped { get; private set; }

    public void Append(ReadOnlySpan<byte> data)
    {
        lock (_lock)
        {
            if (_head.Length < _headMax)
            {
                var take = (int)Math.Min(_headMax - _head.Length, data.Length);
                _head.Write(data[..take]);
                data = data[take..];
            }
            if (data.Length == 0) return;
            _tail.Enqueue(data.ToArray());
            _tailBytes += data.Length;
            while (_tailBytes - _tail.Peek().Length >= _tailMax)
            {
                _tailBytes -= _tail.Dequeue().Length;
                Dropped = true;
            }
        }
    }

    public byte[] ToArray()
    {
        lock (_lock)
        {
            using var all = new MemoryStream();
            _head.WriteTo(all);
            if (Dropped) all.Write("\n…（輸出太多，中間省略）…\n"u8);
            var skip = Math.Max(0, _tailBytes - _tailMax);
            if (skip > 0) Dropped = true;
            foreach (var chunk in _tail)
            {
                if (skip >= chunk.Length) { skip -= chunk.Length; continue; }
                all.Write(chunk, skip, chunk.Length - skip);
                skip = 0;
            }
            return all.ToArray();
        }
    }
}

/// <summary>
/// Windows Job Object：把啟動的程序放進去，之後它產生的子程序也都在裡面；
/// 結束（或這個工具自己被關掉）時整組一起結束。其他系統回傳 null，改靠 Process.Kill(entireProcessTree)。
/// </summary>
public sealed class ProcessJob : IDisposable
{
    private IntPtr _handle;

    private ProcessJob(IntPtr handle) => _handle = handle;

    public static ProcessJob? Create()
    {
        if (!OperatingSystem.IsWindows()) return null;
        var handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) return null;
        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        var size = Marshal.SizeOf<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>();
        var ptr = Marshal.AllocHGlobal(size);
        try
        {
            Marshal.StructureToPtr(info, ptr, false);
            SetInformationJobObject(handle, 9 /* JobObjectExtendedLimitInformation */, ptr, (uint)size);
        }
        finally { Marshal.FreeHGlobal(ptr); }
        return new ProcessJob(handle);
    }

    public bool Add(Process process)
    {
        try { return _handle != IntPtr.Zero && AssignProcessToJobObject(_handle, process.Handle); }
        catch (Exception ex) when (ex is InvalidOperationException or Win32Exception) { return false; }
    }

    public void Terminate()
    {
        if (_handle != IntPtr.Zero) TerminateJobObject(_handle, 1);
    }

    public void Dispose()
    {
        if (_handle == IntPtr.Zero) return;
        TerminateJobObject(_handle, 1);
        CloseHandle(_handle);
        _handle = IntPtr.Zero;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string? name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);
}
