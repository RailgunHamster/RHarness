using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Web;
using Microsoft.Data.Sqlite;
using RHarness.PluginSdk;

internal sealed class Workspace(string path, bool canApprove)
{
    private const string Latest = """
        SELECT r.data FROM revisions r WHERE NOT EXISTS (
            SELECT 1 FROM revisions newer WHERE newer.id=r.id AND newer.revision>r.revision)
        """;

    private SqliteConnection Open(bool write)
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = write ? SqliteOpenMode.ReadWriteCreate : SqliteOpenMode.ReadOnly,
            DefaultTimeout = 3,
            Pooling = false
        }.ToString());
        db.Open();
        if (write)
        {
            using var schema = db.CreateCommand();
            schema.CommandText = """
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS revisions(id TEXT,revision INTEGER,owner TEXT,data TEXT,PRIMARY KEY(id,revision));
                CREATE INDEX IF NOT EXISTS by_owner ON revisions(owner,id,revision);
                """;
            schema.ExecuteNonQuery();
        }
        return db;
    }

    private static JsonObject? Get(SqliteConnection db, string id, int? version = null, SqliteTransaction? tx = null)
    {
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "SELECT data FROM revisions WHERE id=$id AND ($v IS NULL OR revision=$v) ORDER BY revision DESC LIMIT 1";
        cmd.Parameters.AddWithValue("$id", id);
        cmd.Parameters.AddWithValue("$v", (object?)version ?? DBNull.Value);
        return cmd.ExecuteScalar() is string json ? JsonNode.Parse(json)!.AsObject() : null;
    }

    private static List<JsonObject> List(SqliteConnection db, SqliteTransaction tx, string? state = null)
    {
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = Latest + (state == null ? "" : " AND json_extract(r.data,'$.state')=$state") +
            " ORDER BY json_extract(r.data,'$.at') DESC,r.id" + (state == null ? " LIMIT 150" : "");
        if (state != null) cmd.Parameters.AddWithValue("$state", state);
        using var rows = cmd.ExecuteReader();
        var items = new List<JsonObject>();
        while (rows.Read())
        {
            var item = JsonNode.Parse(rows.GetString(0))!.AsObject();
            if ((string?)item["tool"] is "todo_write" or "calendar_add")
            {
                try
                {
                    var parsed = JsonNode.Parse((string?)item["text"] ?? "") as JsonObject;
                    if (parsed?["summary"] is JsonValue s && s.TryGetValue<string>(out var summary) && summary.Trim().Length > 0)
                    {
                        var trimmed = summary.Trim();
                        item["subject"] = trimmed[..Math.Min(trimmed.Length, 200)];
                    }
                }
                catch (JsonException) { /* Old previews may be plain text. */ }
            }
            item.Remove("text");
            item.Remove("evidence");
            item.Remove("result");
            items.Add(item);
        }
        return items;
    }

    public object Read(string query)
    {
        var fields = HttpUtility.ParseQueryString(query);
        var id = fields.GetValues("id")?.FirstOrDefault();
        bool cards = fields["cards"] == "1";
        if (!File.Exists(path))
        {
            if (!string.IsNullOrEmpty(id)) throw new InputError("Unknown document revision", 404);
            if (cards) return new { items = Array.Empty<object>(), dismissed = Array.Empty<object>(), canApprove };
            return new { items = Array.Empty<object>() };
        }
        using var db = Open(false);
        using var tx = db.BeginTransaction(deferred: true);
        if (!string.IsNullOrEmpty(id))
        {
            int? revision = null;
            if (!string.IsNullOrEmpty(fields["revision"]))
            {
                if (!int.TryParse(fields["revision"], out var parsed)) throw new InputError("Unknown document revision", 404);
                revision = parsed;
            }
            return Get(db, id, revision, tx) ?? throw new InputError("Unknown document revision", 404);
        }
        var view = fields["view"];
        var items = List(db, tx, view is "pending" or "inbox" ? "review" : null);
        if (view == "inbox") items.AddRange(List(db, tx).Where(r => (string?)r["state"] != "review"));
        if (cards) return new { items, dismissed = List(db, tx, "dismissed"), canApprove };
        return new { items };
    }

    private static JsonObject Append(SqliteConnection db, SqliteTransaction tx, JsonObject item, int revision)
    {
        item["revision"] = revision + 1;
        item["at"] = DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "INSERT INTO revisions(id,revision,owner,data) VALUES($id,$v,$owner,$data)";
        cmd.Parameters.AddWithValue("$id", (string)item["id"]!);
        cmd.Parameters.AddWithValue("$v", revision + 1);
        cmd.Parameters.AddWithValue("$owner", (string)item["owner"]!);
        cmd.Parameters.AddWithValue("$data", item.ToJsonString());
        cmd.ExecuteNonQuery();
        tx.Commit();
        return item;
    }

    private static string Field(JsonElement body, string name)
    {
        if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty(name, out var p) || p.ValueKind != JsonValueKind.String)
            throw new InputError("Expected " + name);
        return p.GetString()!;
    }

    private static int Version(JsonElement body, string name)
    {
        if (!body.TryGetProperty(name, out var p) || p.ValueKind != JsonValueKind.Number || !p.TryGetInt32(out int v) || v < 0)
            throw new InputError("Invalid revision");
        return v;
    }

    public JsonObject Save(JsonElement body)
    {
        var title = Field(body, "title").Trim();
        var text = Field(body, "text");
        int version = Version(body, "base");
        var kind = body.TryGetProperty("kind", out _) ? Field(body, "kind") : "document";
        if (title.Length is < 1 or > 200 || text.Length > 240000 || kind is not ("document" or "report" or "meeting"))
            throw new InputError("Invalid workspace draft");
        var evidence = new JsonArray();
        if (body.TryGetProperty("evidence", out var values))
        {
            if (values.ValueKind != JsonValueKind.Array || values.GetArrayLength() > 24) throw new InputError("Invalid evidence");
            foreach (var entry in values.EnumerateArray())
            {
                if (entry.ValueKind != JsonValueKind.String || entry.GetString()!.Length > 1000) throw new InputError("Invalid evidence");
                evidence.Add(entry.GetString());
            }
        }
        bool existing = body.TryGetProperty("id", out _);
        var id = existing ? Field(body, "id") : Guid.NewGuid().ToString("D");
        if (!Guid.TryParseExact(id, "D", out _)) throw new InputError("Invalid document ID");
        using var db = Open(true);
        using var tx = db.BeginTransaction(deferred: false);
        var previous = existing ? Get(db, id, null, tx) ?? throw new InputError("Unknown document", 404) : null;
        if ((previous?["revision"]?.GetValue<int>() ?? 0) != version) throw new InputError("Reload the latest document revision", 409);
        if ((string?)previous?["kind"] == "action" || previous?["attachment"] != null) throw new InputError("Published files and action previews are immutable");
        return Append(db, tx, new JsonObject
        {
            ["id"] = id,
            ["base"] = version,
            ["owner"] = (string?)previous?["owner"] ?? "claw-assistant-main",
            ["title"] = title,
            ["kind"] = kind,
            ["state"] = "draft",
            ["text"] = text,
            ["evidence"] = evidence
        }, version);
    }

    public JsonObject Dismiss(JsonElement body) => Claim(body, false);

    public JsonObject Claim(JsonElement body, bool approve)
    {
        var id = Field(body, "id");
        var revision = Version(body, "revision");
        using var db = Open(true);
        using var tx = db.BeginTransaction(deferred: false);
        var item = Get(db, id, null, tx);
        if ((string?)item?["kind"] != "action") throw new InputError("Unknown action", 404);
        if ((int)item!["revision"]! != revision || (string?)item["state"] != "review")
            throw new InputError("Action was already reviewed", 409);
        item["state"] = approve ? "running" : "dismissed";
        return Append(db, tx, item, revision);
    }

    public JsonObject Finish(JsonElement body)
    {
        var id = Field(body,"id");
        var revision = Version(body,"revision");
        var outcome = Field(body,"state");
        if (outcome is not ("done" or "uncertain")) throw new InputError("Invalid action outcome");
        using var db = Open(true);
        using var tx = db.BeginTransaction(deferred:false);
        var item = Get(db,id,null,tx);
        if (item == null || (string?)item["kind"] != "action" || (string?)item["state"] != "running" ||
            (int?)item["revision"] != revision) throw new InputError("Action receipt has changed",409);
        item["state"] = outcome;
        if (body.Text("result") is string result) item["result"] = result[..Math.Min(6000,result.Length)];
        return Append(db,tx,item,revision);
    }
}
