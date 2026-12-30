using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Http.Features;

namespace LocalAiGateway.Travel;

/// <summary>
/// 旅遊剪輯 API。/gateway/travel/* 由閘道的 API Key 驗證保護；
/// /travel-media/* 給 &lt;video&gt; 與 &lt;img&gt; 使用，改用專案專屬的短期權杖。
/// </summary>
public static class TravelEndpoints
{
    public sealed record CreateRequest(string? Title);
    public sealed record UpdateRequest(string? Title, TravelSettings? Settings);
    public sealed record AnalyzeRequest(string? Model, bool Force);
    public sealed record PlanRequest(string? Model);
    public sealed record RenderRequest(bool Preview);
    public sealed record ImportRequest(string? Device, string? Root, string? Path, string? Model, bool? Analyze);

    public static void MapTravelEndpoints(this WebApplication app)
    {
        var g = app.MapGroup("/gateway/travel");

        g.MapGet("/status", async (FfmpegTools ff, TravelStore store, TravelService svc, TravelOptions opt, CancellationToken ct) =>
        {
            var freeGB = Math.Round(store.FreeBytes() / 1073741824.0, 1);
            if (!ff.Available)
                return Results.Ok(new
                {
                    available = false,
                    message = "伺服器上找不到 FFmpeg，請重新執行 install.cmd",
                    workDirectory = store.Root,
                    freeGB
                });
            return Results.Ok(new
            {
                available = true,
                version = await ff.VersionAsync(ct),
                zscale = await ff.HasZscaleAsync(ct),
                nvenc = await ff.HasNvencAsync(ct),
                font = svc.FontInUse(),
                workDirectory = store.Root,
                freeGB,
                maxUploadMB = opt.MaxUploadMB
            });
        });

        g.MapGet("/projects", (TravelStore store, TravelJobs jobs) => Results.Ok(store.List().Select(p =>
        {
            lock (p)
                return new
                {
                    p.Id,
                    p.Title,
                    p.Created,
                    p.Updated,
                    clipCount = p.Clips.Count,
                    outputCount = p.Outputs.Count,
                    busy = jobs.IsBusy(p.Id)
                };
        })));

        g.MapPost("/projects", (CreateRequest? req, TravelStore store, TravelJobs jobs, MediaTokens tokens) =>
            Results.Ok(ProjectJson(store.Create(req?.Title), store, jobs, tokens)));

        g.MapGet("/projects/{id}", (string id, TravelStore store, TravelJobs jobs, MediaTokens tokens) =>
            store.Get(id) is { } p ? Results.Ok(ProjectJson(p, store, jobs, tokens)) : NotFound());

        g.MapPatch("/projects/{id}", (string id, UpdateRequest req, TravelStore store, TravelJobs jobs, MediaTokens tokens) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            lock (p)
            {
                if (!string.IsNullOrWhiteSpace(req.Title)) p.Title = Cut(req.Title.Trim(), 60);
                if (req.Settings is not null) p.Settings = NormalizeSettings(req.Settings);
            }
            store.Save(p);
            return Results.Ok(ProjectJson(p, store, jobs, tokens));
        });

        g.MapDelete("/projects/{id}", (string id, TravelStore store, TravelJobs jobs) =>
        {
            if (store.Get(id) is null) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            store.Delete(id);
            return Results.Ok(new { deleted = true });
        });

        // 上傳素材：PUT 原始檔案內容，檔名放在 ?name=
        g.MapPut("/projects/{id}/clips", async (string id, HttpContext ctx, TravelStore store, TravelService svc, TravelJobs jobs) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            var check = PrepareUpload(ctx, svc, out var name);
            if (check is not null) return check;
            try
            {
                return Results.Ok(await svc.SaveClipAsync(p, name, ctx.Request.Body, ctx.RequestAborted));
            }
            catch (TravelException ex)
            {
                return Fail(ex.Message);
            }
            catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
            {
                return Fail("檔案超過上傳上限", 413);
            }
        });

        g.MapDelete("/projects/{id}/clips/{clipId}", (string id, string clipId, TravelStore store, TravelService svc, TravelJobs jobs) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            return svc.RemoveClip(p, clipId) ? Results.Ok(new { deleted = true }) : NotFound();
        });

        g.MapPut("/projects/{id}/music", async (string id, HttpContext ctx, TravelStore store, TravelService svc, TravelJobs jobs) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            var check = PrepareUpload(ctx, svc, out var name);
            if (check is not null) return check;
            try
            {
                return Results.Ok(await svc.SaveMusicAsync(p, name, ctx.Request.Body, ctx.RequestAborted));
            }
            catch (TravelException ex)
            {
                return Fail(ex.Message);
            }
            catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
            {
                return Fail("檔案超過上傳上限", 413);
            }
        });

        g.MapDelete("/projects/{id}/music", (string id, TravelStore store, TravelService svc, TravelJobs jobs) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            svc.RemoveMusic(p);
            return Results.Ok(new { deleted = true });
        });

        g.MapPost("/projects/{id}/analyze", (string id, AnalyzeRequest? req, TravelStore store, TravelService svc, TravelJobs jobs, MediaTokens tokens) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (!svc.TryCheckFfmpeg(out var error)) return Fail(error);
            string model;
            lock (p)
            {
                model = Cut(string.IsNullOrWhiteSpace(req?.Model) ? p.Settings.VisionModel : req.Model.Trim(), 200);
                if (model.Length == 0) return Fail("請先選擇視覺模型");
                if (p.Clips.Count == 0) return Fail("請先上傳影片或照片");
                p.Settings.VisionModel = model;
            }
            var force = req?.Force == true;
            if (!jobs.TryStart(p, "analyze", job => svc.AnalyzeAsync(p, model, force, job))) return Busy();
            return Results.Ok(ProjectJson(p, store, jobs, tokens));
        });

        g.MapPost("/projects/{id}/plan", (string id, PlanRequest? req, TravelStore store, TravelService svc, TravelJobs jobs, MediaTokens tokens) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            string model;
            lock (p)
            {
                if (p.Clips.Count == 0) return Fail("請先上傳影片或照片");
                model = Cut(req?.Model is null ? p.Settings.TextModel : req.Model.Trim(), 200);
                p.Settings.TextModel = model;
            }
            if (!jobs.TryStart(p, "plan", job => svc.PlanAsync(p, model, job))) return Busy();
            return Results.Ok(ProjectJson(p, store, jobs, tokens));
        });

        g.MapPut("/projects/{id}/plan", (string id, TravelPlan plan, TravelStore store, TravelJobs jobs, MediaTokens tokens) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            lock (p) p.Plan = TravelService.NormalizePlan(plan, p.Clips, p.Settings);
            store.Save(p);
            return Results.Ok(ProjectJson(p, store, jobs, tokens));
        });

        g.MapPost("/projects/{id}/render", (string id, RenderRequest? req, TravelStore store, TravelService svc, TravelJobs jobs, MediaTokens tokens) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (!svc.TryCheckFfmpeg(out var error)) return Fail(error);
            lock (p)
            {
                if (p.Plan is null || p.Plan.Segments.Count == 0) return Fail("還沒有剪輯腳本，請先按「AI 產生腳本」或手動加入片段");
            }
            var preview = req?.Preview == true;
            if (!jobs.TryStart(p, "render", job => svc.RenderAsync(p, preview, job))) return Busy();
            return Results.Ok(ProjectJson(p, store, jobs, tokens));
        });

        // 從使用者電腦開放的資料夾匯入：伺服器一個一個請那台電腦上傳，邊收邊看畫面（背景工作）
        g.MapPost("/projects/{id}/import", (string id, ImportRequest? req, HttpContext ctx, TravelStore store, TravelService svc, TravelJobs jobs,
            TravelImports imports, SyncHub hub, GatewayOptions options, MediaTokens tokens) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (!svc.TryCheckFfmpeg(out var error)) return Fail(error);
            if (SyncCaller.From(ctx, options) is not { } caller) return Fail("需要 API Key 才能使用資料夾連線", 401);
            var deviceId = (req?.Device ?? "").Trim();
            var root = (req?.Root ?? "").Trim();
            if (deviceId.Length == 0 || root.Length == 0) return Fail("請先選擇電腦與資料夾");
            if (hub.Find(caller, deviceId) is not { } device) return Fail("找不到這台電腦，可能已經離線", 404);
            if (!device.Features.Contains("media")) return Fail("那台電腦上的程式版本太舊，請到「🖥 桌面版／連接我的電腦」重新下載");
            string model;
            lock (p)
            {
                model = req?.Analyze == false ? "" : Cut(string.IsNullOrWhiteSpace(req?.Model) ? p.Settings.VisionModel : req.Model.Trim(), 200);
                if (model.Length > 0) p.Settings.VisionModel = model;
            }
            var path = Cut((req?.Path ?? "").Trim(), 1000);
            if (!jobs.TryStart(p, "import", job => svc.ImportAsync(p, () => hub.Find(caller, deviceId), root, path, model, imports, job))) return Busy();
            return Results.Ok(ProjectJson(p, store, jobs, tokens));
        });

        // 匯入工作要的檔案：使用者電腦上的程式用一次性權杖上傳（一般的上傳在工作進行中會被擋下）
        g.MapPut("/import/{token}", async (string token, HttpContext ctx, TravelStore store, TravelService svc, TravelImports imports) =>
        {
            if (imports.Take(token) is not { } entry || store.Get(entry.ProjectId) is not { } p) return Fail("匯入權杖無效或已經用過", 404);
            var check = PrepareUpload(ctx, svc, out var name);
            if (check is not null) return check;
            try
            {
                entry.Clip = await svc.SaveClipAsync(p, name, ctx.Request.Body, ctx.RequestAborted);
                return Results.Ok(new { id = entry.Clip.Id });
            }
            catch (TravelException ex)
            {
                return Fail(ex.Message);
            }
        });

        g.MapPost("/projects/{id}/cancel", (string id, TravelJobs jobs) => Results.Ok(new { canceled = jobs.Cancel(id) }));

        g.MapDelete("/projects/{id}/outputs", (string id, string file, TravelStore store, TravelService svc, TravelJobs jobs) =>
        {
            if (store.Get(id) is not { } p) return NotFound();
            if (jobs.IsBusy(id)) return Busy();
            return svc.RemoveOutput(p, file) ? Results.Ok(new { deleted = true }) : NotFound();
        });

        // 縮圖、影格、成品影片：以權杖驗證，支援 Range（影片可拖曳播放）
        app.MapGet("/travel-media/{id}/{**path}", (string id, string path, string? t, string? download, TravelStore store, MediaTokens tokens) =>
        {
            if (!TravelStore.IsValidId(id) || !tokens.Validate(id, t))
                return Results.Json(new { error = "連結已失效，請重新整理頁面" }, statusCode: 403);
            if (store.Get(id) is not { } p) return NotFound();
            var rel = path.Replace('\\', '/');
            if (!(rel.StartsWith("thumbs/") || rel.StartsWith("frames/") || rel.StartsWith("out/"))) return NotFound();
            var full = store.SafePath(id, rel);
            if (full is null || !File.Exists(full)) return NotFound();

            var ext = Path.GetExtension(full).ToLowerInvariant();
            var type = ext switch
            {
                ".jpg" => "image/jpeg",
                ".mp4" => "video/mp4",
                ".srt" => "application/x-subrip",
                _ => "application/octet-stream"
            };
            string? downloadName = null;
            if (download == "1")
            {
                string title;
                lock (p) title = p.Outputs.FirstOrDefault(o => o.File == rel || o.Srt == rel)?.Title ?? p.Title;
                downloadName = SafeFileName(title) + ext;
            }
            return Results.File(full, type, downloadName, enableRangeProcessing: true);
        });
    }

    private static IResult? PrepareUpload(HttpContext ctx, TravelService svc, out string name)
    {
        name = ctx.Request.Query["name"].ToString();
        if (string.IsNullOrWhiteSpace(name)) return Fail("缺少檔名（?name=）");
        if (!svc.TryCheckFfmpeg(out var error)) return Fail(error);
        var limit = svc.MaxUploadBytes;
        if (ctx.Request.ContentLength is long len)
        {
            if (len > limit) return Fail($"檔案超過上傳上限（{limit / 1048576} MB）", 413);
            if (!svc.HasRoomFor(len)) return Fail("伺服器磁碟空間不足", 507);
        }
        // 全域上限是 100 MB（聊天用），影片上傳個別放寬
        if (ctx.Features.Get<IHttpMaxRequestBodySizeFeature>() is { IsReadOnly: false } feature)
            feature.MaxRequestBodySize = limit;
        return null;
    }

    private static JsonObject ProjectJson(TravelProject p, TravelStore store, TravelJobs jobs, MediaTokens tokens)
    {
        var node = store.ToJson(p);
        node["busy"] = jobs.IsBusy(p.Id);
        node["mediaToken"] = tokens.Issue(p.Id);
        return node;
    }

    private static TravelSettings NormalizeSettings(TravelSettings s) => new()
    {
        Aspect = s.Aspect is "9:16" or "1:1" ? s.Aspect : "16:9",
        TargetSeconds = Math.Clamp(s.TargetSeconds, 10, 600),
        Style = s.Style is "warm" or "cinematic" ? s.Style : "lively",
        Transition = s.Transition is "fadeblack" or "none" ? s.Transition : "crossfade",
        FitMode = s.FitMode == "crop" ? "crop" : "blur",
        Quality = s.Quality is "high" or "small" ? s.Quality : "standard",
        Captions = s.Captions,
        ShowTitle = s.ShowTitle,
        KeepOriginalAudio = s.KeepOriginalAudio,
        OriginalVolume = Math.Round(Math.Clamp(s.OriginalVolume, 0, 2), 2),
        MusicVolume = Math.Round(Math.Clamp(s.MusicVolume, 0, 2), 2),
        PhotoSeconds = Math.Round(Math.Clamp(s.PhotoSeconds, 1.5, 10), 1),
        VisionModel = Cut(s.VisionModel?.Trim() ?? "", 200),
        TextModel = Cut(s.TextModel?.Trim() ?? "", 200)
    };

    private static string Cut(string s, int max) => s.Length > max ? s[..max] : s;

    private static string SafeFileName(string name)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var cleaned = new string(name.Select(c => invalid.Contains(c) ? '_' : c).ToArray()).Trim();
        return cleaned.Length == 0 ? "travel" : Cut(cleaned, 80);
    }

    private static IResult Fail(string message, int status = 400) => Results.Json(new { error = message }, statusCode: status);

    private static IResult NotFound() => Fail("找不到專案或檔案", 404);

    private static IResult Busy() => Fail("這個專案正在處理中，請等目前的工作完成或先取消", 409);
}
