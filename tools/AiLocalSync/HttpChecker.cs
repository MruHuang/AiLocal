using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json.Nodes;

namespace AiLocalSync;

/// <summary>
/// 網址檢查與頁面檢查可以連到哪些主機。預設只有這台電腦自己（localhost、127.x.x.x、::1，任意埠）；
/// 其他主機要使用者在工具端用 allow-host 加入。避免網頁把這台電腦當成跳板去連內部網路的其他機器。
/// </summary>
public sealed class HostPolicy
{
    private readonly HashSet<string> _hosts = new(StringComparer.OrdinalIgnoreCase);     // 任意埠
    private readonly HashSet<string> _hostPorts = new(StringComparer.OrdinalIgnoreCase); // host:port

    public HostPolicy(IEnumerable<string>? allowHosts = null)
    {
        foreach (var raw in allowHosts ?? [])
        {
            if (!TryParseEntry(raw, out var host, out var port)) continue;
            if (port is null) _hosts.Add(host); else _hostPorts.Add(host + ":" + port);
        }
    }

    /// <summary>允許清單的一筆：主機名稱或 IP，可以加「:埠」。不接受網址、路徑或萬用字元。</summary>
    public static bool TryParseEntry(string? raw, out string host, out int? port)
    {
        host = ""; port = null;
        var text = (raw ?? "").Trim();
        if (text.Length is 0 or > 255 || text.IndexOfAny(['/', '\\', '*', '?', '@', '#', ' ']) >= 0) return false;
        if (!Uri.TryCreate("http://" + text + "/", UriKind.Absolute, out var uri) || uri.UserInfo.Length > 0) return false;
        host = Normalize(uri);
        // 有沒有寫埠要看原字串：Uri 會把 :80 當成預設埠
        var afterHost = text.StartsWith('[') ? text[(text.IndexOf(']') + 1)..] : text.Contains(':') ? text[text.LastIndexOf(':')..] : "";
        if (afterHost.Length > 0)
        {
            if (!afterHost.StartsWith(':') || !int.TryParse(afterHost[1..], out var p) || p is < 1 or > 65535) return false;
            port = p;
        }
        return host.Length > 0;
    }

    public static string FormatEntry(string host, int? port) =>
        (host.Contains(':') ? "[" + host + "]" : host) + (port is null ? "" : ":" + port);

    private static string Normalize(Uri uri) => uri.IdnHost.Trim('[', ']').TrimEnd('.').ToLowerInvariant();

    public static bool IsLoopbackHost(string host) =>
        host.Equals("localhost", StringComparison.OrdinalIgnoreCase) || (IPAddress.TryParse(host, out var ip) && IPAddress.IsLoopback(ip));

    public bool IsAllowed(Uri uri)
    {
        if (!uri.IsAbsoluteUri || (uri.Scheme != Uri.UriSchemeHttp && uri.Scheme != Uri.UriSchemeHttps)) return false;
        var host = Normalize(uri);
        return host.Length > 0 && (IsLoopbackHost(host) || _hosts.Contains(host) || _hostPorts.Contains(host + ":" + uri.Port));
    }

    /// <summary>是不是公開網際網路的位址（不是本機、區網、link-local、CGNAT、保留位址）。</summary>
    public static bool IsPublicAddress(IPAddress ip)
    {
        if (ip.IsIPv4MappedToIPv6) ip = ip.MapToIPv4();
        if (IPAddress.IsLoopback(ip) || ip.Equals(IPAddress.Any) || ip.Equals(IPAddress.IPv6Any) || ip.Equals(IPAddress.IPv6None)) return false;
        if (ip.AddressFamily == AddressFamily.InterNetwork)
        {
            var b = ip.GetAddressBytes();
            return !(b[0] == 0 || b[0] == 10 || b[0] == 127 || b[0] >= 224 ||
                     (b[0] == 100 && b[1] >= 64 && b[1] <= 127) ||
                     (b[0] == 169 && b[1] == 254) ||
                     (b[0] == 172 && b[1] >= 16 && b[1] <= 31) ||
                     (b[0] == 192 && b[1] == 168) ||
                     (b[0] == 192 && b[1] == 0 && b[2] == 0) ||
                     (b[0] == 198 && (b[1] == 18 || b[1] == 19)));
        }
        if (ip.AddressFamily != AddressFamily.InterNetworkV6) return false;
        if (ip.IsIPv6LinkLocal || ip.IsIPv6SiteLocal || ip.IsIPv6Multicast || ip.IsIPv6UniqueLocal) return false;
        var v6 = ip.GetAddressBytes();
        // 2000::/3 才是全球單播位址；另外擋掉 NAT64（64:ff9b::/96）這類把 IPv4 包在裡面的位址
        return (v6[0] & 0xE0) == 0x20;
    }

    /// <summary>主機名稱解析出來的位址是否全部都是公開位址。解析失敗算不是。</summary>
    public static async Task<bool> IsPublicHostAsync(string host, CancellationToken ct)
    {
        host = host.Trim('[', ']');
        if (IPAddress.TryParse(host, out var literal)) return IsPublicAddress(literal);
        try
        {
            var addresses = await Dns.GetHostAddressesAsync(host, ct);
            return addresses.Length > 0 && addresses.All(IsPublicAddress);
        }
        catch (Exception ex) when (ex is SocketException or ArgumentException) { return false; }
    }
}

public sealed record HttpCheckSpec(string Name, Uri Url, string Method, string? Body, string ContentType,
    IReadOnlyList<KeyValuePair<string, string>> Headers, int? ExpectStatus, string? ExpectContains, int TimeoutSeconds, int RetrySeconds);

/// <summary>對允許清單內的網址發一個請求，回報狀態碼、耗時與回應開頭的內容。轉址一站一站檢查，不跟到清單外的主機。</summary>
public static class HttpChecker
{
    public const int MaxBodyBytes = 256 * 1024;
    private const int MaxDownloadBytes = 1024 * 1024;
    private const int MaxRedirects = 5;
    public static readonly string[] Methods = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"];

    /// <summary>
    /// 檢查發出的請求一律帶這個標頭。很多只聽本機的服務把「從 localhost 連進來」當成使用者本人（AiLocal 閘道的服務開關、模型管理就是）；
    /// 這些請求其實是替遠端的網頁發的，帶上標頭讓對方分得出來。AiLocal 閘道看到它就不當成本機。
    /// </summary>
    public const string MarkerHeader = "X-AiLocalSync-Check";

    public static async Task<JsonObject> RunAsync(HttpCheckSpec spec, HostPolicy policy, int maxOutputChars, CancellationToken ct)
    {
        var watch = Stopwatch.StartNew();
        var result = new JsonObject { ["type"] = "http", ["name"] = spec.Name, ["passed"] = false, ["url"] = spec.Url.AbsoluteUri, ["method"] = spec.Method };
        // 不走系統 Proxy：localhost 經過 Proxy 會連到 Proxy 那台機器自己，而且 Proxy 會繞過允許清單
        using var handler = new SocketsHttpHandler { AllowAutoRedirect = false, UseProxy = false, UseCookies = false, ConnectTimeout = TimeSpan.FromSeconds(10), AutomaticDecompression = DecompressionMethods.All };
        using var client = new HttpClient(handler) { Timeout = Timeout.InfiniteTimeSpan };
        var retryUntil = watch.Elapsed + TimeSpan.FromSeconds(spec.RetrySeconds);
        var attempts = 0;
        while (true)
        {
            attempts++;
            try
            {
                using var limit = CancellationTokenSource.CreateLinkedTokenSource(ct);
                limit.CancelAfter(TimeSpan.FromSeconds(spec.TimeoutSeconds));
                await SendAsync(client, spec, policy, result, maxOutputChars, limit.Token);
                break;
            }
            catch (Exception ex) when (ex is HttpRequestException or IOException or SocketException || (ex is OperationCanceledException && !ct.IsCancellationRequested))
            {
                // 伺服器可能正在重新啟動（例如 dotnet watch）：在 retrySeconds 內每秒再試一次
                if (watch.Elapsed < retryUntil)
                {
                    await Task.Delay(1000, ct);
                    continue;
                }
                result["message"] = ex is OperationCanceledException
                    ? $"{spec.TimeoutSeconds} 秒內沒有回應"
                    : "連線失敗：" + (ex.InnerException?.Message ?? ex.Message);
                break;
            }
        }
        if (attempts > 1) result["attempts"] = attempts;
        result["durationMs"] = watch.ElapsedMilliseconds;
        return result;
    }

    private static async Task SendAsync(HttpClient client, HttpCheckSpec spec, HostPolicy policy, JsonObject result, int maxOutputChars, CancellationToken ct)
    {
        var url = spec.Url;
        var method = new HttpMethod(spec.Method);
        var body = spec.Body;
        for (var hop = 0; ; hop++)
        {
            using var request = new HttpRequestMessage(method, url);
            if (body is not null && method != HttpMethod.Get && method != HttpMethod.Head)
            {
                request.Content = new ByteArrayContent(Encoding.UTF8.GetBytes(body));
                request.Content.Headers.TryAddWithoutValidation("Content-Type", spec.ContentType);
            }
            request.Headers.TryAddWithoutValidation(MarkerHeader, "http");
            foreach (var (name, value) in spec.Headers)
                if (!request.Headers.TryAddWithoutValidation(name, value)) request.Content?.Headers.TryAddWithoutValidation(name, value);

            using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct);
            var status = (int)response.StatusCode;
            if (status is 301 or 302 or 303 or 307 or 308 && response.Headers.Location is { } location && spec.ExpectStatus != status)
            {
                var next = location.IsAbsoluteUri ? location : new Uri(url, location);
                if (!policy.IsAllowed(next))
                {
                    result["status"] = status;
                    result["finalUrl"] = url.AbsoluteUri;
                    result["redirectBlocked"] = next.Scheme is "http" or "https" ? next.GetLeftPart(UriPartial.Authority) : next.Scheme + ":";
                    result["message"] = $"回應 {status}，要轉到不在允許清單的主機（{result["redirectBlocked"]}），沒有跟過去";
                    return;
                }
                if (hop >= MaxRedirects)
                {
                    result["status"] = status;
                    result["message"] = $"轉址超過 {MaxRedirects} 次";
                    return;
                }
                if (status is 301 or 302 or 303 && method != HttpMethod.Head) { method = HttpMethod.Get; body = null; }
                url = next;
                continue;
            }

            var bytes = await ReadLimitedAsync(response, ct);
            var charset = response.Content.Headers.ContentType?.CharSet?.Trim('"');
            Encoding encoding;
            try { encoding = string.IsNullOrEmpty(charset) ? Encoding.UTF8 : Encoding.GetEncoding(charset); }
            catch (ArgumentException) { encoding = Encoding.UTF8; }
            var text = encoding.GetString(bytes.Data);
            var shown = new string(text.Where(c => c is '\n' or '\t' || !char.IsControl(c)).ToArray());
            var limit = Math.Min(maxOutputChars, 4000);

            result["status"] = status;
            result["finalUrl"] = url.AbsoluteUri;
            if (hop > 0) result["redirects"] = hop;
            result["contentType"] = response.Content.Headers.ContentType?.ToString();
            result["bodyBytes"] = bytes.Data.Length;
            result["body"] = shown.Length > limit ? shown[..limit] : shown;
            result["bodyTruncated"] = shown.Length > limit || bytes.Truncated;

            var problems = new List<string>();
            if (spec.ExpectStatus is { } expected ? status != expected : status >= 400)
                problems.Add(spec.ExpectStatus is { } e ? $"狀態碼是 {status}，預期 {e}" : $"狀態碼是 {status}（沒有指定預期值時，400 以上算失敗）");
            if (spec.ExpectContains is { Length: > 0 } needle && !text.Contains(needle, StringComparison.Ordinal))
                problems.Add($"回應內容沒有包含「{CommandRunner.KeepEnds(needle, 80)}」" + (bytes.Truncated ? "（只檢查了前 1 MB）" : ""));
            result["passed"] = problems.Count == 0;
            result["message"] = problems.Count == 0 ? $"狀態碼 {status}" : string.Join("；", problems);
            return;
        }
    }

    private static async Task<(byte[] Data, bool Truncated)> ReadLimitedAsync(HttpResponseMessage response, CancellationToken ct)
    {
        await using var stream = await response.Content.ReadAsStreamAsync(ct);
        using var buffer = new MemoryStream();
        var chunk = new byte[16 * 1024];
        int n;
        while (buffer.Length < MaxDownloadBytes && (n = await stream.ReadAsync(chunk.AsMemory(0, (int)Math.Min(chunk.Length, MaxDownloadBytes - buffer.Length)), ct)) > 0)
            buffer.Write(chunk, 0, n);
        var truncated = buffer.Length >= MaxDownloadBytes && await stream.ReadAsync(chunk.AsMemory(0, 1), ct) > 0;
        return (buffer.ToArray(), truncated);
    }
}
