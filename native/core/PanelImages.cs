using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

public static class PanelImageLimits
{
    public const int Count = 8;
    public const int ImageBytes = 8 * 1024 * 1024;
    public const int MessageBytes = 12 * 1024 * 1024;
    /// <summary>12 MiB of binary becomes 16 MiB of base64; bounded room for text and JSON metadata remains.</summary>
    public const int MessageBodyBytes = 17 * 1024 * 1024;
}

public sealed class PanelImage
{
    public string Id { get; set; } = "";
    public string Path { get; set; } = "";
    public string MediaType { get; set; } = "";
    public int Bytes { get; set; }
    public string? Name { get; set; }
}

/// <summary>A panel content part: text, an uploaded image (Data) or a stored image reference (Image).</summary>
public sealed class PanelContentPart
{
    /// <summary>text | image</summary>
    public string Type { get; set; } = "text";
    public string? Text { get; set; }
    public string? MediaType { get; set; }
    public string? Data { get; set; }
    public string? Name { get; set; }
    public PanelImage? Image { get; set; }
}

public sealed class PanelContentResult
{
    public string Text { get; set; } = "";
    public List<PanelContentPart> Content { get; set; } = new();
}

/// <summary>Panel image admission and immutable local storage. No uploaded bytes enter a Trigger or prompt.</summary>
public static class PanelImages
{
    private static readonly Dictionary<string, string> Extensions = new()
    {
        ["image/png"] = ".png",
        ["image/jpeg"] = ".jpg",
        ["image/webp"] = ".webp",
        ["image/gif"] = ".gif",
    };
    private static readonly Regex Base64Pattern = new(@"^[A-Za-z0-9+/]*={0,2}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex DataUrl = new(@"^data:([^;,]+);base64,", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex NameStrip = new(@"[\\/\x00-\x1f\x7f]", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex IdPattern = new(@"^[a-f0-9]{64}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);

    private static string Digest(byte[] data) => Convert.ToHexString(SHA256.HashData(data)).ToLowerInvariant();

    /// <summary>Validate the wire shape, canonical base64, byte budgets and declared raster format before writing anything.</summary>
    public static PanelContentResult PanelContent(JsonObject body)
    {
        var contentNode = body["content"];
        if (contentNode is not null && contentNode is not JsonArray)
            throw new InvalidOperationException("Panel content must be an array");
        var textNode = body["text"];
        if (textNode is not null && textNode.GetValueKind() != JsonValueKind.String)
            throw new InvalidOperationException("Message text must be a string");
        var content = new List<PanelContentPart>();
        var texts = new List<string>();
        var count = 0;
        var bytes = 0;
        if (contentNode is JsonArray parts)
        {
            foreach (var part in parts)
            {
                if (part is not JsonObject value) throw new InvalidOperationException("Invalid panel content part");
                var type = value["type"] is JsonValue typeValue && typeValue.GetValueKind() == JsonValueKind.String
                    ? typeValue.GetValue<string>() : null;
                if (type == "text" && value["text"] is JsonValue textValue && textValue.GetValueKind() == JsonValueKind.String)
                {
                    var text = textValue.GetValue<string>().Trim();
                    if (text.Length > 0)
                    {
                        content.Add(new PanelContentPart { Type = "text", Text = text });
                        texts.Add(text);
                    }
                    continue;
                }
                if (type != "image"
                    || value["data"] is not JsonValue dataValue || dataValue.GetValueKind() != JsonValueKind.String
                    || value["mediaType"] is not JsonValue mediaValue || mediaValue.GetValueKind() != JsonValueKind.String
                    || !Extensions.ContainsKey(mediaValue.GetValue<string>()))
                    throw new InvalidOperationException("Panel images must be PNG, JPEG, WebP, or GIF");
                if (++count > PanelImageLimits.Count) throw new InvalidOperationException("A panel message supports at most 8 images");
                var mediaType = mediaValue.GetValue<string>();
                var rawData = dataValue.GetValue<string>();
                var prefix = DataUrl.Match(rawData);
                if (prefix.Success && prefix.Groups[1].Value != mediaType)
                    throw new InvalidOperationException("Panel image data URL media type does not match");
                var data = prefix.Success ? rawData[prefix.Length..] : rawData;
                if (data.Length == 0 || data.Length % 4 != 0 || !Base64Pattern.IsMatch(data))
                    throw new InvalidOperationException("Panel image data is not valid base64");
                var size = data.Length / 4 * 3 - (data.EndsWith("==") ? 2 : data.EndsWith("=") ? 1 : 0);
                if (size <= 0 || size > PanelImageLimits.ImageBytes)
                    throw new InvalidOperationException("Each panel image must be between 1 byte and 8 MiB");
                bytes += size;
                if (bytes > PanelImageLimits.MessageBytes)
                    throw new InvalidOperationException("Panel images exceed the 12 MiB message limit");
                byte[] decoded;
                try { decoded = Convert.FromBase64String(data); }
                catch (FormatException) { throw new InvalidOperationException("Panel image data is not valid base64"); }
                if (Convert.ToBase64String(decoded) != data)
                    throw new InvalidOperationException("Panel image data is not canonical base64");
                VerifyImageType(decoded, mediaType);
                string? name = null;
                if (value["name"] is JsonValue nameValue && nameValue.GetValueKind() == JsonValueKind.String)
                {
                    var cleaned = NameStrip.Replace(nameValue.GetValue<string>(), "").Trim();
                    if (cleaned.Length > 120) cleaned = cleaned[..120];
                    if (cleaned.Length > 0) name = cleaned;
                }
                content.Add(new PanelContentPart { Type = "image", MediaType = mediaType, Data = data, Name = name });
            }
        }
        var bodyText = textNode is JsonValue bodyTextValue && bodyTextValue.GetValueKind() == JsonValueKind.String
            && bodyTextValue.GetValue<string>().Trim().Length > 0
            ? bodyTextValue.GetValue<string>().Trim()
            : string.Join("\n", texts);
        if (bodyText.Length > 0 && !texts.Contains(bodyText))
            content.Insert(0, new PanelContentPart { Type = "text", Text = bodyText });
        if (bodyText.Length == 0 && count > 0)
            content.Insert(0, new PanelContentPart { Type = "text", Text = "[image]" });
        if (bodyText.Length == 0 && count == 0)
            throw new InvalidOperationException("Message text or image is required");
        return new PanelContentResult
        {
            Text = bodyText.Length > 0 ? bodyText : count > 0 ? "[image]" : "",
            Content = content,
        };
    }

    private static bool Ascii(byte[] data, int start, string expected)
    {
        if (start + expected.Length > data.Length) return false;
        for (var index = 0; index < expected.Length; index++)
            if (data[start + index] != (byte)expected[index]) return false;
        return true;
    }

    private static int ReadUInt32Be(byte[] data, int offset)
        => (data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3];

    private static int ReadUInt16Le(byte[] data, int offset) => data[offset] | (data[offset + 1] << 8);

    private static void VerifyImageType(byte[] data, string mediaType)
    {
        var signature = new byte[] { 137, 80, 78, 71, 13, 10, 26, 10 };
        var matches = mediaType switch
        {
            "image/png" => data.Length >= 33 && data.Take(8).SequenceEqual(signature) && Ascii(data, 12, "IHDR")
                && ReadUInt32Be(data, 16) > 0 && ReadUInt32Be(data, 20) > 0,
            "image/jpeg" => data.Length >= 4 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff,
            "image/gif" => data.Length >= 13 && (Ascii(data, 0, "GIF87a") || Ascii(data, 0, "GIF89a"))
                && ReadUInt16Le(data, 6) > 0 && ReadUInt16Le(data, 8) > 0,
            _ => data.Length >= 20 && Ascii(data, 0, "RIFF") && Ascii(data, 8, "WEBP"),
        };
        if (!matches) throw new InvalidOperationException("Panel image bytes do not match the declared media type");
    }

    public static async Task<List<PanelContentPart>> StorePanelContentAsync(string stateDir, IReadOnlyList<PanelContentPart> content,
        CancellationToken cancellationToken = default)
    {
        var directory = Path.GetFullPath(Path.Combine(stateDir, "panel-images"));
        if (content.Any(part => part.Type == "image"))
        {
            Directory.CreateDirectory(directory);
            if (!OperatingSystem.IsWindows())
                File.SetUnixFileMode(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
        var result = new List<PanelContentPart>();
        foreach (var part in content)
        {
            if (part.Type == "text")
            {
                result.Add(new PanelContentPart { Type = "text", Text = part.Text });
                continue;
            }
            var mediaType = part.MediaType ?? throw new InvalidOperationException("Panel image has no media type");
            if (!Extensions.TryGetValue(mediaType, out var extension)) throw new InvalidOperationException("Invalid panel image media type");
            var data = Convert.FromBase64String(part.Data ?? "");
            var id = Digest(data);
            var path = Path.Combine(directory, id + extension);
            try
            {
                await using var stream = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 4096, useAsync: true);
                if (!OperatingSystem.IsWindows())
                    File.SetUnixFileMode(path, UnixFileMode.UserRead | UnixFileMode.UserWrite);
                await stream.WriteAsync(data, cancellationToken).ConfigureAwait(false);
            }
            catch (IOException) when (File.Exists(path))
            {
                var existing = await File.ReadAllBytesAsync(path, cancellationToken).ConfigureAwait(false);
                if (Digest(existing) != id) throw new InvalidOperationException("Stored panel image failed its integrity check");
            }
            result.Add(new PanelContentPart
            {
                Type = "image",
                Image = new PanelImage
                {
                    Id = id,
                    Path = path,
                    MediaType = mediaType,
                    Bytes = data.Length,
                    Name = part.Name,
                },
            });
        }
        return result;
    }

    /// <summary>All filesystem reads are confined to our content-addressed image directory and verify the immutable bytes.</summary>
    public static async Task<byte[]> ReadPanelImageAsync(PanelImage image, CancellationToken signal = default)
    {
        signal.ThrowIfCancellationRequested();
        if (!IdPattern.IsMatch(image.Id) || !Extensions.ContainsKey(image.MediaType)
            || image.Bytes < 1 || image.Bytes > PanelImageLimits.ImageBytes)
            throw new InvalidOperationException("Invalid panel image reference");
        var expected = image.Id + Extensions[image.MediaType];
        var directory = Path.GetDirectoryName(image.Path) ?? "";
        if (!string.Equals(Path.Combine(directory, expected), image.Path, StringComparison.Ordinal)
            || !directory.EndsWith((OperatingSystem.IsWindows() ? "\\" : "/") + "panel-images", StringComparison.Ordinal))
            throw new InvalidOperationException("Invalid panel image path");
        var realFile = PosixPath.RealPath(image.Path);
        var realDirectory = PosixPath.RealPath(directory);
        if (!PosixPath.SameDirectory(Path.GetDirectoryName(realFile) ?? "", realDirectory))
            throw new InvalidOperationException("Panel image path escapes its storage directory");
        var data = await File.ReadAllBytesAsync(image.Path, signal).ConfigureAwait(false);
        if (data.Length != image.Bytes || Digest(data) != image.Id)
            throw new InvalidOperationException("Stored panel image failed its integrity check");
        return data;
    }

    public static async Task<List<PanelContentPart>> PanelWireContentAsync(IReadOnlyList<PanelContentPart> content,
        CancellationToken signal = default)
    {
        var result = new List<PanelContentPart>();
        foreach (var part in content)
        {
            if (part.Type == "image" && part.Image is not null)
            {
                var data = await ReadPanelImageAsync(part.Image, signal).ConfigureAwait(false);
                result.Add(new PanelContentPart
                {
                    Type = "image",
                    MediaType = part.Image.MediaType,
                    Data = Convert.ToBase64String(data),
                    Name = part.Image.Name,
                });
            }
            else if (part.Type == "text")
            {
                result.Add(new PanelContentPart { Type = "text", Text = part.Text });
            }
            else
            {
                result.Add(new PanelContentPart { Type = "image", MediaType = part.MediaType, Data = part.Data, Name = part.Name });
            }
        }
        return result;
    }

    /// <summary>Only panel-produced compact references travel across the existing Trigger boundary.</summary>
    public static List<PanelImage> ImagesOf(IReadOnlyList<Trigger> triggers)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        var result = new List<PanelImage>();
        foreach (var trigger in triggers)
        {
            if (trigger.Source != "panel") continue;
            if (trigger.Meta["images"] is not JsonArray images) continue;
            foreach (var item in images)
            {
                if (item is not JsonObject obj) continue;
                var id = obj["id"] is JsonValue idValue ? idValue.GetValue<string>() : "";
                if (!seen.Add(id)) continue;
                result.Add(new PanelImage
                {
                    Id = id,
                    Path = obj["path"] is JsonValue pathValue ? pathValue.GetValue<string>() : "",
                    MediaType = obj["mediaType"] is JsonValue mediaValue ? mediaValue.GetValue<string>() : "",
                    Bytes = obj["bytes"] is JsonValue bytesValue && bytesValue.TryGetValue<int>(out var bytes) ? bytes : 0,
                    Name = obj["name"] is JsonValue nameValue ? nameValue.GetValue<string>() : null,
                });
            }
        }
        return result;
    }
}
