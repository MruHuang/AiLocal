using System.Globalization;
using System.Text;

namespace LocalAiGateway.Travel;

/// <summary>
/// 旅遊剪輯：依腳本輸出影片。
/// 1. 每段轉成相同規格的中間檔（尺寸、30fps、PCM 立體聲），套上比例調整、HDR 轉換、淡入淡出、字幕；
/// 2. 交叉溶接（xfade）或直接串接；3. 混入背景音樂並輸出 MP4，另附 SRT 字幕檔。
/// </summary>
public sealed partial class TravelService
{
    private const int Fps = 30;
    private const int SamplesPerFrame = 48000 / Fps;
    private static readonly UTF8Encoding Utf8NoBom = new(false);

    private sealed record RenderSeg(TravelClip Clip, double Start, int Frames, string Caption)
    {
        public double Dur => (double)Frames / Fps;
    }

    public static (int W, int H) OutputSize(string aspect, bool preview)
    {
        var (w, h) = aspect switch { "9:16" => (1080, 1920), "1:1" => (1080, 1080), _ => (1920, 1080) };
        return preview ? (w / 2, h / 2) : (w, h);
    }

    public async Task RenderAsync(TravelProject p, bool preview, JobContext job)
    {
        EnsureFfmpeg();
        TravelSettings s;
        TravelPlan? plan;
        Dictionary<string, TravelClip> clips;
        TravelMusic? music;
        string projectTitle;
        lock (p)
        {
            s = p.Settings;
            plan = p.Plan;
            clips = p.Clips.ToDictionary(c => c.Id);
            music = p.Music;
            projectTitle = p.Title;
        }
        if (plan is null || plan.Segments.Count == 0)
            throw new TravelException("還沒有剪輯腳本，請先按「AI 產生腳本」或手動加入片段");

        var T = TransitionSeconds(s.Transition);
        var crossfade = s.Transition == "crossfade";
        var minDur = crossfade ? 2 * T + 0.3 : 0.8; // 交叉溶接時每段必須比轉場長
        var segs = new List<RenderSeg>();
        foreach (var x in plan.Segments)
        {
            if (!clips.TryGetValue(x.ClipId, out var c)) continue;
            double start, dur;
            if (c.Kind == "image")
            {
                start = 0;
                dur = Math.Clamp(x.End - x.Start, Math.Max(1.0, minDur), 15);
            }
            else
            {
                start = Math.Clamp(x.Start, 0, Math.Max(0, c.Duration - 0.3));
                var end = Math.Clamp(x.End, start, c.Duration);
                if (end - start < minDur) end = Math.Min(c.Duration, start + minDur);
                if (end - start < minDur) start = Math.Max(0, end - minDur);
                dur = end - start;
                if (dur < minDur - 0.01)
                {
                    job.Log($"「{c.OriginalName}」的片段太短，略過");
                    continue;
                }
            }
            // 長度對齊影格，讓影像與聲音長度完全一致，串接時不會累積不同步
            var frames = Math.Max(1, (int)Math.Floor(dur * Fps + 1e-6));
            segs.Add(new RenderSeg(c, Math.Round(start, 3), frames, x.Caption?.Trim() ?? ""));
        }
        if (segs.Count == 0) throw new TravelException("腳本中沒有可用的片段");

        var dir = store.Dir(p.Id);
        var work = Path.Combine(dir, "render");
        if (Directory.Exists(work)) Directory.Delete(work, recursive: true);
        Directory.CreateDirectory(work);

        var (W, H) = OutputSize(s.Aspect, preview);
        var zscale = await ff.HasZscaleAsync(job.Token);
        var nvenc = !preview && await ff.HasNvencAsync(job.Token);
        var font = ResolveFont(bold: false);
        var titleFont = ResolveFont(bold: true) ?? font;
        if (font is null && (s.Captions || s.ShowTitle)) job.Log("伺服器上找不到中文字型，略過字幕與片頭標題");
        if (!zscale && segs.Any(x => x.Clip.Hdr is not null)) job.Log("FFmpeg 缺少 zscale 濾鏡，HDR 素材顏色可能偏灰");
        job.Log($"輸出 {W}x{H}，{(nvenc ? "NVENC 硬體編碼" : "CPU 編碼（x264）")}，共 {segs.Count} 段");

        var title = s.ShowTitle ? (string.IsNullOrWhiteSpace(plan.Title) ? projectTitle : plan.Title.Trim()) : "";

        if (!preview) job.Log($"畫質：{QualityName(s.Quality)}");

        // 1. 逐段轉檔
        var totalIn = segs.Sum(x => x.Dur);
        var done = 0.0;
        for (var i = 0; i < segs.Count; i++)
        {
            job.Token.ThrowIfCancellationRequested();
            var seg = segs[i];
            var args = SegmentArgs(dir, work, seg, i, segs.Count, W, H, T, s, zscale, nvenc, preview, font, titleFont,
                i == 0 ? title : "");
            var before = done;
            var index = i + 1;
            await ff.EncodeAsync(args, work, seg.Dur,
                f => job.Update(0.85 * (before + f * seg.Dur) / totalIn, $"轉檔片段 {index}/{segs.Count}"), job.Token);
            done += seg.Dur;
        }

        // 2. 串接
        var overlap = crossfade ? T : 0;
        var total = segs.Sum(x => x.Dur) - (segs.Count - 1) * overlap;
        if (crossfade && segs.Count > 1)
        {
            job.Update(0.85, "套用交叉溶接轉場…");
            await ff.EncodeAsync(XfadeArgs(segs, T, nvenc, preview, s.Quality), work, total,
                f => job.Update(0.85 + 0.1 * f, "套用交叉溶接轉場…"), job.Token);
        }
        else
        {
            await File.WriteAllLinesAsync(Path.Combine(work, "list.txt"),
                segs.Select((_, i) => $"file 'seg_{i:000}.mkv'"), job.Token);
            // 高畫質與預覽直接接起來；有流量上限的畫質要整支再編一次：只對各段分別設上限壓不住
            // （每段只有幾秒，實測一般畫質還是 74 MB/分）。
            string[] codec = preview || s.Quality == "high" ? ["-c", "copy"] : [.. VideoCodec(nvenc, preview, final: true, s.Quality), "-c:a", "copy"];
            job.Update(0.85, "串接片段…");
            await ff.EncodeAsync(["-f", "concat", "-safe", "0", "-i", "list.txt", .. codec, "joined.mkv"],
                work, total, f => job.Update(0.85 + 0.1 * f, "串接片段…"), job.Token);
        }

        // 3. 配樂 + MP4
        var step = music is null ? "輸出 MP4…" : "混合背景音樂…";
        job.Update(0.95, step);
        var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss", CultureInfo.InvariantCulture) + (preview ? "-preview" : "");
        var outDir = Path.Combine(dir, "out");
        Directory.CreateDirectory(outDir);
        var outFull = Path.Combine(outDir, stamp + ".mp4");
        await ff.EncodeAsync(FinalArgs(dir, music, total, s, outFull), work, total,
            f => job.Update(0.95 + 0.05 * f, step), job.Token);

        // 4. SRT 字幕檔（上傳 YouTube 時可當 CC 字幕）
        WriteSrt(Path.Combine(outDir, stamp + ".srt"), segs, overlap, T, title, s.Captions);

        lock (p)
        {
            p.Outputs.Insert(0, new TravelOutput
            {
                File = $"out/{stamp}.mp4",
                Srt = $"out/{stamp}.srt",
                Title = title.Length > 0 ? title : projectTitle,
                Created = DateTimeOffset.Now,
                Duration = Math.Round(total, 1),
                Size = new FileInfo(outFull).Length,
                Width = W,
                Height = H,
                Preview = preview
            });
        }
        PruneOutputs(p, dir);
        store.Save(p);
        try { Directory.Delete(work, recursive: true); }
        catch (IOException) { /* 下次輸出會再清 */ }
        job.Update(1, $"{total:0} 秒影片（{W}x{H}）");
    }

    private List<string> SegmentArgs(string dir, string work, RenderSeg seg, int i, int count, int W, int H, double T,
        TravelSettings s, bool zscale, bool nvenc, bool preview, string? font, string? titleFont, string title)
    {
        var first = i == 0;
        var last = i == count - 1;
        var c = seg.Clip;
        var args = new List<string>();
        var g = new StringBuilder();
        var useAudio = false;

        if (c.Kind == "video")
        {
            useAudio = s.KeepOriginalAudio && c.HasAudio;
            args.AddRange(["-ss", F(seg.Start), "-t", F(seg.Dur + 0.25), "-i", Path.Combine(dir, c.File)]);
            var input = "[0:v]setpts=PTS-STARTPTS";
            // HDR：先縮到輸出大小再轉換色彩，速度快很多（zimg 處理 4:2:0 需要偶數寬高）
            if (c.Hdr is not null && zscale)
                input += $",scale={W}:{H}:force_original_aspect_ratio=increase:force_divisible_by=2,{Tonemap}";
            g.Append(FitChain(input, c.Width, c.Height, W, H, s.FitMode));
            g.Append($"[base]fps={Fps},format=yuv420p,setsar=1,tpad=stop_mode=clone:stop_duration=2,trim=end_frame={seg.Frames},setpts=PTS-STARTPTS");
        }
        else
        {
            // 照片：先合成兩倍大小的畫面，再用 zoompan 緩慢推近或拉遠（Ken Burns）
            args.AddRange(["-i", Path.Combine(dir, c.File)]);
            g.Append(FitChain("[0:v]setpts=PTS-STARTPTS", c.Width, c.Height, W * 2, H * 2, s.FitMode));
            var zoom = i % 2 == 0 ? $"1+0.10*on/{seg.Frames}" : $"1.10-0.10*on/{seg.Frames}";
            g.Append($"[base]zoompan=z='{zoom}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d={seg.Frames}:s={W}x{H}:fps={Fps}" +
                     $",format=yuv420p,setsar=1,trim=end_frame={seg.Frames},setpts=PTS-STARTPTS");
        }
        if (!useAudio) args.AddRange(["-f", "lavfi", "-t", F(seg.Dur), "-i", "anullsrc=r=48000:cl=stereo"]);

        // 影片開頭、結尾與黑場轉場的淡入淡出
        var fadeIn = first ? 0.5 : s.Transition == "fadeblack" ? T : 0;
        var fadeOut = last ? 0.7 : s.Transition == "fadeblack" ? T : 0;
        if (fadeIn > 0) g.Append($",fade=t=in:st=0:d={F(fadeIn)}");
        if (fadeOut > 0) g.Append($",fade=t=out:st={F(seg.Dur - fadeOut)}:d={F(fadeOut)}");

        // 字幕只在轉場結束後出現，避免兩段字幕疊在一起
        var a = first ? 0.6 : T;
        var b = seg.Dur - (last ? 0.8 : T);
        if (font is not null)
        {
            var captionFrom = a;
            if (title.Length > 0 && titleFont is not null)
            {
                File.WriteAllText(Path.Combine(work, "title.txt"), Wrap(title, LineUnits(W, FontSize(W, H, 0.095))), Utf8NoBom);
                g.Append(',').Append(TitleFilter(titleFont, "title.txt", W, H, a + 0.2, Math.Min(b, 3.8)));
                captionFrom = Math.Max(a, 4.1);
            }
            if (s.Captions && seg.Caption.Length > 0 && b - captionFrom > 1.0)
            {
                var file = $"cap_{i:000}.txt";
                File.WriteAllText(Path.Combine(work, file), Wrap(seg.Caption, LineUnits(W, FontSize(W, H, 0.052))), Utf8NoBom);
                g.Append(',').Append(CaptionFilter(font, file, W, H, s.Aspect, captionFrom, b));
            }
        }
        g.Append("[v];");

        if (useAudio)
        {
            g.Append("[0:a]asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,")
             .Append($"apad,atrim=end_sample={seg.Frames * SamplesPerFrame},volume={F(Math.Clamp(s.OriginalVolume, 0, 2))}");
            // 直接切換時加極短淡入淡出避免爆音；交叉溶接由 acrossfade 處理
            var aIn = first ? 0.5 : s.Transition switch { "fadeblack" => T, "none" => 0.04, _ => 0 };
            var aOut = last ? 0.7 : s.Transition switch { "fadeblack" => T, "none" => 0.04, _ => 0 };
            if (aIn > 0) g.Append($",afade=t=in:st=0:d={F(aIn)}");
            if (aOut > 0) g.Append($",afade=t=out:st={F(seg.Dur - aOut)}:d={F(aOut)}");
            g.Append("[a]");
        }
        else
        {
            g.Append("[1:a]anull[a]");
        }

        args.AddRange(["-filter_complex", g.ToString(), "-map", "[v]", "-map", "[a]"]);
        args.AddRange(VideoCodec(nvenc, preview, final: false, "high"));
        args.AddRange(["-c:a", "pcm_s16le", "-t", F(seg.Dur), $"seg_{i:000}.mkv"]);
        return args;
    }

    /// <summary>比例相同（或選擇裁切）時直接裁切填滿；否則用模糊放大的同一畫面當背景。</summary>
    private static string FitChain(string input, int srcW, int srcH, int W, int H, string mode)
    {
        var same = srcW > 0 && srcH > 0 && Math.Abs((double)srcW / srcH - (double)W / H) < 0.02;
        if (mode == "crop" || same)
            return $"{input},scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H}[base];";
        int bw = Even(W / 4), bh = Even(H / 4);
        return $"{input},split=2[bg0][fg0];" +
               $"[bg0]scale={bw}:{bh}:force_original_aspect_ratio=increase,crop={bw}:{bh},boxblur=10:2,scale={W}:{H},eq=brightness=-0.06[bg1];" +
               $"[fg0]scale={W}:{H}:force_original_aspect_ratio=decrease:force_divisible_by=2[fg1];" +
               "[bg1][fg1]overlay=(W-w)/2:(H-h)/2[base];";
    }

    private static List<string> XfadeArgs(List<RenderSeg> segs, double T, bool nvenc, bool preview, string quality)
    {
        var args = new List<string>();
        for (var i = 0; i < segs.Count; i++) args.AddRange(["-i", $"seg_{i:000}.mkv"]);
        var g = new StringBuilder();
        string v = "[0:v]", a = "[0:a]";
        var offset = 0.0;
        for (var i = 1; i < segs.Count; i++)
        {
            offset += segs[i - 1].Dur - T;
            var end = i == segs.Count - 1;
            var vo = end ? "[vout]" : $"[v{i}]";
            var ao = end ? "[aout]" : $"[a{i}]";
            g.Append($"{v}[{i}:v]xfade=transition=fade:duration={F(T)}:offset={F(offset)}{vo};");
            g.Append($"{a}[{i}:a]acrossfade=d={F(T)}{ao};");
            v = vo;
            a = ao;
        }
        args.AddRange(["-filter_complex", g.ToString().TrimEnd(';'), "-map", "[vout]", "-map", "[aout]"]);
        args.AddRange(VideoCodec(nvenc, preview, final: true, quality));
        args.AddRange(["-c:a", "pcm_s16le", "joined.mkv"]);
        return args;
    }

    private static List<string> FinalArgs(string dir, TravelMusic? music, double total, TravelSettings s, string outFull)
    {
        var args = new List<string> { "-i", "joined.mkv" };
        if (music is not null)
        {
            args.AddRange(["-stream_loop", "-1", "-i", Path.Combine(dir, music.File)]); // 音樂比影片短就重複播放
            var fadeOut = Math.Min(3, total / 4);
            var g = $"[1:a]atrim=duration={F(total)},asetpts=PTS-STARTPTS,aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo," +
                    $"afade=t=in:st=0:d={F(Math.Min(1.5, total / 4))},afade=t=out:st={F(Math.Max(0, total - fadeOut))}:d={F(fadeOut)}," +
                    $"volume={F(Math.Clamp(s.MusicVolume, 0, 2))}[m];" +
                    "[0:a]aformat=sample_fmts=fltp:channel_layouts=stereo[o];" +
                    "[o][m]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[a]";
            args.AddRange(["-filter_complex", g, "-map", "0:v", "-map", "[a]"]);
        }
        else
        {
            args.AddRange(["-map", "0:v", "-map", "0:a"]);
        }
        args.AddRange(["-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", "-t", F(total), outFull]);
        return args;
    }

    private static string QualityName(string quality) => quality switch
    {
        "high" => "高畫質（不限流量）",
        "small" => "小檔案（每分鐘約 30 MB 以內）",
        _ => "一般（每分鐘約 60 MB 以內）"
    };

    /// <summary>
    /// quality 是 high 時維持固定畫質、不限流量（變動大的旅遊畫面每分鐘可能 80～180 MB）；
    /// standard、small 另外加流量上限：影片 7.8／3.8 Mbps，加上 192k 的聲音約是每分鐘 60／30 MB（2026-12-30 使用者要求）。
    /// 中間檔一律用 high，成品才套上限，避免壓兩次。
    /// </summary>
    private static string[] VideoCodec(bool nvenc, bool preview, bool final, string quality)
    {
        if (preview) return ["-c:v", "libx264", "-preset", "ultrafast", "-crf", "28", "-pix_fmt", "yuv420p"];
        if (quality is "standard" or "small")
        {
            var small = quality == "small";
            string[] cap = ["-maxrate", small ? "3800k" : "7800k", "-bufsize", small ? "7600k" : "15600k", "-pix_fmt", "yuv420p"];
            string[] head = nvenc
                ? ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", small ? "27" : "23", "-b:v", "0"]
                : ["-c:v", "libx264", "-preset", "faster", "-crf", small ? "25" : "22"];
            return [.. head, .. cap];
        }
        if (nvenc) return ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", final ? "21" : "20", "-b:v", "0", "-pix_fmt", "yuv420p"];
        return ["-c:v", "libx264", "-preset", final ? "faster" : "veryfast", "-crf", final ? "20" : "19", "-pix_fmt", "yuv420p"];
    }

    private static string CaptionFilter(string font, string file, int W, int H, string aspect, double from, double to)
    {
        var fs = FontSize(W, H, 0.052);
        var margin = aspect == "9:16" ? (int)(H * 0.2) : (int)(H * 0.075); // 直式避開 Shorts/Reels 下方按鈕
        var border = Math.Max(2, fs / 16);
        return $"drawtext=fontfile={FilterPath(font)}:textfile={file}:expansion=none:fontsize={fs}:fontcolor=white" +
               $":borderw={border}:bordercolor=black@0.6:shadowx=0:shadowy={border}:shadowcolor=black@0.4:line_spacing={fs / 4}" +
               $":text_align=C:x=(w-text_w)/2:y=h-text_h-{margin}:alpha='{Alpha(from, to, 0.3)}'";
    }

    private static string TitleFilter(string font, string file, int W, int H, double from, double to)
    {
        var fs = FontSize(W, H, 0.095);
        var border = Math.Max(2, fs / 14);
        return $"drawtext=fontfile={FilterPath(font)}:textfile={file}:expansion=none:fontsize={fs}:fontcolor=white" +
               $":borderw={border}:bordercolor=black@0.5:shadowx=0:shadowy={border}:shadowcolor=black@0.45:line_spacing={fs / 5}" +
               $":text_align=C:x=(w-text_w)/2:y=(h-text_h)/2:alpha='{Alpha(from, to, 0.5)}'";
    }

    private static int FontSize(int W, int H, double ratio) => Math.Max(12, (int)Math.Round(Math.Min(W, H) * ratio));

    /// <summary>一行可放的「字寬單位」：中文字 1、英數約 0.55。</summary>
    private static double LineUnits(int W, int fontSize) => W * 0.86 / fontSize;

    private static string Alpha(double from, double to, double ramp) =>
        $"min(1,max(0,min((t-{F(from)})/{F(ramp)},({F(to)}-t)/{F(ramp)})))";

    /// <summary>濾鏡參數中的路徑：反斜線改斜線、冒號跳脫，外加單引號。</summary>
    private static string FilterPath(string path) => "'" + path.Replace('\\', '/').Replace(":", "\\:") + "'";

    private static int Even(int v) => Math.Max(2, v / 2 * 2);

    private static double Units(string s) => s.Sum(ch => ch < '\u2e80' ? 0.55 : 1.0);

    /// <summary>
    /// 太長時斷成兩行：兩行都要放得下，盡量等長；標點或空白後面斷行優先，
    /// 不把英文單字切開、不讓標點落在行首。兩行還放不下就截斷加「…」。
    /// </summary>
    internal static string Wrap(string text, double maxUnits)
    {
        text = text.Trim();
        if (Units(text) <= maxUnits) return text;
        if (Units(text) > maxUnits * 2)
        {
            var sb = new StringBuilder();
            foreach (var ch in text)
            {
                if (Units(sb.ToString() + ch) > maxUnits * 2 - 1) break;
                sb.Append(ch);
            }
            text = sb.ToString().TrimEnd() + "…";
        }
        const string breakAfter = "，、。！？；：,.!?)）」』 ";
        const string noLineStart = "，、。！？；：,.!?)）」』…";
        var cut = text.Length / 2;
        var best = double.MaxValue;
        for (var pos = 1; pos < text.Length; pos++)
        {
            if (char.IsLowSurrogate(text[pos])) continue;
            var worst = Math.Max(Units(text[..pos].Trim()), Units(text[pos..].Trim()));
            var score = worst
                        + (breakAfter.Contains(text[pos - 1]) ? 0 : 1.5)
                        + (noLineStart.Contains(text[pos]) ? 3 : 0)
                        + (char.IsAsciiLetterOrDigit(text[pos - 1]) && char.IsAsciiLetterOrDigit(text[pos]) ? 4 : 0)
                        + (worst > maxUnits ? 100 : 0);
            if (score < best)
            {
                best = score;
                cut = pos;
            }
        }
        return text[..cut].Trim().TrimEnd('，', '、', ',') + "\n" + text[cut..].Trim();
    }

    private static void WriteSrt(string path, List<RenderSeg> segs, double overlap, double T, string title, bool captions)
    {
        var sb = new StringBuilder();
        var n = 0;
        var t0 = 0.0;
        for (var i = 0; i < segs.Count; i++)
        {
            var seg = segs[i];
            var a = t0 + (i == 0 ? 0.6 : T);
            var b = t0 + seg.Dur - (i == segs.Count - 1 ? 0.8 : T);
            if (i == 0 && title.Length > 0)
            {
                Add(a + 0.2, Math.Min(b, t0 + 3.8), title);
                a = Math.Max(a, t0 + 4.1);
            }
            if (captions && seg.Caption.Length > 0 && b - a > 1.0) Add(a, b, seg.Caption);
            t0 += seg.Dur - overlap;
        }
        File.WriteAllText(path, sb.ToString(), Utf8NoBom);

        void Add(double from, double to, string text)
        {
            if (to - from < 0.3) return;
            n++;
            sb.Append(n).Append('\n').Append(Ts(from)).Append(" --> ").Append(Ts(to)).Append('\n').Append(text).Append("\n\n");
        }

        static string Ts(double sec)
        {
            var ts = TimeSpan.FromSeconds(Math.Max(0, sec));
            return $"{(int)ts.TotalHours:00}:{ts.Minutes:00}:{ts.Seconds:00},{ts.Milliseconds:000}";
        }
    }

    private void PruneOutputs(TravelProject p, string dir)
    {
        List<TravelOutput> old;
        lock (p)
        {
            if (p.Outputs.Count <= 12) return;
            old = p.Outputs.GetRange(12, p.Outputs.Count - 12);
            p.Outputs.RemoveRange(12, p.Outputs.Count - 12);
        }
        foreach (var o in old)
        {
            TryDelete(Path.Combine(dir, o.File));
            if (o.Srt is not null) TryDelete(Path.Combine(dir, o.Srt));
        }
    }

    private string? ResolveFont(bool bold)
    {
        var configured = bold ? options.TitleFontFile : options.FontFile;
        var fonts = Environment.GetFolderPath(Environment.SpecialFolder.Fonts);
        if (string.IsNullOrEmpty(fonts))
            fonts = Path.Combine(Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows", "Fonts");
        var candidates = new List<string>();
        if (!string.IsNullOrWhiteSpace(configured)) candidates.Add(Environment.ExpandEnvironmentVariables(configured.Trim()));
        if (bold) candidates.Add(Path.Combine(fonts, "msjhbd.ttc"));
        candidates.AddRange(new[] { "msjh.ttc", "mingliu.ttc", "kaiu.ttf", "msyh.ttc" }.Select(f => Path.Combine(fonts, f)));
        return candidates.FirstOrDefault(f => !f.Contains('\'') && File.Exists(f));
    }

    public string? FontInUse() => ResolveFont(bold: false);
}
