using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

internal sealed class DiscoveryInputs(string dir, NodeStore store)
{
    private readonly ConversationStore catalog = new(dir);
    internal List<SourceText> History { get; } = [];
    internal List<SourceText> Notes { get; } = [];
    internal List<SourceCounts> Coverage { get; } = [];
    internal int Unavailable { get; private set; }
    internal bool Limited { get; private set; }

    internal void Collect(JsonObject config, CancellationToken cancel)
    {
        if ((bool?)config["includePersonalAssistant"] != false)
        {
            DateTimeOffset.TryParse((string?)store.Get("claw-assistant-context-config")?["contextResetAt"], out var cutoff);
            var entries = ConversationProjection.Objects(store.Get("claw-assistant-messages"));
            foreach (var row in entries)
                if (row.S("sender") == "operator" && (bool?)row["bot"] != true && row.S("text") is { Length: > 0 } text &&
                    DateTimeOffset.TryParse(row.S("at"), out var at) && at >= cutoff)
                    History.Add(new(at, text));
        }
        foreach (var selected in config["sources"]!.AsArray().OfType<JsonObject>())
        {
            cancel.ThrowIfCancellationRequested();
            try
            {
                switch ((string?)selected["kind"])
                {
                    case "codex": History.AddRange(Codex((string)selected["id"]!, cancel)); break;
                    case "rharness": History.AddRange(Thread((string)selected["id"]!, cancel)); break;
                    case "file":
                        var format = (string?)selected["format"] ?? "messages";
                        if (format == "messages" && (string?)selected["provider"] == "cursor") format = "cursor";
                        var file = new FileInfo((string)selected["path"]!);
                        var ext = file.Extension.ToLowerInvariant();
                        if (ext is not (".json" or ".jsonl") && !(format == "dsh" && Regex.IsMatch(file.Name, @"\.jsonl\.zstd?$", RegexOptions.IgnoreCase)))
                            throw new InvalidDataException("Expected a transcript file");
                        History.AddRange(TranscriptSources.FileMessages(file, format, cancel));
                        break;
                }
            }
            catch (Exception e) when (Recoverable(e)) { Unavailable++; }
        }
        var seen = new HashSet<string>(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
        foreach (var platform in config["platforms"]!.AsArray().OfType<JsonObject>())
            Folder(JsonSerializer.SerializeToElement(platform), History, seen, cancel);
        if ((bool?)config["includeRharnessConversations"] == true) RecentThreads(cancel);
        foreach (var root in config["noteFolders"]!.AsArray())
            Folder(JsonSerializer.SerializeToElement(new { provider = "curated-notes", format = "notes", root = (string?)root }), Notes, seen, cancel);
    }

    private static bool Recoverable(Exception e) => e is not (OutOfMemoryException or OperationCanceledException);
    private void Folder(JsonElement source, List<SourceText> target, HashSet<string> seen, CancellationToken cancel)
    {
        var batch = TranscriptSources.Scan(source, cancel, seen);
        target.AddRange(batch.Texts);
        Coverage.Add(batch.Counts);
        Unavailable += batch.Counts.unavailable;
        Limited |= batch.Counts.limited;
    }

    private static IEnumerable<SourceText> Codex(string id, CancellationToken cancel)
    {
        var wanted = Regex.Replace(id, "^codex://threads/", "", RegexOptions.IgnoreCase);
        var files = new List<FileInfo>();
        var dirs = new Queue<DirectoryInfo>(TranscriptSources.Roots("codex").Select(p => new DirectoryInfo(p)).Where(d => d.Exists));
        for (int i = 0; dirs.Count > 0; i++)
        {
            if (i >= 4000) throw new IOException("Conversation inventory limit reached");
            cancel.ThrowIfCancellationRequested();
            var directory = dirs.Dequeue();
            if (directory.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
            foreach (var entry in directory.EnumerateFileSystemInfos())
            {
                if (entry.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                if (entry is DirectoryInfo sub && Regex.IsMatch(entry.Name, @"^\d{2,4}$")) dirs.Enqueue(sub);
                else if (entry is FileInfo f && Regex.IsMatch(f.Name, "^rollout-[^_]+-" + Regex.Escape(wanted) + @"(?:_[0-9a-f-]{36})?\.jsonl$", RegexOptions.IgnoreCase)) files.Add(f);
            }
        }
        if (files.Count == 0) throw new FileNotFoundException();
        return files.OrderBy(f => f.Name, StringComparer.Ordinal).TakeLast(32).SelectMany(f => TranscriptSources.FileMessages(f, "codex", cancel)).ToList();
    }

    private List<SourceText> Thread(string id, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        var parts = id.Split(':', 2);
        if (parts.Length != 2 || parts[0] is not ("session" or "panel" or "teamwork")) throw new InvalidDataException("Unknown conversation");
        var result = catalog.Read(parts[0], parts[1], null, 120, true, "") ?? throw new FileNotFoundException();
        var human = new List<SourceText>();
        foreach (var row in result.Messages)
        {
            if (row.S("role") != "user" || row.S("kind") != "message" || row.S("text") is not { Length: > 0 } text) continue;
            if (DateTimeOffset.TryParse(row.S("at"), out var at)) human.Add(new(at,text));
            if (human.Count == 40) break;
        }
        human.Reverse();
        return human;
    }

    private void RecentThreads(CancellationToken cancel)
    {
        try
        {
            var since = DateTimeOffset.UtcNow.AddDays(-30);
            var items = catalog.List(["panel","session","teamwork"], cancel)
                .Where(r => (bool?)r["unreadable"] != true && DateTimeOffset.TryParse(r.S("updatedAt"),out var at) && at >= since)
                .OrderByDescending(r => r.S("updatedAt"),StringComparer.Ordinal).Take(251).ToList();
            Limited |= items.Count > 250;
            foreach (var item in items.Take(250))
            {
                cancel.ThrowIfCancellationRequested();
                try { History.AddRange(Thread(item.S("id")!, cancel).TakeLast(4)); }
                catch (Exception e) when (Recoverable(e)) { Unavailable++; }
            }
        }
        catch (Exception e) when (Recoverable(e)) { Unavailable++; }
    }
}
