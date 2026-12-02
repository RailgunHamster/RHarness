using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;

internal sealed class DiscoveryInputs(string dir, NodeStore store)
{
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
            History.AddRange(Stored("claw-assistant-messages", true).Where(m => m.At >= cutoff));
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

    private IEnumerable<SourceText> Stored(string key, bool assistant = false)
    {
        var records = store.Get(key) as JsonArray;
        if (records == null && !assistant && key != "panel-messages:main") throw new FileNotFoundException();
        foreach (var row in (records ?? []).OfType<JsonObject>())
        {
            var sender = (string?)row["sender"];
            if ((bool?)row["bot"] == true || sender == "claw-assistant" || assistant && sender != "operator") continue;
            if (DateTimeOffset.TryParse((string?)row["at"], out var at) && (string?)row["text"] is string text && text.Trim().Length > 0)
                yield return new(at, text);
        }
    }

    private List<SourceText> Thread(string id, CancellationToken cancel)
    {
        var parts = id.Split(':', 2);
        if (parts.Length != 2) throw new InvalidDataException("Unknown conversation");
        var key = parts[1];
        if (parts[0] == "panel") return Stored("panel-messages:" + key).TakeLast(40).ToList();
        if (parts[0] == "teamwork") return Team(key);
        if (parts[0] != "session" || key is "claw-assistant-main" or "" || key.StartsWith("btw-")) throw new InvalidDataException("Unknown session");
        var file = new FileInfo(Path.Combine(dir, "sessions", Uri.EscapeDataString(key) + ".json"));
        if (file.Attributes.HasFlag(FileAttributes.ReparsePoint) || file.Length > 32 * 1024 * 1024) throw new IOException("Unreadable session");
        using var stream = file.OpenRead();
        using var doc = JsonDocument.Parse(stream);
        if (doc.RootElement.Text("id") != key) throw new InvalidDataException("Mismatched session");
        var rows = new List<SourceText>();
        foreach (var e in doc.RootElement.GetProperty("events").EnumerateArray())
        {
            cancel.ThrowIfCancellationRequested();
            if (e.Text("type") != "user/message" || e.Field("data").Field("content") is not { ValueKind: JsonValueKind.Array } contents) continue;
            var text = string.Join('\n', contents.EnumerateArray().Where(c => c.Text("type") == "text").Select(c => c.Text("text")));
            if (text.Trim().Length > 0 && TranscriptSources.Timestamp(e.Field("at")) is { } at) rows.Add(new(at, text));
        }
        return rows.TakeLast(40).ToList();
    }

    private SqliteConnection Teams()
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(dir, "bridge-teams.sqlite"), Mode = SqliteOpenMode.ReadOnly, Pooling = false, DefaultTimeout = 2 }.ToString());
        db.Open();
        return db;
    }
    private string[]? owners;
    private string[] Owners() => owners ??= GroupMembers.Verify(store.Get("device-group-packet"))
        .Select(m => (string)m["deviceId"]!).Where(id => id != (string?)store.Get("device-group-identity")?["deviceId"]).ToArray();
    private static bool HasReplicas(SqliteConnection db)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='replica_teams'";
        return cmd.ExecuteScalar() != null;
    }
    private List<SourceText> Team(string key)
    {
        using var db = Teams();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT 1 FROM teams WHERE id=$id";
        cmd.Parameters.AddWithValue("$id", key);
        if (cmd.ExecuteScalar() != null)
            cmd.CommandText = "SELECT at,text FROM events WHERE team=$id AND kind='message' AND role='user' ORDER BY seq DESC LIMIT 40";
        else
        {
            if (!HasReplicas(db)) throw new FileNotFoundException();
            var scoped = Regex.Match(key, @"^([a-f0-9]{64}):(.+)$");
            var allowed = Owners().Where(o => !scoped.Success || o == scoped.Groups[1].Value);
            cmd.Parameters["$id"].Value = scoped.Success ? scoped.Groups[2].Value : key;
            cmd.Parameters.AddWithValue("$allowed", JsonSerializer.Serialize(allowed));
            cmd.CommandText = "SELECT owner FROM replica_teams WHERE id=$id AND owner IN (SELECT value FROM json_each($allowed)) ORDER BY owner LIMIT 1";
            var owner = cmd.ExecuteScalar() as string ?? throw new FileNotFoundException();
            cmd.Parameters.AddWithValue("$owner", owner);
            cmd.CommandText = "SELECT at,text FROM replica_events WHERE team=$id AND owner=$owner AND kind='message' AND role='user' ORDER BY seq DESC LIMIT 40";
        }
        using var rows = cmd.ExecuteReader();
        var items = new List<SourceText>();
        while (rows.Read()) if (DateTimeOffset.TryParse(rows.GetString(0), out var at)) items.Add(new(at, rows.GetString(1)));
        items.Reverse(); return items;
    }

    private void RecentThreads(CancellationToken cancel)
    {
        var candidates = new List<(string Key, DateTimeOffset At)>();
        try
        {
            foreach (var key in store.Read(r => r?.Keys("panel-messages:") ?? []))
            {
                var rows = store.Get(key) as JsonArray;
                if (rows?.LastOrDefault() is { } last && DateTimeOffset.TryParse((string?)last["at"], out var at))
                    candidates.Add(("panel:" + key["panel-messages:".Length..], at));
            }
            var sessions = new DirectoryInfo(Path.Combine(dir, "sessions"));
            if (sessions.Exists && !sessions.Attributes.HasFlag(FileAttributes.ReparsePoint))
                foreach (var file in sessions.EnumerateFiles("*.json"))
                {
                    cancel.ThrowIfCancellationRequested();
                    var id = Uri.UnescapeDataString(Path.GetFileNameWithoutExtension(file.Name));
                    if (id != "claw-assistant-main" && !id.StartsWith("btw-") && file.Name == Uri.EscapeDataString(id) + ".json") candidates.Add(("session:" + id, file.LastWriteTimeUtc));
                }
            if (File.Exists(Path.Combine(dir, "bridge-teams.sqlite")))
            {
                using var db = Teams();
                using var cmd = db.CreateCommand();
                cmd.CommandText = "SELECT team,max(at) FROM events GROUP BY team";
                using (var rows = cmd.ExecuteReader()) while (rows.Read())
                    if (DateTimeOffset.TryParse(rows.GetString(1), out var at)) candidates.Add(("teamwork:" + rows.GetString(0), at));
                if (HasReplicas(db))
                {
                    cmd.Parameters.AddWithValue("$owners", JsonSerializer.Serialize(Owners()));
                    cmd.CommandText = "SELECT owner,team,max(at) FROM replica_events WHERE owner IN (SELECT value FROM json_each($owners)) GROUP BY owner,team";
                    using var rows = cmd.ExecuteReader();
                    while (rows.Read()) if (DateTimeOffset.TryParse(rows.GetString(2), out var at)) candidates.Add(("teamwork:" + rows.GetString(0) + ":" + rows.GetString(1), at));
                }
            }
        }
        catch (Exception e) when (Recoverable(e)) { Unavailable++; }
        var recent = candidates.Where(c => c.At >= DateTimeOffset.UtcNow.AddDays(-30)).OrderByDescending(c => c.At).Take(251).ToList();
        Limited |= recent.Count > 250;
        foreach (var item in recent.Take(250))
        {
            cancel.ThrowIfCancellationRequested();
            try { History.AddRange(Thread(item.Key, cancel).TakeLast(4)); }
            catch (Exception e) when (Recoverable(e)) { Unavailable++; }
        }
    }
}
