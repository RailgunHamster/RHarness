using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using RHarness.PluginSdk;
using ZstdSharp;

internal record SourceText(DateTimeOffset At, string Text);
internal record SourceCounts(string provider, int files, int messages, int unavailable, bool limited);
internal record SourceBatch(List<SourceText> Texts, SourceCounts Counts);

internal static class TranscriptSources
{
    private const int MiB = 1024 * 1024;
    private static readonly HashSet<string> Formats = ["messages", "codex", "dsh", "antigravity", "claude", "cursor", "notes"];
    private static readonly string Home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
    internal static JsonElement Field(this JsonElement obj, string name) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(name, out var v) ? v : default;
    internal static string? Str(this JsonElement obj) => obj.ValueKind == JsonValueKind.String ? obj.GetString() : null;
    internal static string? Text(this JsonElement obj, string name) => obj.Field(name).Str();
    private static IEnumerable<JsonElement> Parts(JsonElement item) =>
        item.ValueKind == JsonValueKind.Array ? item.EnumerateArray() : [];
    private static bool Marked(JsonElement v) => v.ValueKind is not (JsonValueKind.False or JsonValueKind.Undefined or JsonValueKind.Null);
    private static string Cut(string s, int n) => s.Length <= n ? s : s[..n];
    private static string? Tag(string? s, string tag)
    {
        if (s == null) return null;
        var start = s.IndexOf("<" + tag + ">", StringComparison.Ordinal);
        if (start < 0) return null;
        start += tag.Length + 2;
        var end = s.IndexOf("</" + tag + ">", start, StringComparison.Ordinal);
        return end < 0 ? null : s[start..end];
    }

    internal static DateTimeOffset? Timestamp(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Number && value.TryGetInt64(out var ms)
            && ms is >= -62135596800000 and <= 253402300799999) return DateTimeOffset.FromUnixTimeMilliseconds(ms);
        return DateTimeOffset.TryParse(value.Str(), CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal, out var date) ? date : null;
    }

    private static SourceText? Human(JsonElement row, string format, DateTimeOffset? modified)
    {
        var payload = row.Field("payload");
        var nested = row.Field("message");
        var data = row.Field("data");
        var at = Timestamp(row.Field("at")) ?? Timestamp(row.Field("timestamp"));
        JsonElement body = default;
        string? text = null;
        switch (format)
        {
            case "codex":
                if (row.Text("type") != "event_msg") return null;
                if (payload.Text("type") == "user_message") body = payload.Field("message");
                else if (payload.Text("type") == "item_completed" && payload.Field("item").Text("type") == "UserMessage")
                    body = payload.Field("item").Field("content");
                break;
            case "claude":
                if (row.Text("type") != "user" || nested.Text("role") != "user" || Marked(row.Field("isSidechain")) ||
                    Marked(row.Field("isMeta")) || row.Field("toolUseResult").ValueKind != JsonValueKind.Undefined) return null;
                body = nested.Field("content");
                break;
            case "dsh":
                if (row.Text("type") != "user/message" || (data.Field("source").ValueKind != JsonValueKind.Undefined &&
                    data.Field("source").Text("kind") != "user") || (data.Text("role") is { } role && role != "user")) return null;
                body = data.Field("content");
                at ??= Timestamp(row.Field("time"));
                break;
            case "antigravity":
                if (row.Text("type") == "USER_INPUT" && row.Text("source") == "USER_EXPLICIT")
                {
                    text = Tag(row.Text("content"), "USER_REQUEST");
                    at ??= Timestamp(row.Field("created_at"));
                }
                else if (row.Text("role") == "user" || row.Text("type") == "user_message")
                {
                    body = row.Field("content");
                    text = row.Text("text");
                    if (body.ValueKind == JsonValueKind.Undefined) body = nested.Field("content");
                }
                else if (nested.Text("role") == "user" && row.Text("type") == "message") body = nested.Field("content");
                at ??= Timestamp(nested.Field("timestamp"));
                break;
            case "cursor" when nested.Field("content").ValueKind != JsonValueKind.Undefined:
                if (row.Text("role") != "user" || (nested.Text("role") is { } nestedRole && nestedRole != "user")) return null;
                var parts = Parts(nested.Field("content")).ToList();
                if (parts.Any(p => p.Text("type") == "tool_result")) return null;
                text = string.Join('\n', parts.Where(p => p.Text("type") == "text")
                    .Select(p => Tag(p.Text("text"), "user_query")).OfType<string>());
                break;
            default:
                if (row.Text("role") != "user") return null;
                text = row.Text("text");
                body = row.Field("content");
                break;
        }
        var contents = Parts(body).ToList();
        if (contents.Any(p => p.Text("type") == "tool_result")) return null;
        text ??= body.Str() ?? string.Join('\n', contents.Where(p => p.Text("type") is "text" or "input_text")
            .Take(10).Select(p => Cut(p.Text("text") ?? "", 2000)));
        at ??= modified;
        return at.HasValue && !string.IsNullOrWhiteSpace(text) ? new(at.Value, Cut(text, 2000)) : null;
    }

    internal static bool Local(string path) => Path.IsPathFullyQualified(path) &&
        !path.StartsWith(@"\\") && !path.StartsWith("//") &&
        (!OperatingSystem.IsWindows() || (path.Length >= 3 && char.IsAsciiLetter(path[0]) && path[1] == ':' &&
            !path[2..].Contains(':') && !path[2..].StartsWith(@"\\") && !path[2..].StartsWith("//")));

    private static string Read(FileInfo file, string format, CancellationToken cancel)
    {
        var compressed = format == "dsh" && Regex.IsMatch(file.Name, @"\.jsonl\.zstd?$", RegexOptions.IgnoreCase);
        var limit = compressed ? 8 * MiB : format == "notes" ? MiB / 4 : 2 * MiB;
        if (!Local(file.FullName) || file.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new IOException("Expected a local file");
        using var source = new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var tail = source.Length > limit;
        if (tail)
        {
            if (compressed || format == "notes" || !file.Extension.Equals(".jsonl", StringComparison.OrdinalIgnoreCase))
                throw new IOException("Source exceeds the read limit");
            source.Position = source.Length - limit;
        }
        var length = (int)Math.Min(limit, source.Length - source.Position);
        var buffer = new byte[length];
        source.ReadExactly(buffer);
        cancel.ThrowIfCancellationRequested();
        if (compressed)
        {
            using var raw = new MemoryStream(buffer);
            using var decoder = new DecompressionStream(raw);
            using var decoded = new MemoryStream();
            var chunk = new byte[65536];
            int received;
            while ((received = decoder.Read(chunk)) > 0)
            {
                cancel.ThrowIfCancellationRequested();
                if (decoded.Length + received > 16 * MiB) throw new IOException("Expanded source exceeds the read limit");
                decoded.Write(chunk, 0, received);
            }
            return Encoding.UTF8.GetString(decoded.GetBuffer(), 0, (int)decoded.Length).TrimStart('\uFEFF');
        }
        var offset = tail ? Array.IndexOf(buffer, (byte)'\n') : -1;
        return tail && offset < 0 ? "" : Encoding.UTF8.GetString(buffer, offset + 1, buffer.Length - offset - 1).TrimStart('\uFEFF');
    }

    private static List<SourceText> Note(string raw, DateTimeOffset modified)
    {
        var front = Regex.Match(raw, @"\A---[ \t]*\r?\n(?<head>[\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)");
        var date = Regex.Match(front.Groups["head"].Value, """(?m)^updated_at:\s*["']?(\d{4}-\d{2}-\d{2})""");
        if (DateTimeOffset.TryParseExact(date.Groups[1].Value, "yyyy-MM-dd", CultureInfo.InvariantCulture,
            DateTimeStyles.AssumeUniversal, out var when)) modified = when;
        var topic = Regex.Match(front.Groups["head"].Value, """(?m)^topic:[ \t]*["']?([^\r\n]+?)["']?[ \t]*\r?$""");
        var lines = new List<string>();
        if (topic.Success) lines.Add(topic.Groups[1].Value);
        char fence = '\0';
        foreach (var line in raw[front.Length..].Split('\n'))
        {
            var trim = line.Trim();
            if (trim.StartsWith("~~~") || trim.StartsWith(new string((char)96, 3)))
            {
                if (fence == '\0') fence = trim[0]; else if (fence == trim[0]) fence = '\0';
                continue;
            }
            if (fence != '\0' || line.StartsWith("    ") || line.StartsWith('\t') || trim.StartsWith('>') ||
                trim.StartsWith("<!--") || trim.StartsWith("![")) continue;
            var plain = Regex.Replace(trim, @"!\[[^\]]*\]\([^)]*\)", "");
            plain = Regex.Replace(plain, @"\[([^\]]+)\]\([^)]*\)", "$1");
            plain = Regex.Replace(plain, @"^(?:#{1,6}\s+|[-*]\s+)", "").Trim();
            if (plain.Length >= 4) lines.Add(Cut(plain, 300));
            if (lines.Count >= 16) break;
        }
        return lines.Count == 0 ? [] : [new(modified, Cut(string.Join('\n', lines), 2200))];
    }

    internal static List<SourceText> FileMessages(FileInfo file, string format, CancellationToken cancel)
    {
        var text = Read(file, format, cancel);
        if (format == "notes") return Note(text, file.LastWriteTimeUtc);
        var results = new List<SourceText>();
        DateTimeOffset? fallback = format == "cursor" ? file.LastWriteTimeUtc : null;
        void Add(JsonElement element)
        {
            var value = Human(element, format, fallback);
            if (value == null) return;
            results.Add(value);
            fallback = null;
        }
        if (file.Extension.Equals(".json", StringComparison.OrdinalIgnoreCase))
        {
            using var json = JsonDocument.Parse(text);
            var rows = json.RootElement;
            if (rows.ValueKind == JsonValueKind.Object) rows = rows.Field(format == "dsh" ? "events" : "messages");
            foreach (var row in Parts(rows).TakeLast(6000).Reverse())
            {
                Add(row);
                if (results.Count == 40) break;
            }
        }
        else
        {
            var end = text.Length;
            for (var n = 0; end > 0 && n < 6000 && results.Count < 40; n++)
            {
                cancel.ThrowIfCancellationRequested();
                var start = text.LastIndexOf('\n', end - 1) + 1;
                if (start < end)
                    try { using var json = JsonDocument.Parse(text.AsMemory(start, end - start)); Add(json.RootElement); }
                    catch (JsonException) { /* Incomplete append or non-message line. */ }
                end = start - 1;
            }
        }
        results.Reverse();
        return results;
    }

    internal static (string Provider, string Format, string? Root) Platform(JsonElement input)
    {
        var provider = input.Text("provider") ?? "";
        if (input.Field("format").ValueKind is not (JsonValueKind.String or JsonValueKind.Undefined) ||
            input.Field("root").ValueKind is not (JsonValueKind.String or JsonValueKind.Undefined))
            throw new InputError("Invalid source format or directory");
        if (!Regex.IsMatch(provider, @"\A[a-zA-Z0-9_-]{1,32}\z")) throw new InputError("Invalid source provider");
        var name = provider.ToLowerInvariant();
        var format = input.Text("format") ?? (Formats.Contains(name) && name != "notes" ? name : "messages");
        var root = input.Text("root");
        if (!Formats.Contains(format) || root != null && (root.Length > 1024 || !Local(root))) throw new InputError("Invalid local source");
        return (provider, format, root);
    }

    internal static string[] Roots(string provider) => provider.ToLowerInvariant() switch
    {
        "codex" => new[] { "sessions", "archived_sessions" }.Select(p =>
            Path.Combine(Environment.GetEnvironmentVariable("CODEX_HOME") ?? Path.Combine(Home, ".codex"), p)).ToArray(),
        "dsh" => [Path.Combine(Home, ".dsh", "sessions")],
        "antigravity" => new[] { "antigravity", "antigravity-cli", "antigravity-ide" }.Select(p => Path.Combine(Home, ".gemini", p, "brain")).ToArray(),
        "cursor" => [Path.Combine(Home, ".cursor", "projects")],
        "claude" => [Path.Combine(Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR") ?? Path.Combine(Home, ".claude"), "projects")],
        _ => []
    };

    private static bool Matches(FileInfo file, string provider, string format, string? root)
    {
        var name = file.Name.ToLowerInvariant();
        if (format == "notes") return Regex.IsMatch(name, @"\.(md|markdown|txt)$") &&
            !Regex.IsMatch(name, @"^(agents|index)\.") && !(file.DirectoryName == root && name.StartsWith("readme."));
        if (root != null) return name.EndsWith(".json") || name.EndsWith(".jsonl") ||
            format == "dsh" && Regex.IsMatch(name, @"\.jsonl\.zstd?$");
        var path = file.FullName.Replace('\\', '/');
        return provider.ToLowerInvariant() switch
        {
            "codex" => name.StartsWith("rollout-") && name.EndsWith(".jsonl"),
            "claude" => name.EndsWith(".jsonl") && Guid.TryParseExact(Path.GetFileNameWithoutExtension(name), "D", out _),
            "dsh" => Regex.IsMatch(name, @"^session(?:\.v\d+)?\.jsonl(?:\.zstd?)?$"),
            "antigravity" => path.Contains("/.system_generated/logs/") && name is "transcript.jsonl" or "transcript_full.jsonl",
            "cursor" => path.Contains("/agent-transcripts/") && name.EndsWith(".jsonl"),
            _ => false
        };
    }

    internal static SourceBatch Scan(JsonElement input, CancellationToken cancel, HashSet<string>? seen = null)
    {
        var (provider, format, root) = Platform(input);
        var files = new List<FileInfo>();
        var texts = new List<SourceText>();
        int read = 0, unavailable = 0, visited = 0;
        bool limited = false, found = false;
        try
        {
            foreach (var path in root == null ? Roots(provider) : [root])
            {
                if (!Local(path) || !Directory.Exists(path)) continue;
                var dirs = new Stack<(DirectoryInfo, int)>();
                dirs.Push((new DirectoryInfo(path), 0));
                while (dirs.TryPop(out var current))
                {
                    cancel.ThrowIfCancellationRequested();
                    var (directory, depth) = current;
                    if (directory.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                    found = true;
                    if (++visited > 6000) { limited = true; break; }
                    try
                    {
                        foreach (var item in directory.EnumerateFileSystemInfos())
                        {
                            cancel.ThrowIfCancellationRequested();
                            if (item.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                            if (item is DirectoryInfo sub && depth < 8 && sub.Name is not (".git" or "node_modules" or "subagents"))
                            {
                                if (format == "notes" && (sub.Name.StartsWith('.') || sub.Name.StartsWith('_') || sub.Name == "assets")) continue;
                                if (root == null && format == "antigravity" && depth > 0 &&
                                    !(depth == 1 && sub.Name == ".system_generated" || depth == 2 && sub.Name == "logs")) continue;
                                dirs.Push((sub, depth + 1));
                            }
                            if (item is FileInfo f && Matches(f, provider, format, root) &&
                                (format == "notes" ? f.Length <= MiB / 4 : f.LastWriteTimeUtc >= DateTime.UtcNow.AddDays(-30))) files.Add(f);
                        }
                    }
                    catch (Exception e) when (e is IOException or UnauthorizedAccessException) { unavailable++; }
                }
            }
            if (!found) unavailable++;
            int cap = format == "notes" ? 100 : 250;
            limited |= files.Count > cap;
            foreach (var f in files.OrderByDescending(f => f.LastWriteTimeUtc).Take(cap))
            {
                cancel.ThrowIfCancellationRequested();
                if (seen != null && !seen.Add(format + "\n" + f.FullName)) continue;
                try { texts.AddRange(FileMessages(f, format, cancel).TakeLast(4)); read++; }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or ZstdException or InvalidDataException) { unavailable++; }
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { limited = true; }
        return new(texts, new(provider, read, texts.Count, unavailable, limited));
    }
}
