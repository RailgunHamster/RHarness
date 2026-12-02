using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Web;
using Microsoft.Data.Sqlite;
using RHarness.PluginSdk;

internal sealed class Discovery(string stateDir, HttpClient? processor, Func<CancellationToken, Task> verifyNode)
{
    private static readonly JsonDocumentOptions Options = new() { MaxDepth = 24 };
    private const string StateKey = "proactive-discovery-state-v2";

    public Dictionary<string, Func<JsonElement, object>> Methods() => new()
    {
        ["discovery.status"] = _ => processor == null ? Snapshot() : Forward("discovery"),
        ["discovery.settings"] = _ => processor == null ? Settings() : Forward("discovery/config"),
        ["discovery.configure"] = input => Forward("discovery/config", input.GetProperty("body")),
        ["discovery.inspect"] = input => Forward("discovery/inspect", input.GetProperty("body")),
        ["discovery.run"] = _ => Forward("discovery/run", new JsonObject()),
        ["directories.browse"] = input => Browse(input.GetProperty("query").GetString() ?? "")
    };

    private object Forward(string route, object? body = null)
    {
        if (processor == null) throw new InputError("Connect the discovery processor on this node to change settings or start a search", 409);
        return Request().GetAwaiter().GetResult();

        async Task<object> Request()
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(9));
            await verifyNode(timeout.Token);
            using var result = body == null
                ? await processor.GetAsync(route, timeout.Token)
                : await processor.PostAsJsonAsync(route, body, timeout.Token);
            if ((int)result.StatusCode is 400 or 403 or 404 or 409)
            {
                var error = await result.Content.ReadFromJsonAsync<JsonObject>(timeout.Token);
                throw new InputError((string?)error?["error"] ?? "Discovery request failed", (int)result.StatusCode);
            }
            result.EnsureSuccessStatusCode();
            return await result.Content.ReadFromJsonAsync<JsonElement>(timeout.Token);
        }
    }

    private JsonObject Sources()
    {
        JsonObject sources = new();
        var file = new FileInfo(Path.Combine(stateDir, "discovery-sources.json"));
        if (file.Exists)
        {
            if (file.Length > 64 * 1024) throw new InvalidDataException("Invalid source settings");
            using var stream = file.OpenRead();
            sources = JsonNode.Parse(stream, documentOptions: Options)?.AsObject() ?? throw new InvalidDataException("Invalid source settings");
        }
        sources["includePersonalAssistant"] ??= true;
        sources["includeRharnessConversations"] ??= false;
        sources["noteFolders"] ??= new JsonArray();
        sources["platforms"] ??= new JsonArray();
        sources["sources"] ??= new JsonArray();
        return sources;
    }

    private object Settings()
    {
        var sources = Sources();
        return new { sources, enabled = false, notify = false, processorAvailable = false };
    }

    private JsonObject Snapshot()
    {
        JsonObject saved = new();
        var database = Path.Combine(stateDir, "orchestrator.sqlite");
        if (File.Exists(database))
        {
            using var db = new SqliteConnection(new SqliteConnectionStringBuilder
            {
                DataSource = database, Mode = SqliteOpenMode.ReadOnly, Pooling = false, DefaultTimeout = 3
            }.ToString());
            db.Open();
            using var command = db.CreateCommand();
            command.CommandText = "SELECT value FROM kv WHERE key=$key";
            command.Parameters.AddWithValue("$key", StateKey);
            if (command.ExecuteScalar() is string json)
                saved = JsonNode.Parse(json, documentOptions: Options)?.AsObject() ?? new();
        }
        saved.Remove("seen");
        saved["candidates"] ??= new JsonArray();
        saved["processorAvailable"] = false;
        saved["running"] = false;
        saved["enabled"] = false;
        saved["notify"] = false;
        return saved;
    }

    private object Browse(string query)
    {
        var args = HttpUtility.ParseQueryString(query);
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (args["locations"] == "1")
        {
            var roots = DriveInfo.GetDrives().Where(d => d.DriveType is DriveType.Fixed or DriveType.Removable && d.IsReady)
                .Select(d => d.RootDirectory.FullName).Prepend(home).Distinct().Where(Directory.Exists);
            return new { path = (string?)null, parent = (string?)null, folders = roots.Select(path => new { name = path, path }).ToArray() };
        }
        var requested = args["path"] ?? home;
        if (!Path.IsPathFullyQualified(requested) || requested.StartsWith(@"\\") || requested.StartsWith("//") ||
            (OperatingSystem.IsWindows() && requested.Skip(2).Contains(':')))
            throw new InputError("Choose an absolute local directory");
        try
        {
            var directory = new DirectoryInfo(Path.GetFullPath(requested));
            if (!directory.Exists) throw new InputError("Directory does not exist", 404);
            for (var part = directory; part != null; part = part.Parent)
                if ((part.Attributes & FileAttributes.ReparsePoint) != 0) throw new InputError("Choose the target directory directly");
            var folders = directory.EnumerateDirectories().Where(d => d.Name != ".git" && !d.Attributes.HasFlag(FileAttributes.ReparsePoint))
                .OrderBy(d => d.Name, StringComparer.CurrentCultureIgnoreCase).Select(d => new { name = d.Name, path = d.FullName }).ToArray();
            return new { path = directory.FullName, parent = directory.Parent?.FullName, folders };
        }
        catch (UnauthorizedAccessException) { throw new InputError("Cannot read this directory", 403); }
        catch (IOException) { throw new InputError("Directory is unavailable", 404); }
    }
}
