using Microsoft.Data.Sqlite;
using RHarness.PluginSdk;
using System.Text.Json;
using System.Text.Json.Nodes;

var state = Environment.GetEnvironmentVariable("RHARNESS_STATE_DIR")
    ?? throw new InvalidOperationException("Missing node state directory");
var path = Path.Combine(state, "assistant-events.sqlite");
if (args is ["--publish"])
{
    PluginHost.Run("assistant.event-ingress", new Dictionary<string, Func<JsonElement, object>>
    {
        ["events.publish"] = input => EventWriter.Publish(state, input.GetProperty("body"))
    });
    return;
}
PluginHost.Run("assistant.events", new Dictionary<string, Func<JsonElement, object>>
{
    ["events.recent"] = _ => new { items = ReadEvents(path) }
});

static List<JsonNode?> ReadEvents(string file)
{
    var rows = new List<JsonNode?>();
    if (!File.Exists(file)) return rows;
    var connectionString = new SqliteConnectionStringBuilder { DataSource = file, Mode = SqliteOpenMode.ReadOnly, DefaultTimeout = 2, Pooling = false };
    using var db = new SqliteConnection(connectionString.ToString());
    db.Open();
    using var query = db.CreateCommand();
    query.CommandText = "SELECT data FROM events ORDER BY at DESC, id LIMIT 50";
    using var reader = query.ExecuteReader();
    while (reader.Read()) rows.Add(JsonNode.Parse(reader.GetString(0)));
    return rows;
}
