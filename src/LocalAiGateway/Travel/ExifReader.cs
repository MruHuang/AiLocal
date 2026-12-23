using System.Buffers.Binary;
using System.Globalization;
using System.Text;

namespace LocalAiGateway.Travel;

/// <summary>
/// 讀取 JPEG 的 EXIF 方向與拍攝時間。新版 FFmpeg 會依 EXIF 自動轉正畫面，
/// 這裡只用來計算顯示尺寸與排序素材。
/// </summary>
public static class ExifReader
{
    public sealed record ExifInfo(int Orientation, DateTimeOffset? Taken);

    private static readonly ExifInfo None = new(1, null);

    public static ExifInfo Read(string path)
    {
        try
        {
            using var fs = File.OpenRead(path);
            var buf = new byte[(int)Math.Min(fs.Length, 256 * 1024)];
            var n = fs.ReadAtLeast(buf, buf.Length, throwOnEndOfStream: false);
            return Parse(buf.AsSpan(0, n));
        }
        catch (IOException)
        {
            return None;
        }
    }

    public static ExifInfo Parse(ReadOnlySpan<byte> data)
    {
        if (data.Length < 4 || data[0] != 0xFF || data[1] != 0xD8) return None;
        var pos = 2;
        while (pos + 4 <= data.Length && data[pos] == 0xFF)
        {
            var marker = data[pos + 1];
            if (marker is 0xD9 or 0xDA) break; // EOI / 影像資料開始
            var len = (data[pos + 2] << 8) | data[pos + 3];
            if (len < 2 || pos + 2 + len > data.Length) break;
            if (marker == 0xE1)
            {
                var seg = data.Slice(pos + 4, len - 2);
                if (seg.Length > 14 && seg[..6].SequenceEqual("Exif\0\0"u8)) return ParseTiff(seg[6..]);
            }
            pos += 2 + len;
        }
        return None;
    }

    private static ExifInfo ParseTiff(ReadOnlySpan<byte> t)
    {
        bool le;
        if (t[0] == 'I' && t[1] == 'I') le = true;
        else if (t[0] == 'M' && t[1] == 'M') le = false;
        else return None;

        var orientation = 1;
        long exifIfd = -1;
        string? taken = null, offset = null, fallbackTaken = null;

        var ifd0 = U32(t, 4, le);
        foreach (var e in Entries(t, ifd0, le))
        {
            var tag = U16(t, e, le);
            if (tag == 0x0112) orientation = U16(t, e + 8, le);
            else if (tag == 0x8769) exifIfd = U32(t, e + 8, le);
            else if (tag == 0x0132) fallbackTaken = Ascii(t, e, le);
        }
        if (exifIfd > 0)
        {
            foreach (var e in Entries(t, exifIfd, le))
            {
                var tag = U16(t, e, le);
                if (tag == 0x9003) taken = Ascii(t, e, le);
                else if (tag == 0x9011) offset = Ascii(t, e, le);
            }
        }
        return new ExifInfo(orientation is >= 1 and <= 8 ? orientation : 1, ParseDate(taken ?? fallbackTaken, offset));
    }

    private static List<int> Entries(ReadOnlySpan<byte> t, long ifd, bool le)
    {
        var list = new List<int>();
        if (ifd <= 0 || ifd + 2 > t.Length) return list;
        var count = U16(t, (int)ifd, le);
        for (var i = 0; i < count; i++)
        {
            var e = (int)ifd + 2 + i * 12;
            if (e + 12 > t.Length) break;
            list.Add(e);
        }
        return list;
    }

    private static string? Ascii(ReadOnlySpan<byte> t, int entry, bool le)
    {
        var count = U32(t, entry + 4, le);
        if (count is <= 0 or > 64) return null;
        var start = count <= 4 ? entry + 8 : U32(t, entry + 8, le);
        if (start < 0 || start + count > t.Length) return null;
        return Encoding.ASCII.GetString(t.Slice((int)start, (int)count)).TrimEnd('\0', ' ');
    }

    private static DateTimeOffset? ParseDate(string? value, string? offset)
    {
        if (value is null || !DateTime.TryParseExact(value, "yyyy:MM:dd HH:mm:ss", CultureInfo.InvariantCulture,
                DateTimeStyles.None, out var local) || local.Year < 2000)
            return null;
        if (offset is not null && TimeSpan.TryParseExact(offset.TrimStart('+'), @"hh\:mm", CultureInfo.InvariantCulture, out var span))
            return new DateTimeOffset(local, offset.StartsWith('-') ? -span : span);
        // 沒有時區資訊時視為伺服器所在時區
        return new DateTimeOffset(local, TimeZoneInfo.Local.GetUtcOffset(local));
    }

    private static int U16(ReadOnlySpan<byte> s, int o, bool le) => o + 2 > s.Length ? 0 :
        le ? BinaryPrimitives.ReadUInt16LittleEndian(s[o..]) : BinaryPrimitives.ReadUInt16BigEndian(s[o..]);

    private static long U32(ReadOnlySpan<byte> s, int o, bool le) => o + 4 > s.Length ? 0 :
        le ? BinaryPrimitives.ReadUInt32LittleEndian(s[o..]) : BinaryPrimitives.ReadUInt32BigEndian(s[o..]);
}
