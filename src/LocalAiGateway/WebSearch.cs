using System.Collections.Concurrent;
using System.Globalization;
using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;

public record WebSearchResult(string Title, string Url, string Snippet);
/// <summary>Note：用了備援來源時給模型與使用者看的說明（沒有就是 null）。</summary>
public record WebSearchOutcome(List<WebSearchResult> Results, string Engine, bool Cached, string? Note);

// 聯網搜尋。主要來源是 DuckDuckGo 的 HTML 結果頁（不是正式 API，版面改了就要跟著改）。
// 2026-12-31 使用者回報「搜尋 3 次就被限制」，實測這台伺服器的位址連續查兩三次就會被 DuckDuckGo 擋（回 202 的驗證頁），
// 被擋的期間再去查只會讓它擋更久（每 20 秒試一次，5 分鐘後還是擋著），html 與 lite 兩個網址是一起擋的。所以：
//   1. 同樣的關鍵字 15 分鐘內直接用上次的結果。
//   2. 兩次查詢之間至少隔 3 秒（所有使用者共用，因為對方看到的是同一個 IP）。
//   3. 被擋之後先停用（第一次 5 分鐘，還是被擋就加倍，最多 30 分鐘），這段時間完全不去碰它。
//   4. 被擋或連不上時改用備援：Bing 新聞的 RSS（有摘要，連結是原文、讀得到）、維基百科的搜尋 API、
//      Google 新聞的 RSS（只有標題、來源、日期；Bing 新聞不夠時補上。連結是轉址頁，讀取時由 ResolveGoogleNewsAsync 換成原文網址）。
//      這三個是公開給程式讀的，不會擋；但只有新聞與百科，查不到一般網頁（技術文件、官方網站），所以回應帶 note 告訴模型這是備援。
// 試過不能用的：Bing（不帶 cookie 或用真的瀏覽器查，中文關鍵字都常回不相關的結果，例如「ollama 最新版本」回精油討論）、
// Brave（429）、Mojeek（403）、Startpage（要先算驗證）、Yahoo（500）、Google（要 JavaScript）。
public partial class WebTools
{
    private sealed class SearchLimitedException() : Exception("搜尋引擎暫時限制了查詢");

    private static readonly TimeSpan CacheTtl = TimeSpan.FromMinutes(15);
    private static readonly TimeSpan FallbackCacheTtl = TimeSpan.FromMinutes(5); // 備援的結果留短一點，主要來源恢復後就換回去
    private static readonly TimeSpan MainGap = TimeSpan.FromSeconds(3);
    private static readonly TimeSpan MaxQueueWait = TimeSpan.FromSeconds(12);
    private const int CacheMax = 300;
    private const int ResultsKept = 10;
    private const string FallbackNote = "主要的搜尋引擎暫時限制了這台伺服器的查詢，以下是備援來源（新聞搜尋、維基百科）的結果，只涵蓋新聞報導與百科條目，查不到一般網頁。" +
        "摘要通常不夠：先用 web_fetch 讀取最相關的 1～2 則新聞原文（news.google.com 的連結也可以讀，會自動轉到原文）或維基百科，再回答。讀完還是不夠時直接告訴使用者哪些沒查到，不要自己補。";

    private readonly ConcurrentDictionary<string, (DateTime Until, WebSearchOutcome Outcome)> _searchCache = new();
    private readonly SemaphoreSlim _mainGate = new(1, 1);
    private DateTime _mainNextAt = DateTime.MinValue;       // 主要來源下一次可以查的時間
    private DateTime _mainBlockedUntil = DateTime.MinValue; // 主要來源被擋，先不用
    private int _mainStrikes;

    public async Task<WebSearchOutcome> SearchAsync(string query, int max, CancellationToken ct)
    {
        var key = SpacesRegex().Replace(query.Trim(), " ").ToLowerInvariant();
        if (_searchCache.TryGetValue(key, out var hit) && DateTime.UtcNow < hit.Until)
            return hit.Outcome with { Results = hit.Outcome.Results.Take(max).ToList(), Cached = true };

        Exception? mainError = null;
        try
        {
            var results = await MainSearchAsync(query, ct);
            if (results is { Count: > 0 }) return Remember(key, new(results, "DuckDuckGo", false, null), CacheTtl, max);
            if (results is not null) mainError = null; // 正常回應但沒有結果：備援也試試
        }
        catch (SearchLimitedException ex)
        {
            _mainBlockedUntil = DateTime.UtcNow.AddMinutes(Math.Min(30, 5 * Math.Pow(2, _mainStrikes++)));
            mainError = ex;
        }
        catch (Exception ex) when (!ct.IsCancellationRequested && ex is HttpRequestException or OperationCanceledException or IOException)
        {
            mainError = ex; // 連線問題：不算被擋
        }

        var limited = mainError is SearchLimitedException || _mainBlockedUntil > DateTime.UtcNow;
        var fallback = await FallbackSearchAsync(query, ct);
        if (fallback.Count > 0)
            return Remember(key, new(fallback, "新聞搜尋＋維基百科", false, limited ? FallbackNote : FallbackNote.Replace("暫時限制了這台伺服器的查詢", "這次沒有結果或連不上")), FallbackCacheTtl, max);
        if (limited)
        {
            var wait = Math.Max(1, (int)Math.Ceiling((_mainBlockedUntil - DateTime.UtcNow).TotalMinutes));
            throw new InvalidOperationException($"搜尋引擎暫時限制了查詢，備援來源也沒有結果，約 {wait} 分鐘後再試；已經知道網址的話可以直接讀取網頁");
        }
        if (mainError is not null) throw mainError;
        return new([], "DuckDuckGo", false, null);
    }

    private WebSearchOutcome Remember(string key, WebSearchOutcome outcome, TimeSpan ttl, int max)
    {
        if (_searchCache.Count >= CacheMax)
        {
            var now = DateTime.UtcNow;
            foreach (var kv in _searchCache) if (now >= kv.Value.Until) _searchCache.TryRemove(kv.Key, out _);
            if (_searchCache.Count >= CacheMax) _searchCache.Clear();
        }
        _searchCache[key] = (DateTime.UtcNow + ttl, outcome);
        return outcome with { Results = outcome.Results.Take(max).ToList() };
    }

    /// <summary>向主要來源查詢。回 null 表示現在不能用（被擋，或排隊太久），直接走備援。</summary>
    private async Task<List<WebSearchResult>?> MainSearchAsync(string query, CancellationToken ct)
    {
        if (_mainBlockedUntil > DateTime.UtcNow) return null;
        if (!await _mainGate.WaitAsync(MaxQueueWait, ct)) return null; // 太多人同時查：不讓使用者一直等
        try
        {
            if (_mainBlockedUntil > DateTime.UtcNow) return null; // 排隊的時候前一個人被擋了
            var wait = _mainNextAt - DateTime.UtcNow;
            if (wait > TimeSpan.Zero) await Task.Delay(wait, ct);
            var client = factory.CreateClient("web");
            using var form = new FormUrlEncodedContent(new Dictionary<string, string> { ["q"] = query, ["kl"] = "tw-tzh" });
            using var res = await client.PostAsync("https://html.duckduckgo.com/html/", form, ct);
            // 202（驗證頁）、403、429 都是「查太多次」
            if (res.StatusCode is HttpStatusCode.Accepted or HttpStatusCode.Forbidden or HttpStatusCode.TooManyRequests)
                throw new SearchLimitedException();
            res.EnsureSuccessStatusCode();
            var results = ParseDuckDuckGo(await res.Content.ReadAsStringAsync(ct));
            _mainStrikes = 0;
            return results;
        }
        finally
        {
            _mainNextAt = DateTime.UtcNow + MainGap;
            _mainGate.Release();
        }
    }

    public static List<WebSearchResult> ParseDuckDuckGo(string html)
    {
        var links = ResultLinkRegex().Matches(html);
        var snippets = SnippetRegex().Matches(html);
        if (links.Count == 0 && (html.Contains("anomaly") || html.Contains("challenge")))
            throw new SearchLimitedException();

        var results = new List<WebSearchResult>();
        for (var i = 0; i < links.Count && results.Count < ResultsKept; i++)
        {
            var url = RealUrl(WebUtility.HtmlDecode(links[i].Groups[1].Value));
            if (url is null || url.Contains("duckduckgo.com/y.js")) continue; // 廣告
            results.Add(new(CleanInline(links[i].Groups[2].Value), url, i < snippets.Count ? CleanInline(snippets[i].Groups[1].Value) : ""));
        }
        return results;
    }

    // ---------- 備援：Google 新聞 RSS + 維基百科 ----------

    private async Task<List<WebSearchResult>> FallbackSearchAsync(string query, CancellationToken ct)
    {
        var bing = Safe(BingNewsSearchAsync(query, ct));
        var news = Safe(NewsSearchAsync(query, ct));
        var wiki = Safe(WikipediaSearchAsync(query, ct));
        await Task.WhenAll(bing, news, wiki);
        ct.ThrowIfCancellationRequested();
        // 新聞：有摘要的 Bing 新聞在前，再來是 Google 新聞（同一則報導不重複）；兩邊加起來還是太少，才拿掉後面的關鍵字多查幾則
        var n = bing.Result.ToList();
        foreach (var g in news.Result)
            if (!n.Any(x => SameHeadline(x.Title, g.Title))) n.Add(g);
        if (n.Count < 4)
            foreach (var m in await Safe(BingNewsShorterAsync(query, ct)))
                if (!n.Any(x => x.Url == m.Url || SameHeadline(x.Title, m.Title))) n.Add(m);
        // 前四筆新聞（通常是使用者要的最新消息），接著最多兩筆維基百科（要排在呼叫的人會拿到的範圍裡），其餘的新聞排後面。
        // 百科是全文搜尋，關鍵字一多就會找到不相干的條目，所以只留看起來和關鍵字有關的
        var w = wiki.Result.Where(r => WikiRelated(r, query)).Take(2).ToList();
        return [.. n.Take(4), .. w, .. n.Skip(4).Take(ResultsKept - 4 - w.Count)];

        static async Task<List<WebSearchResult>> Safe(Task<List<WebSearchResult>> task)
        {
            try { return await task; } catch { return []; }
        }
    }

    private static bool SameHeadline(string a, string b)
    {
        static string Key(string s) => new string(s.Where(char.IsLetterOrDigit).Take(12).ToArray());
        var ka = Key(a);
        return ka.Length >= 6 && ka == Key(b);
    }

    /// <summary>關鍵字太多時新聞搜尋常常只回一兩則：從後面拿掉關鍵字再查，最多查兩次。</summary>
    private async Task<List<WebSearchResult>> BingNewsShorterAsync(string query, CancellationToken ct)
    {
        var results = new List<WebSearchResult>();
        var words = query.Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).ToList();
        for (var round = 0; round < 2 && results.Count < 3 && words.Count > 2; round++)
        {
            words.RemoveAt(words.Count - 1);
            if (words.Count > 3) words.RemoveAt(words.Count - 1);
            foreach (var m in await BingNewsSearchAsync(string.Join(' ', words), ct))
                if (!results.Any(r => r.Url == m.Url)) results.Add(m);
        }
        return results;
    }

    /// <summary>條目名稱和某個關鍵字互相包含，或摘要裡有第一個關鍵字，才算和這次查詢有關。</summary>
    private static bool WikiRelated(WebSearchResult r, string query)
    {
        var title = r.Title.Replace(" - 維基百科", "");
        var core = title.Split('(', '（')[0].Trim();
        var words = WikiQuery(query).Split(' ', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Where(w => w.Length >= 2).ToArray();
        if (words.Length == 0 || core.Length == 0) return false;
        return words.Any(w => core.Contains(w, StringComparison.OrdinalIgnoreCase) || w.Contains(core, StringComparison.OrdinalIgnoreCase))
            || r.Snippet.Contains(words[0], StringComparison.OrdinalIgnoreCase);
    }

    private readonly ConcurrentDictionary<string, Uri> _newsLinks = new();

    /// <summary>
    /// Google 新聞 RSS 的連結（news.google.com/rss/articles/編號）換成原文網址。做的事和那個轉址頁自己的腳本一樣：
    /// 從頁面讀出簽章與時間，向它的 batchexecute 問這則新聞的網址。不是公開文件裡的介面，格式改了會回 null。
    /// </summary>
    private async Task<Uri?> ResolveGoogleNewsAsync(Uri link, CancellationToken ct)
    {
        var m = NewsArticleIdRegex().Match(link.AbsolutePath);
        if (!m.Success) return null;
        var id = m.Groups[1].Value;
        if (_newsLinks.TryGetValue(id, out var known)) return known;

        var client = factory.CreateClient("web");
        var html = await client.GetStringAsync("https://news.google.com/rss/articles/" + id, ct);
        var sg = Regex.Match(html, "data-n-a-sg=\"([A-Za-z0-9_\\-]+)\"");
        var ts = Regex.Match(html, "data-n-a-ts=\"(\\d+)\"");
        if (!sg.Success || !ts.Success) return null;

        var inner = "[\"garturlreq\",[[\"X\",\"X\",[\"X\",\"X\"],null,null,1,1,\"US:en\",null,1,null,null,null,null,null,0,1],\"X\",\"X\",1,[1,1,1],1,1,null,0,0,null,0],\"" +
            id + "\"," + ts.Groups[1].Value + ",\"" + sg.Groups[1].Value + "\"]";
        var request = JsonSerializer.Serialize(new object[] { new object[] { new object?[] { "Fbv4je", inner, null, "generic" } } });
        using var form = new FormUrlEncodedContent(new Dictionary<string, string> { ["f.req"] = request });
        using var res = await client.PostAsync("https://news.google.com/_/DotsSplashUi/data/batchexecute", form, ct);
        res.EnsureSuccessStatusCode();
        var body = await res.Content.ReadAsStringAsync(ct);
        var start = body.IndexOf('[');
        if (start < 0) return null;
        using var doc = JsonDocument.Parse(body[start..]);
        foreach (var row in doc.RootElement.EnumerateArray())
        {
            if (row.ValueKind != JsonValueKind.Array || row.GetArrayLength() < 3 || row[2].ValueKind != JsonValueKind.String) continue;
            using var payload = JsonDocument.Parse(row[2].GetString()!);
            var p = payload.RootElement;
            if (p.ValueKind != JsonValueKind.Array || p.GetArrayLength() < 2 || p[0].GetString() != "garturlres") continue;
            if (!Uri.TryCreate(p[1].GetString(), UriKind.Absolute, out var real) || (real.Scheme != "http" && real.Scheme != "https")) return null;
            if (real.Host.EndsWith("google.com", StringComparison.OrdinalIgnoreCase)) return null;
            if (_newsLinks.Count > 500) _newsLinks.Clear();
            return _newsLinks[id] = real;
        }
        return null;
    }

    [GeneratedRegex("/articles/([A-Za-z0-9_\\-]+)")]
    private static partial Regex NewsArticleIdRegex();

    private async Task<List<WebSearchResult>> BingNewsSearchAsync(string query, CancellationToken ct)
    {
        var client = factory.CreateClient("web");
        var xml = await client.GetStringAsync("https://www.bing.com/news/search?q=" + Uri.EscapeDataString(query) + "&format=rss&mkt=zh-TW", ct);
        return ParseBingNewsRss(xml);
    }

    public static List<WebSearchResult> ParseBingNewsRss(string xml)
    {
        var results = new List<WebSearchResult>();
        foreach (Match item in RssItemRegex().Matches(xml))
        {
            if (results.Count >= ResultsKept) break;
            var body = item.Groups[1].Value;
            var title = CleanInline(WebUtility.HtmlDecode(RssTag(body, "title")));
            // 連結是 bing.com/news/apiclick.aspx?…&url=<原文網址>
            if (title.Length == 0 || !Uri.TryCreate(WebUtility.HtmlDecode(RssTag(body, "link")), UriKind.Absolute, out var click)) continue;
            var target = Microsoft.AspNetCore.WebUtilities.QueryHelpers.ParseQuery(click.Query).TryGetValue("url", out var v) ? v.ToString() : click.ToString();
            if (!Uri.TryCreate(target, UriKind.Absolute, out var u) || (u.Scheme != "http" && u.Scheme != "https") || u.Host.EndsWith("bing.com")) continue;
            var source = CleanInline(WebUtility.HtmlDecode(RssTag(body, "News:Source")));
            var date = DateTimeOffset.TryParse(RssTag(body, "pubDate"), CultureInfo.InvariantCulture, DateTimeStyles.None, out var d)
                ? d.ToLocalTime().ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) : "";
            var meta = string.Join("，", new[] { source.Length > 0 ? "來源：" + source : "", date.Length > 0 ? "發布：" + date : "" }.Where(s => s.Length > 0));
            var text = CleanInline(WebUtility.HtmlDecode(RssTag(body, "description")));
            results.Add(new(title, u.ToString(), text + (meta.Length > 0 ? "（新聞，" + meta + "）" : "")));
        }
        return results;
    }

    private async Task<List<WebSearchResult>> NewsSearchAsync(string query, CancellationToken ct)
    {
        var client = factory.CreateClient("web");
        var xml = await client.GetStringAsync("https://news.google.com/rss/search?q=" + Uri.EscapeDataString(query) + "&hl=zh-TW&gl=TW&ceid=TW:zh-Hant", ct);
        return ParseNewsRss(xml);
    }

    public static List<WebSearchResult> ParseNewsRss(string xml)
    {
        var results = new List<WebSearchResult>();
        foreach (Match item in RssItemRegex().Matches(xml))
        {
            if (results.Count >= ResultsKept) break;
            var body = item.Groups[1].Value;
            var title = WebUtility.HtmlDecode(RssTag(body, "title"));
            var link = WebUtility.HtmlDecode(RssTag(body, "link"));
            if (title.Length == 0 || !Uri.TryCreate(link, UriKind.Absolute, out var u) || u.Scheme != "https") continue;
            var source = WebUtility.HtmlDecode(RssTag(body, "source"));
            var date = DateTimeOffset.TryParse(RssTag(body, "pubDate"), CultureInfo.InvariantCulture, DateTimeStyles.None, out var d)
                ? d.ToLocalTime().ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) : "";
            if (source.Length > 0 && title.EndsWith(" - " + source)) title = title[..^(source.Length + 3)];
            var meta = string.Join("，", new[] { source.Length > 0 ? "來源：" + source : "", date.Length > 0 ? "發布：" + date : "" }.Where(s => s.Length > 0));
            results.Add(new(title, link, "新聞標題，內文要用 web_fetch 讀取（" + meta + "）"));
        }
        return results;
    }

    private static string RssTag(string item, string tag)
    {
        var m = Regex.Match(item, "<" + Regex.Escape(tag) + "\\b[^>]*>(.*?)</" + Regex.Escape(tag) + ">", RegexOptions.Singleline);
        return m.Success ? m.Groups[1].Value.Trim() : "";
    }

    private async Task<List<WebSearchResult>> WikipediaSearchAsync(string query, CancellationToken ct)
    {
        var client = factory.CreateClient("web");
        using var req = new HttpRequestMessage(HttpMethod.Get,
            "https://zh.wikipedia.org/w/api.php?action=query&list=search&format=json&utf8=1&srlimit=3&srsearch=" + Uri.EscapeDataString(WikiQuery(query)));
        // 維基媒體要求程式用說得出自己是誰的 User-Agent，冒充瀏覽器的會回 429
        req.Headers.UserAgent.Clear();
        req.Headers.UserAgent.ParseAdd("AiLocalGateway/1.0 (self-hosted LLM gateway; web search fallback)");
        using var res = await client.SendAsync(req, ct);
        res.EnsureSuccessStatusCode();
        using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync(ct));
        var results = new List<WebSearchResult>();
        if (!doc.RootElement.TryGetProperty("query", out var q) || !q.TryGetProperty("search", out var list)) return results;
        foreach (var e in list.EnumerateArray())
        {
            var title = e.GetProperty("title").GetString() ?? "";
            if (title.Length == 0) continue;
            var snippet = e.TryGetProperty("snippet", out var s) ? CleanInline(s.GetString() ?? "") : "";
            results.Add(new(title + " - 維基百科", "https://zh.wikipedia.org/zh-tw/" + Uri.EscapeDataString(title.Replace(' ', '_')), snippet));
        }
        return results;
    }

    // 百科是用條目名稱找的：把「是什麼、怎麼算」這類問句的字拿掉，不然「標準差 是什麼」會找到別的條目
    private static string WikiQuery(string query)
    {
        var q = SpacesRegex().Replace(QuestionWordsRegex().Replace(query, " "), " ").Trim();
        return q.Length > 0 ? q : query;
    }

    [GeneratedRegex("是什麼意思|是什麼|什麼是|是甚麼|甚麼是|是啥|的意思|的定義|怎麼算|如何計算|怎麼用|介紹|簡介|[?？]")]
    private static partial Regex QuestionWordsRegex();
    [GeneratedRegex("<item>(.*?)</item>", RegexOptions.Singleline)]
    private static partial Regex RssItemRegex();
}
