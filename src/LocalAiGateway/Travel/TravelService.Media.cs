using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LocalAiGateway.Travel;

/// <summary>旅遊剪輯：素材上傳、探測、縮圖（分析、腳本、輸出在其他 partial 檔）。</summary>
public sealed partial class TravelService(TravelStore store, FfmpegTools ff, OllamaApi ollama, TravelOptions options)
{
    public static readonly string[] VideoExt = [".mp4", ".mov", ".m4v", ".mkv", ".avi", ".mts", ".m2ts", ".3gp", ".webm", ".wmv"];
    public static readonly string[] ImageExt = [".jpg", ".jpeg", ".png", ".webp", ".bmp", ".heic", ".heif"];
    public static readonly string[] MusicExt = [".mp3", ".m4a", ".aac", ".wav", ".flac", ".ogg", ".opus"];

    /// <summary>HDR（iPhone 的 HLG / 杜比視界、PQ）轉成一般 SDR，避免畫面發灰。</summary>
    private const string Tonemap =
        "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p";

    public long MaxUploadBytes => Math.Max(1, options.MaxUploadMB) * 1024L * 1024L;

    public bool HasRoomFor(long bytes) => store.FreeBytes() - bytes > options.MinFreeGB * 1024L * 1024L * 1024L;

    private const string FfmpegMissing = "伺服器上找不到 FFmpeg，請重新執行 install.cmd（或在設定檔 Travel:FfmpegPath 指定 ffmpeg.exe 位置）";

    public bool TryCheckFfmpeg(out string error)
    {
        error = ff.Available ? "" : FfmpegMissing;
        return ff.Available;
    }

    public void EnsureFfmpeg()
    {
        if (!ff.Available) throw new TravelException(FfmpegMissing);
    }

    public async Task<TravelClip> SaveClipAsync(TravelProject p, string originalName, Stream body, CancellationToken ct)
    {
        EnsureFfmpeg();
        var ext = Path.GetExtension(originalName).ToLowerInvariant();
        var kind = VideoExt.Contains(ext) ? "video"
            : ImageExt.Contains(ext) ? "image"
            : throw new TravelException($"不支援「{ext}」格式。影片：{string.Join(' ', VideoExt)}；照片：{string.Join(' ', ImageExt)}");

        string id;
        lock (p)
        {
            id = $"c{p.NextClipNo:000}";
            p.NextClipNo++;
        }
        var dir = store.Dir(p.Id);
        var full = Path.Combine(dir, "src", id + ext);
        await ReceiveAsync(body, full, ct);

        var clip = new TravelClip
        {
            Id = id,
            File = $"src/{id}{ext}",
            OriginalName = DisplayName(originalName),
            Kind = kind,
            Size = new FileInfo(full).Length
        };
        try
        {
            await ProbeAsync(dir, clip, ct);
        }
        catch (Exception ex) when (ex is FfmpegException or JsonException or InvalidOperationException or KeyNotFoundException or FormatException)
        {
            TryDelete(full);
            var hint = ext is ".heic" or ".heif" ? "（HEIC 照片請先轉成 JPG）" : "";
            throw new TravelException($"無法讀取「{clip.OriginalName}」{hint}");
        }

        var thumb = $"thumbs/{id}.jpg";
        var at = clip.Kind == "video" ? Math.Min(1.0, clip.Duration * 0.3) : 0;
        if (await ExtractFrameAsync(dir, clip, at, thumb, 320, ct)) clip.Thumb = thumb;

        lock (p) p.Clips.Add(clip);
        store.Save(p);
        return clip;
    }

    public async Task<TravelMusic> SaveMusicAsync(TravelProject p, string originalName, Stream body, CancellationToken ct)
    {
        EnsureFfmpeg();
        var ext = Path.GetExtension(originalName).ToLowerInvariant();
        if (!MusicExt.Contains(ext)) throw new TravelException($"不支援「{ext}」格式的音樂，可用：{string.Join(' ', MusicExt)}");

        var dir = store.Dir(p.Id);
        var tmp = Path.Combine(dir, "music-upload" + ext);
        await ReceiveAsync(body, tmp, ct);
        double duration;
        try
        {
            using var doc = await ff.ProbeAsync(tmp, ct);
            var root = doc.RootElement;
            if (!root.GetProperty("streams").EnumerateArray().Any(s => Str(s, "codec_type") == "audio"))
                throw new InvalidOperationException("沒有音軌");
            duration = Dbl(root.GetProperty("format"), "duration") ?? 0;
        }
        catch (Exception ex) when (ex is FfmpegException or JsonException or InvalidOperationException or KeyNotFoundException)
        {
            TryDelete(tmp);
            throw new TravelException($"無法讀取音樂檔「{DisplayName(originalName)}」");
        }

        TravelMusic? old;
        lock (p) old = p.Music;
        if (old is not null) TryDelete(Path.Combine(dir, old.File));
        File.Move(tmp, Path.Combine(dir, "music" + ext), overwrite: true);

        var music = new TravelMusic { File = "music" + ext, OriginalName = DisplayName(originalName), Duration = Math.Round(duration, 1) };
        lock (p) p.Music = music;
        store.Save(p);
        return music;
    }

    public void RemoveMusic(TravelProject p)
    {
        TravelMusic? old;
        lock (p)
        {
            old = p.Music;
            p.Music = null;
        }
        if (old is not null) TryDelete(Path.Combine(store.Dir(p.Id), old.File));
        store.Save(p);
    }

    public bool RemoveClip(TravelProject p, string clipId)
    {
        TravelClip? clip;
        lock (p)
        {
            clip = p.Clips.FirstOrDefault(c => c.Id == clipId);
            if (clip is null) return false;
            p.Clips.Remove(clip);
            p.Plan?.Segments.RemoveAll(s => s.ClipId == clipId);
        }
        var dir = store.Dir(p.Id);
        TryDelete(Path.Combine(dir, clip.File));
        if (clip.Thumb is not null) TryDelete(Path.Combine(dir, clip.Thumb));
        foreach (var f in clip.Frames) TryDelete(Path.Combine(dir, f.File));
        store.Save(p);
        return true;
    }

    public bool RemoveOutput(TravelProject p, string file)
    {
        TravelOutput? output;
        lock (p)
        {
            output = p.Outputs.FirstOrDefault(o => o.File == file);
            if (output is null) return false;
            p.Outputs.Remove(output);
        }
        var dir = store.Dir(p.Id);
        TryDelete(Path.Combine(dir, output.File));
        if (output.Srt is not null) TryDelete(Path.Combine(dir, output.Srt));
        store.Save(p);
        return true;
    }

    private static async Task ReceiveAsync(Stream body, string path, CancellationToken ct)
    {
        var part = path + ".part";
        try
        {
            await using (var fs = new FileStream(part, FileMode.Create, FileAccess.Write, FileShare.None, 1 << 16, useAsync: true))
                await body.CopyToAsync(fs, 1 << 20, ct);
            File.Move(part, path, overwrite: true);
        }
        catch
        {
            TryDelete(part);
            throw;
        }
    }

    private async Task ProbeAsync(string dir, TravelClip clip, CancellationToken ct)
    {
        var full = Path.Combine(dir, clip.File);
        using var doc = await ff.ProbeAsync(full, ct);
        var root = doc.RootElement;

        JsonElement video = default;
        var hasVideo = false;
        var hasAudio = false;
        foreach (var s in root.GetProperty("streams").EnumerateArray())
        {
            var type = Str(s, "codec_type");
            if (type == "audio") hasAudio = true;
            if (type == "video" && !hasVideo && !IsCoverArt(s))
            {
                video = s;
                hasVideo = true;
            }
        }
        if (!hasVideo) throw new InvalidOperationException("沒有影像");
        int w = Int(video, "width"), h = Int(video, "height");
        if (w <= 0 || h <= 0) throw new InvalidOperationException("無法取得畫面尺寸");

        if (clip.Kind == "video")
        {
            var dur = Dbl(root.GetProperty("format"), "duration") ?? Dbl(video, "duration") ?? 0;
            if (dur < 0.5) throw new InvalidOperationException("影片太短");
            clip.Duration = Math.Round(dur, 3);
            clip.HasAudio = hasAudio;
            if (Math.Abs(Rotation(video)) % 180 == 90) (w, h) = (h, w);
            clip.Hdr = Str(video, "color_transfer") switch { "arib-std-b67" => "hlg", "smpte2084" => "pq", _ => null };
            clip.TakenAt = CreationTime(root, video);
        }
        else
        {
            var exif = ExifReader.Read(full);
            if (exif.Orientation >= 5) (w, h) = (h, w); // 5~8 表示轉 90 度
            clip.TakenAt = exif.Taken;
        }
        clip.Width = w;
        clip.Height = h;
    }

    /// <summary>擷取單張畫面（縮圖、分析用影格）。路徑皆相對於專案資料夾。</summary>
    private async Task<bool> ExtractFrameAsync(string dir, TravelClip clip, double t, string relOut, int maxSide, CancellationToken ct)
    {
        var args = new List<string> { "-hide_banner", "-nostdin", "-loglevel", "error", "-y" };
        if (clip.Kind == "video") args.AddRange(["-ss", F(t)]);
        args.AddRange(["-i", clip.File, "-frames:v", "1"]);
        var vf = $"scale={maxSide}:{maxSide}:force_original_aspect_ratio=decrease";
        if (clip.Hdr is not null && await ff.HasZscaleAsync(ct)) vf += "," + Tonemap;
        args.AddRange(["-vf", vf, "-q:v", "4", relOut]);
        var r = await ff.RunAsync(ff.FfmpegPath!, args, dir, ct);
        return r.ExitCode == 0 && File.Exists(Path.Combine(dir, relOut));
    }

    private static bool IsCoverArt(JsonElement s) =>
        s.TryGetProperty("disposition", out var d) && d.TryGetProperty("attached_pic", out var a) &&
        a.ValueKind == JsonValueKind.Number && a.GetInt32() == 1;

    private static int Rotation(JsonElement v)
    {
        if (v.TryGetProperty("side_data_list", out var list) && list.ValueKind == JsonValueKind.Array)
        {
            foreach (var sd in list.EnumerateArray())
                if (sd.TryGetProperty("rotation", out var r) && r.TryGetDouble(out var deg)) return (int)Math.Round(deg);
        }
        if (v.TryGetProperty("tags", out var tags) && Tag(tags, "rotate") is { } rot && int.TryParse(rot, out var deg2)) return deg2;
        return 0;
    }

    private static DateTimeOffset? CreationTime(JsonElement root, JsonElement video)
    {
        var values = new List<string?>();
        if (root.GetProperty("format").TryGetProperty("tags", out var ft))
        {
            values.Add(Tag(ft, "com.apple.quicktime.creationdate")); // iPhone：含拍攝地時區
            values.Add(Tag(ft, "creation_time"));
        }
        if (video.TryGetProperty("tags", out var vt)) values.Add(Tag(vt, "creation_time"));
        foreach (var v in values)
        {
            if (string.IsNullOrWhiteSpace(v)) continue;
            var s = Regex.Replace(v.Trim(), @"([+-]\d{2})(\d{2})$", "$1:$2");
            if (DateTimeOffset.TryParse(s, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var dt) && dt.Year >= 2000)
                return dt;
        }
        return null;
    }

    private static string? Tag(JsonElement tags, string key)
    {
        if (tags.ValueKind != JsonValueKind.Object) return null;
        foreach (var prop in tags.EnumerateObject())
            if (string.Equals(prop.Name, key, StringComparison.OrdinalIgnoreCase) && prop.Value.ValueKind == JsonValueKind.String)
                return prop.Value.GetString();
        return null;
    }

    private static string? Str(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static int Int(JsonElement e, string name) =>
        e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var i) ? i : 0;

    private static double? Dbl(JsonElement e, string name)
    {
        if (!e.TryGetProperty(name, out var v)) return null;
        if (v.ValueKind == JsonValueKind.Number) return v.GetDouble();
        return v.ValueKind == JsonValueKind.String &&
               double.TryParse(v.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) ? d : null;
    }

    /// <summary>數字一律用不受地區設定影響的格式（FFmpeg 參數用）。</summary>
    private static string F(double v) => v.ToString("0.######", CultureInfo.InvariantCulture);

    private static string DisplayName(string name)
    {
        var n = Path.GetFileName(name.Replace('\\', '/').Split('/').Last());
        n = new string(n.Where(c => !char.IsControl(c)).ToArray()).Trim();
        if (n.Length == 0) n = "未命名";
        return n.Length > 120 ? n[..120] : n;
    }

    private static void TryDelete(string path)
    {
        try { if (File.Exists(path)) File.Delete(path); }
        catch (IOException) { /* 檔案使用中，略過 */ }
        catch (UnauthorizedAccessException) { }
    }
}
