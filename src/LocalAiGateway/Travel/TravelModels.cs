namespace LocalAiGateway.Travel;

/// <summary>appsettings 的 "Travel" 區段。</summary>
public sealed class TravelOptions
{
    /// <summary>專案與素材存放位置；空白 = 閘道資料夾\travel。</summary>
    public string WorkDirectory { get; set; } = "";
    /// <summary>ffmpeg.exe（或所在資料夾）；空白 = 自動尋找 AiLocal\ffmpeg\bin 與 PATH。</summary>
    public string FfmpegPath { get; set; } = "";
    /// <summary>字幕字型；空白 = 微軟正黑體。</summary>
    public string FontFile { get; set; } = "";
    /// <summary>片頭標題字型；空白 = 微軟正黑體粗體。</summary>
    public string TitleFontFile { get; set; } = "";
    public long MaxUploadMB { get; set; } = 8192;
    /// <summary>上傳後磁碟至少要保留的空間。</summary>
    public int MinFreeGB { get; set; } = 5;
    /// <summary>有 NVIDIA 顯示卡時用 NVENC 硬體編碼（測試失敗會自動改用 CPU）。</summary>
    public bool UseNvenc { get; set; } = true;
}

public sealed class TravelProject
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public DateTimeOffset Created { get; set; }
    public DateTimeOffset Updated { get; set; }
    public TravelSettings Settings { get; set; } = new();
    public List<TravelClip> Clips { get; set; } = [];
    public TravelMusic? Music { get; set; }
    public TravelPlan? Plan { get; set; }
    public JobState? Job { get; set; }
    public List<TravelOutput> Outputs { get; set; } = [];
    public int NextClipNo { get; set; } = 1;
}

public sealed class TravelSettings
{
    /// <summary>16:9 | 9:16 | 1:1</summary>
    public string Aspect { get; set; } = "16:9";
    public int TargetSeconds { get; set; } = 60;
    /// <summary>lively（輕快）| warm（溫馨）| cinematic（電影感）</summary>
    public string Style { get; set; } = "lively";
    /// <summary>crossfade（交叉溶接）| fadeblack（黑場淡入淡出）| none（直接切換）</summary>
    public string Transition { get; set; } = "crossfade";
    /// <summary>比例不同時：blur（模糊背景）| crop（裁切填滿）</summary>
    public string FitMode { get; set; } = "blur";
    /// <summary>成品畫質：standard（約每分鐘 60 MB 以內）| high（不限流量，檔案大）| small（約每分鐘 30 MB 以內）</summary>
    public string Quality { get; set; } = "standard";
    public bool Captions { get; set; } = true;
    public bool ShowTitle { get; set; } = true;
    public bool KeepOriginalAudio { get; set; } = true;
    public double OriginalVolume { get; set; } = 0.6;
    public double MusicVolume { get; set; } = 0.5;
    public double PhotoSeconds { get; set; } = 3.5;
    public string VisionModel { get; set; } = "";
    public string TextModel { get; set; } = "";
}

public sealed class TravelClip
{
    public string Id { get; set; } = "";
    /// <summary>相對於專案資料夾的路徑，例如 src/c001.mov。</summary>
    public string File { get; set; } = "";
    public string OriginalName { get; set; } = "";
    /// <summary>video | image</summary>
    public string Kind { get; set; } = "video";
    public long Size { get; set; }
    public double Duration { get; set; }
    /// <summary>顯示尺寸（已套用旋轉）。</summary>
    public int Width { get; set; }
    public int Height { get; set; }
    public bool HasAudio { get; set; }
    /// <summary>hlg | pq | null（SDR）</summary>
    public string? Hdr { get; set; }
    public DateTimeOffset? TakenAt { get; set; }
    public string? Thumb { get; set; }
    public List<TravelFrame> Frames { get; set; } = [];
    public string? Summary { get; set; }
}

public sealed class TravelFrame
{
    public double T { get; set; }
    public string File { get; set; } = "";
    /// <summary>null = 尚未經 AI 分析。</summary>
    public string? Desc { get; set; }
    public int Score { get; set; } = 5;
    public List<string> Tags { get; set; } = [];
}

public sealed class TravelMusic
{
    public string File { get; set; } = "";
    public string OriginalName { get; set; } = "";
    public double Duration { get; set; }
}

public sealed class TravelPlan
{
    public string Title { get; set; } = "";
    public List<PlanSegment> Segments { get; set; } = [];
    public string Description { get; set; } = "";
    public List<string> Hashtags { get; set; } = [];
    /// <summary>ai | auto | manual</summary>
    public string Source { get; set; } = "manual";
    public string? Model { get; set; }
    public string? Note { get; set; }
}

public sealed class PlanSegment
{
    public string ClipId { get; set; } = "";
    public double Start { get; set; }
    public double End { get; set; }
    public string Caption { get; set; } = "";
}

public sealed class JobState
{
    /// <summary>analyze | plan | render</summary>
    public string Kind { get; set; } = "";
    /// <summary>queued | running | done | error | canceled</summary>
    public string Status { get; set; } = "";
    public double Progress { get; set; }
    public string Message { get; set; } = "";
    public DateTimeOffset Started { get; set; }
    public DateTimeOffset? Finished { get; set; }
    public string? Error { get; set; }
    public List<string> Log { get; set; } = [];
}

public sealed class TravelOutput
{
    public string File { get; set; } = "";
    public string? Srt { get; set; }
    public string Title { get; set; } = "";
    public DateTimeOffset Created { get; set; }
    public double Duration { get; set; }
    public long Size { get; set; }
    public int Width { get; set; }
    public int Height { get; set; }
    public bool Preview { get; set; }
}

/// <summary>可以直接顯示給使用者的錯誤。</summary>
public sealed class TravelException(string message) : Exception(message);
