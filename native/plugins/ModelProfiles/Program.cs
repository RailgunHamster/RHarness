using Microsoft.Data.Sqlite;
using RHarness.PluginSdk;
using System.Text.Json;
using System.Text.Json.Nodes;

var state = Environment.GetEnvironmentVariable("RHARNESS_STATE_DIR")
    ?? throw new InvalidOperationException("Missing node state directory");
var path = Path.Combine(state, "orchestrator.sqlite");
PluginHost.Run("models.profiles", new Dictionary<string, Func<JsonElement, object>>
{
    ["models.configured"] = _ => ReadProfiles(path),
    ["models.active"] = _ =>
    {
        var at = DateTimeOffset.Now;
        var store = new NodeStore(state);
        return new[] { "assistant", "eval", "executor" }.ToDictionary(role => role, role => ModelSchedule.Active(store, role, at));
    }
});

static object ReadProfiles(string path)
{
    var models = new List<object>();
    string? active = null;
    void Add(JsonNode? selection, string role, string? profile, string? slot)
    {
        if (selection is not JsonObject obj) return;
        var provider = (string?)obj["provider"];
        var model = (string?)obj["model"];
        if (string.IsNullOrWhiteSpace(provider) || string.IsNullOrWhiteSpace(model)) return;
        models.Add(new { role, profile, slot, provider, model, reasoningEffort = (string?)obj["reasoningEffort"] });
    }
    if (File.Exists(path))
    {
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = path,
            Mode = SqliteOpenMode.ReadOnly,
            Pooling = false,
            DefaultTimeout = 2
        }.ToString());
        db.Open();
        using var transaction = db.BeginTransaction(deferred: true);
        JsonNode? Value(string key)
        {
            using var command = db.CreateCommand();
            command.Transaction = transaction;
            command.CommandText = "SELECT value FROM kv WHERE key=$key";
            command.Parameters.AddWithValue("$key", key);
            return command.ExecuteScalar() is string raw ? JsonNode.Parse(raw) : null;
        }
        var revision = Value("settings-revision");
        var settings = revision is null ? null : Value("settings-version:" + revision)?["settings"];
        foreach (var role in new[] { "eval", "executor" }) Add(settings?[role]?["model"], role, null, null);
        var config = Value("model-profiles-config");
        active = (string?)config?["activeProfileId"];
        foreach (var profile in config?["profiles"]?.AsArray() ?? [])
        {
            if (profile is null) continue;
            foreach (var role in new[] { "assistant", "eval", "executor" })
            {
                var schedule = profile[role];
                var id = (string?)profile["id"];
                Add(schedule?["defaultModel"] ?? profile[role + "Model"], role, id, null);
                foreach (var slot in schedule?["timeSlots"]?.AsArray() ?? [])
                    Add(slot?["model"], role, id, (string?)slot?["id"]);
            }
        }
    }
    return new { activeProfileId = active, selections = models };
}
