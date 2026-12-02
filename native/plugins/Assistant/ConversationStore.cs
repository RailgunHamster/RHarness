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
    private readonly string teams = Path.Combine(stateDir, "bridge-teams.sqlite");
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
        if (allowed.Contains("teamwork") && File.Exists(teams)) rows.AddRange(ListTeams());
        return rows;
    }

    private SqliteConnection OpenTeams()
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = teams,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 3
        }.ToString());
        db.Open();
        return db;
    }
    private static SqliteCommand Query(SqliteConnection db, string sql, params (string, object)[] parameters)
    {
        var command = db.CreateCommand();
        command.CommandText = sql;
        foreach (var (name, value) in parameters) command.Parameters.AddWithValue(name, value);
        return command;
    }
    private string[] Owners() => store.Read(records => GroupMembers.Verify(records?.Get("device-group-packet"))
        .Select(m => m.S("deviceId")!).Where(id => id != records?.Get("device-group-identity").S("deviceId")).ToArray());
    private static bool Replicas(SqliteConnection db)
    {
        using var command = Query(db, "SELECT 1 FROM sqlite_master WHERE type='table' AND name='replica_teams'");
        return command.ExecuteScalar() != null;
    }
    private List<JsonObject> ListTeams()
    {
        using var db = OpenTeams();
        var results = new List<JsonObject>();
        var ids = new HashSet<string>();
        void Append(bool replica)
        {
            var sql = replica ? """
                SELECT id,state,(SELECT at FROM replica_events e WHERE e.team=t.id AND e.owner=t.owner ORDER BY seq DESC LIMIT 1),owner
                FROM replica_teams t WHERE owner IN (SELECT value FROM json_each($owners)) ORDER BY owner
                """ : """
                SELECT id,state,(SELECT at FROM events e WHERE e.team=t.id ORDER BY seq DESC LIMIT 1),''
                FROM teams t
                """;
            using var cmd = Query(db, sql);
            if (replica) cmd.Parameters.AddWithValue("$owners", JsonSerializer.Serialize(Owners()));
            using var reader = cmd.ExecuteReader();
            while (reader.Read())
            {
                var key = reader.GetString(0);
                if (!ids.Add(key)) key = reader.GetString(3) + ":" + key;
                var state = JsonNode.Parse(reader.GetString(1));
                results.Add(Summary("teamwork", key, state.S("title") ?? key, reader.IsDBNull(2) ? null : reader.GetString(2), state.S("root")));
            }
        }
        Append(false);
        if (Replicas(db)) Append(true);
        return results;
    }

    internal Transcript? Read(string source, string key, string? after, int limit, bool desc, string q)
    {
        if (source == "teamwork") return File.Exists(teams) ? ReadTeam(key, after, limit, desc, q) : null;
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
    private Transcript? ReadTeam(string key, string? after, int limit, bool desc, string q)
    {
        using var db = OpenTeams();
        using var local = Query(db, "SELECT state FROM teams WHERE id=$id", ("$id", key));
        var raw = local.ExecuteScalar() as string;
        var id = key;
        string? owner = null;
        if (raw == null)
        {
            if (!Replicas(db)) return null;
            var split = System.Text.RegularExpressions.Regex.Match(key, @"^([a-f0-9]{64}):(.+)$");
            id = split.Success ? split.Groups[2].Value : key;
            var allowed = Owners().Where(o => !split.Success || o == split.Groups[1].Value);
            using var remote = Query(db, "SELECT state,owner FROM replica_teams WHERE id=$id AND owner IN (SELECT value FROM json_each($owners)) ORDER BY owner LIMIT 1",
                ("$id", id), ("$owners", JsonSerializer.Serialize(allowed)));
            using var reader = remote.ExecuteReader();
            if (!reader.Read()) return null;
            raw = reader.GetString(0);
            owner = reader.GetString(1);
        }
        var state = JsonNode.Parse(raw)!;
        var table = owner == null ? "events" : "replica_events";
        string filter = owner == null ? "team=$id" : "team=$id AND owner=$owner";
        SqliteCommand Events(string sql)
        {
            var cmd = Query(db, sql, ("$id", id));
            if (owner != null) cmd.Parameters.AddWithValue("$owner", owner);
            return cmd;
        }
        using var latest = Events($"SELECT at FROM {table} WHERE {filter} ORDER BY seq DESC LIMIT 1");
        var summary = Summary("teamwork", key, state.S("title") ?? key, latest.ExecuteScalar() as string, state.S("root"));
        filter += " AND kind IN ('message','progress','preflight','assigned','amended','report','accept','accepted','rework','blocked','status','error')";
        long boundary = desc ? long.MaxValue : 0;
        if (after != null)
        {
            if (!long.TryParse(after, System.Globalization.NumberStyles.None, null, out boundary) || boundary > 9007199254740991) throw Stale();
            using var check = Events($"SELECT 1 FROM {table} WHERE {filter} AND seq=$cursor");
            check.Parameters.AddWithValue("$cursor", boundary);
            if (check.ExecuteScalar() == null) throw Stale();
        }
        var ordering = desc ? ("<", "DESC") : (">", "ASC");
        using var select = Events($"SELECT seq,at,role,kind,job,text FROM {table} WHERE {filter} AND seq {ordering.Item1} $cursor AND instr(lower(text),lower($query))>0 ORDER BY seq {ordering.Item2} LIMIT $limit");
        select.Parameters.AddWithValue("$cursor", boundary);
        select.Parameters.AddWithValue("$query", q);
        select.Parameters.AddWithValue("$limit", limit + 1);
        using var events = select.ExecuteReader();
        var rows = new List<JsonObject>();
        while (events.Read())
        {
            var actor = events.GetString(2);
            var m = Message(events.GetInt64(0).ToString(), events.GetString(1), actor is "user" or "system" ? actor : "assistant", actor, events.GetString(3), events.GetString(5));
            if (!events.IsDBNull(4) && events.GetString(4) is { Length: > 0 } job) m["jobId"] = job;
            rows.Add(m);
        }
        var jobs = new JsonArray();
        foreach (var item in Objects(state["jobs"]))
        {
            var job = new JsonObject();
            CopyFields(item, job, "id", "title", "stage", "repository");
            jobs.Add(job);
        }
        return new(summary, rows, jobs);
    }
}
