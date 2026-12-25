using Microsoft.Data.Sqlite;
using RHarness.PluginSdk;
using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using static ConversationProjection;

internal sealed record Transcript(JsonObject Summary, List<JsonObject> Messages, JsonArray? Jobs = null);

internal sealed class ConversationStore(string stateDir)
{
    private readonly NodeStore store = new(stateDir);
    private readonly string sessions = Path.Combine(stateDir, "sessions");
    private readonly Dictionary<string, (long Size, DateTime Write, JsonObject Summary)> archived = new();
    private static bool ValidSession(string id) => id.Length > 0 && id != "claw-assistant-main" && !id.StartsWith("btw-", StringComparison.Ordinal);
    private static JsonObject Panel(string key, JsonArray entries)
    {
        var text = Objects(entries).FirstOrDefault(m => (bool?)m["bot"] != true && m.S("text") is { Length: > 0 })?.S("text")?.Split('\n')[0];
        return Summary("panel", key, string.IsNullOrEmpty(text) ? key : text[..Math.Min(80, text.Length)], LastAt(entries));
    }

    private static JsonObject? LoadSession(FileInfo file, string id)
    {
        if (!file.Exists || file.Attributes.HasFlag(FileAttributes.ReparsePoint)) return null;
        using var stream = new FileStream(file.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        var record = JsonNode.Parse(stream) as JsonObject;
        return record.S("id") == id && record?["events"] is JsonArray ? record : null;
    }

    internal List<JsonObject> List(HashSet<string> allowed, CancellationToken cancel = default)
    {
        var rows = new List<JsonObject>();
        store.Read(records =>
        {
            if (allowed.Contains("assistant")) rows.Add(Summary("assistant", "main", "个人助理", LastAt(records?.Get("claw-assistant-messages"))));
            if (allowed.Contains("panel"))
            {
                const string prefix = "panel-messages:";
                foreach (var key in (records?.Keys(prefix) ?? []).Append(prefix + "main").Distinct())
                    rows.Add(Panel(key[prefix.Length..], records?.Get(key) as JsonArray ?? []));
            }
            return true;
        });
        if (allowed.Contains("session") && Directory.Exists(sessions))
        {
            var existing = new HashSet<string>();
            foreach (var file in new DirectoryInfo(sessions).EnumerateFiles("*.json"))
            {
                cancel.ThrowIfCancellationRequested();
                if (file.Attributes.HasFlag(FileAttributes.ReparsePoint)) continue;
                var id = Uri.UnescapeDataString(Path.GetFileNameWithoutExtension(file.Name));
                if (!ValidSession(id) || file.Name != Encode(id) + ".json") continue;
                existing.Add(id);
                try
                {
                    var stamp = file.LastWriteTimeUtc;
                    var size = file.Length;
                    if (archived.TryGetValue(id, out var cache) && cache.Size == size && cache.Write == stamp) rows.Add(cache.Summary);
                    else if (LoadSession(file, id) is { } session)
                    {
                        var summary = Summary("session", id, SessionTitle(session), LastAt(session["events"]), session.S("cwd"));
                        archived[id] = (size, stamp, summary);
                        rows.Add(summary);
                    }
                }
                catch (FileNotFoundException) { }
                catch (JsonException)
                {
                    var bad = Summary("session", id, id, file.LastWriteTimeUtc.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"));
                    bad["unreadable"] = true;
                    rows.Add(bad);
                }
            }
            foreach (var key in archived.Keys.Where(key => !existing.Contains(key)).ToArray()) archived.Remove(key);
        }
        return rows;
    }

    private static SqliteCommand Query(SqliteConnection db, string sql, params (string, object)[] parameters)
    {
        var command = db.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value);
        return command;
    }

    internal Transcript? Read(string source, string key, string? after, int limit, bool desc, string q)
    {
        JsonObject summary;
        List<JsonObject> rows;
        if (source == "session")
        {
            if (!ValidSession(key)) return null;
            JsonObject? session;
            try { session = LoadSession(new FileInfo(Path.Combine(sessions, Encode(key) + ".json")), key); }
            catch (JsonException) { throw new InputError("Saved session is unreadable", 422); }
            if (session == null) return null;
            var events = session["events"]!.AsArray();
            summary = Summary(source, key, SessionTitle(session), LastAt(events), session.S("cwd"));
            rows = Session(events);
        }
        else
        {
            if (source == "assistant" && key != "main") return null;
            var raw = store.Get(source == "panel" ? "panel-messages:" + key : "claw-assistant-messages") as JsonArray;
            if (raw == null && key != "main") return null;
            raw ??= [];
            summary = source == "panel" ? Panel(key, raw) : Summary(source, key, "个人助理", LastAt(raw));
            rows = Objects(raw).Select(Chat).ToList();
        }
        if (desc) rows.Reverse();
        var offset = after == null ? 0 : rows.FindIndex(m => m.S("id") == after) + 1;
        if (after != null && offset == 0) throw Stale();
        var selected = rows.Skip(offset).Where(m => (m.S("text") ?? "").Contains(q, StringComparison.OrdinalIgnoreCase)).Take(limit + 1).ToList();
        if (source == "panel") LinkTickets(selected);
        return new(summary, selected);
    }

    private void LinkTickets(List<JsonObject> rows)
    {
        if (rows.Count == 0) return;
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = Path.Combine(stateDir, "orchestrator.sqlite"),
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false
        }.ToString());
        db.Open();
        using var tables = Query(db, "SELECT count(*) FROM sqlite_master WHERE type='table' AND name IN ('disposition','decision')");
        if (Convert.ToInt32(tables.ExecuteScalar()) != 2) return;
        foreach (var m in rows.Where(m => m.S("role") == "user"))
        {
            var encoded = JsonSerializer.Serialize(new[] { "panel", m.S("id") }, new JsonSerializerOptions { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping });
            var id = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(encoded)))[..32];
            using var cmd = Query(db, "SELECT value FROM disposition WHERE id=$id", ("$id", id));
            if (cmd.ExecuteScalar() is not string raw) continue;
            var receipt = JsonNode.Parse(raw);
            var tickets = new List<string>();
            if (receipt.S("decisionId") is string decision)
            {
                using var d = Query(db, "SELECT json_extract(value,'$.ticketId') FROM decision WHERE id=$id", ("$id", decision));
                if (d.ExecuteScalar() is string ticket) tickets.Add(ticket);
            }
            tickets.AddRange((receipt?["fanout"] as JsonArray ?? []).Select(x => x!.GetValue<string>()));
            if (tickets.Count > 0) m["related"] = JsonSerializer.SerializeToNode(tickets.Distinct().Select(t => Link("session:worker-" + t)));
        }
    }
    private static InputError Stale() => new("Cursor is no longer present. Restart with the first page.", 409);
}
