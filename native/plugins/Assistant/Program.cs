using System.Net.Http.Json;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using RHarness.PluginSdk;

if (args is ["--console"])
{
    PluginHost.Run("operator.console", new Dictionary<string, Func<JsonElement, object>>
    {
        ["ui.home"] = _ => Asset("index.html"),
        ["ui.style"] = _ => Asset("runtime.css"),
        ["ui.script"] = _ => Asset("runtime.js")
    });
    return;
}

static string Asset(string name)
{
    using var stream = typeof(Program).Assembly.GetManifestResourceStream("UI." + name)
        ?? throw new InvalidOperationException("Missing console resource");
    using var reader = new StreamReader(stream);
    return reader.ReadToEnd();
}

var state = Environment.GetEnvironmentVariable("RHARNESS_STATE_DIR")
    ?? throw new InvalidOperationException("Missing node state directory");
var database = Path.Combine(state, "orchestrator.sqlite");
var handlers = new Dictionary<string, Func<JsonElement, object>>
{
    ["assistant.history"] = _ => History(database)
};
if (args.Length == 0)
{
    PluginHost.Run("assistant.chat", handlers);
    return;
}
if (args is not [var mode, var value] || mode is not ("--session-port" or "--notice-port") ||
    !ushort.TryParse(value, out var port) || port == 0)
    throw new ArgumentException("Expected a local session service port");
using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false })
{
    BaseAddress = new Uri($"http://127.0.0.1:{port}/orchestrator/standalone/"),
    Timeout = TimeSpan.FromSeconds(8),
    MaxResponseContentBufferSize = 1024 * 1024
};
http.DefaultRequestHeaders.Add("x-orchestrator-request", "1");
if (mode == "--notice-port")
{
    PluginHost.Run("assistant.notice-feed", new Dictionary<string, Func<JsonElement, object>>
    {
        ["notices.read"] = _ => Notices(database, http).GetAwaiter().GetResult()
    });
    return;
}
handlers["assistant.send"] = input => Send(database, http, input.GetProperty("body")).GetAwaiter().GetResult();
PluginHost.Run("assistant.chat", handlers);

static SqliteConnection Connect(string database)
{
    var db = new SqliteConnection(new SqliteConnectionStringBuilder
    {
        DataSource = database,
        Mode = SqliteOpenMode.ReadOnly,
        Pooling = false,
        DefaultTimeout = 2
    }.ToString());
    db.Open();
    return db;
}

static object History(string database)
{
    var messages = new List<object>();
    if (File.Exists(database))
    {
        using var db = Connect(database);
        using var command = db.CreateCommand();
        // Read just the text projection. Image bytes, file paths, and tool records stay in the original store.
        command.CommandText = """
            SELECT json_extract(m.value,'$.id'), json_extract(m.value,'$.at'), json_extract(m.value,'$.sender'),
                   coalesce(json_extract(m.value,'$.bot'),0), substr(json_extract(m.value,'$.text'),1,3000),
                   coalesce(length(json_extract(m.value,'$.text')),0)>3000
            FROM kv, json_each(kv.value) AS m WHERE kv.key='claw-assistant-messages'
            ORDER BY m.key DESC LIMIT 50
            """;
        using var reader = command.ExecuteReader();
        string? Field(int column) => reader.IsDBNull(column) ? null : reader.GetString(column);
        while (reader.Read())
            messages.Add(new
            {
                id = Field(0),
                at = Field(1),
                sender = Field(2),
                bot = reader.GetBoolean(3),
                text = Field(4),
                truncated = reader.GetBoolean(5)
            });
        messages.Reverse();
    }
    return new { messages };
}

static async Task VerifyNode(string database, HttpClient http, CancellationToken token)
{
    using var identity = await http.GetAsync("device-group", token);
    identity.EnsureSuccessStatusCode();
    var info = await identity.Content.ReadFromJsonAsync<JsonElement>();
    using (var db = Connect(database))
    using (var command = db.CreateCommand())
    {
        command.CommandText = "SELECT json_extract(value,'$.deviceId') FROM kv WHERE key='device-group-identity'";
        var expected = command.ExecuteScalar() as string;
        if (string.IsNullOrEmpty(expected) || expected != info.GetProperty("identity").GetProperty("deviceId").GetString())
            throw new InvalidOperationException("The session service and plugin use different node identities");
    }
}

static async Task<object> Notices(string database, HttpClient http)
{
    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(9));
    await VerifyNode(database, http, deadline.Token);
    using var reply = await http.GetAsync("personal-notices", deadline.Token);
    reply.EnsureSuccessStatusCode();
    return await reply.Content.ReadFromJsonAsync<JsonElement>(deadline.Token);
}

static async Task<object> Send(string database, HttpClient http, JsonElement body)
{
    if (body.ValueKind != JsonValueKind.Object || !body.TryGetProperty("text", out var property) ||
        property.ValueKind != JsonValueKind.String || string.IsNullOrWhiteSpace(property.GetString()))
        throw new InputError("Expected a text message");
    if (body.EnumerateObject().Any(p => p.Name != "text"))
        throw new InputError("This endpoint accepts only the text field");
    var text = property.GetString()!;
    using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(9));
    await VerifyNode(database, http, deadline.Token);
    // Submit once through the normal assistant session so the original role, tool grants and receipts apply.
    using var reply = await http.PostAsJsonAsync("assistant/messages", new { text }, deadline.Token);
    reply.EnsureSuccessStatusCode();
    return await reply.Content.ReadFromJsonAsync<JsonElement>();
}
