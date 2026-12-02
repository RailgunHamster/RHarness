using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Microsoft.Data.Sqlite;
using RHarness.PluginSdk;

internal static class EventWriter
{
    // Matches JSON.stringify([origin, source, key]), including non-ASCII producer names.
    private static string Quote(string value)
    {
        var buffer = new StringBuilder("\"");
        foreach (var c in value)
            buffer.Append(c switch
            {
                '"' => "\\\"",
                '\\' => "\\\\",
                '\n' => "\\n",
                '\r' => "\\r",
                '\t' => "\\t",
                '\b' => "\\b",
                '\f' => "\\f",
                < ' ' => $"\\u{(int)c:x4}",
                _ => c.ToString()
            });
        return buffer.Append('"').ToString();
    }

    private static string Text(JsonElement input, string name, int max)
    {
        if (input.ValueKind != JsonValueKind.Object || !input.TryGetProperty(name, out var prop) || prop.ValueKind != JsonValueKind.String)
            throw new InputError($"Missing {name}");
        var value = prop.GetString()!.Trim();
        if (value.Length < 1 || value.Length > max) throw new InputError($"Invalid {name}");
        return value;
    }
    private static SqliteConnection Open(string path, SqliteOpenMode mode)
    {
        var connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = mode,
            Pooling = false,
            DefaultTimeout = 3
        }.ToString());
        connection.Open();
        return connection;
    }
    private static string Timestamp(JsonElement input)
    {
        if (!input.TryGetProperty("at", out var property))
            return DateTime.UtcNow.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);
        var value = property.ValueKind == JsonValueKind.String ? property.GetString()! : "";
        var match = Regex.Match(value, @"\A(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?Z\z", RegexOptions.CultureInvariant);
        var seconds = match.Groups[2].Success ? match.Groups[2].Value : "00";
        if (!match.Success || !DateTime.TryParseExact(match.Groups[1].Value + ":" + seconds, "yyyy-MM-dd'T'HH:mm:ss",
                CultureInfo.InvariantCulture, DateTimeStyles.None, out _))
            throw new InputError("Expected an ISO UTC timestamp");
        return value;
    }

    public static JsonNode Publish(string state, JsonElement input)
    {
        var source = Text(input, "source", 180);
        var key = Text(input, "key", 180);
        var title = Text(input, "title", 200);
        var text = Text(input, "text", 6000);
        var severity = input.TryGetProperty("severity", out var level)
            ? (level.ValueKind == JsonValueKind.String ? level.GetString() : null)
            : "info";
        if (severity is not ("info" or "warning" or "critical" or "recovery")) throw new InputError("Invalid severity");
        var at = Timestamp(input);
        using var catalog = Open(Path.Combine(state, "orchestrator.sqlite"), SqliteOpenMode.ReadOnly);
        using var identity = catalog.CreateCommand();
        identity.CommandText = "SELECT json_extract(value,'$.deviceId') FROM kv WHERE key='device-group-identity'";
        var origin = identity.ExecuteScalar() as string ?? throw new InvalidOperationException("Node identity has not been initialized");
        var encoded = "[" + string.Join(",", new[] { origin, source, key }.Select(Quote)) + "]";
        var id = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(encoded)));
        var record = new JsonObject
        {
            ["id"] = id,
            ["origin"] = origin,
            ["source"] = source,
            ["key"] = key,
            ["title"] = title,
            ["text"] = text,
            ["severity"] = severity,
            ["at"] = at,
            ["kind"] = "event"
        };
        if (input.TryGetProperty("type", out _)) record["type"] = Text(input, "type", 180);
        if (input.TryGetProperty("data", out var data))
        {
            if (data.GetRawText().Length > 8192) throw new InputError("Event data too large");
            record["data"] = JsonNode.Parse(data.GetRawText());
        }
        using var db = Open(Path.Combine(state, "assistant-events.sqlite"), SqliteOpenMode.ReadWriteCreate);
        using var schema = db.CreateCommand();
        schema.CommandText = """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS events(id TEXT PRIMARY KEY,origin TEXT,at TEXT,data TEXT,delivery TEXT);
            CREATE INDEX IF NOT EXISTS event_date ON events(origin,at DESC);
            """;
        schema.ExecuteNonQuery();
        using var transaction = db.BeginTransaction();
        using var command = db.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "INSERT OR IGNORE INTO events(id,origin,at,data,delivery) VALUES($id,$origin,$at,$data,$delivery)";
        command.Parameters.AddWithValue("$id", id);
        command.Parameters.AddWithValue("$origin", origin);
        command.Parameters.AddWithValue("$at", at);
        command.Parameters.AddWithValue("$data", record.ToJsonString());
        command.Parameters.AddWithValue("$delivery", severity == "critical" ? "pending" : "none");
        command.ExecuteNonQuery();
        command.CommandText = "SELECT data FROM events WHERE id=$id";
        var saved = JsonNode.Parse((string)command.ExecuteScalar()!)!;
        transaction.Commit();
        return saved;
    }
}
