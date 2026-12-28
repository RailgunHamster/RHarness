using System.Security.Cryptography;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using RHarness.PluginSdk;

internal sealed class DiscoveryConfiguration(string directory)
{
    private readonly string path = Path.Combine(directory, "discovery-sources.json");
    private static readonly JsonSerializerOptions Json = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    internal static JsonObject Normalize(JsonElement raw)
    {
        if (raw.ValueKind != JsonValueKind.Object) throw new InputError("Expected source settings");
        var config = new JsonObject();
        foreach (var (key, fallback) in new (string, bool?)[] { ("enabled", null), ("notify", null),
                     ("includePersonalAssistant", true), ("includeRharnessConversations", false) })
        {
            var item = raw.Field(key);
            if (item.ValueKind is JsonValueKind.True or JsonValueKind.False) config[key] = item.GetBoolean();
            else if (item.ValueKind != JsonValueKind.Undefined) throw new InputError("Invalid source setting " + key);
            else if (fallback.HasValue) config[key] = fallback.Value;
        }
        foreach (var key in new[] { "noteFolders", "platforms", "sources" })
        {
            var array = new JsonArray();
            config[key] = array;
            var list = raw.Field(key);
            if (list.ValueKind == JsonValueKind.Undefined) continue;
            if (list.ValueKind != JsonValueKind.Array || list.GetArrayLength() > (key == "sources" ? 20 : 12))
                throw new InputError("Invalid source list");
            foreach (var item in list.EnumerateArray())
            {
                if (key == "noteFolders") { array.Add(LocalPath(item.Str())); continue; }
                if (key == "platforms")
                {
                    var (provider, format, root) = TranscriptSources.Platform(item);
                    var platform = new JsonObject { ["provider"] = provider };
                    if (root != null) platform["root"] = LocalPath(root);
                    if (item.Text("format") != null) platform["format"] = format;
                    array.Add(platform); continue;
                }
                var kind = item.Text("kind");
                var id = item.Text("id") ?? "";
                if (kind == "file")
                {
                    var (provider, _, _) = TranscriptSources.Platform(item);
                    var format = item.Text("format") ?? "messages";
                    if (format == "notes") throw new InputError("Expected a transcript format");
                    array.Add(new JsonObject { ["kind"] = kind, ["provider"] = provider, ["path"] = LocalPath(item.Text("path")), ["format"] = format });
                }
                else if (kind == "rharness" && id.Length <= 512 && Regex.IsMatch(id, @"\A(?:session|panel):[A-Za-z0-9:._@ -]+\z") ||
                    kind == "codex" && Guid.TryParseExact(Regex.Replace(id, "^codex://threads/", "", RegexOptions.IgnoreCase), "D", out _))
                    array.Add(new JsonObject { ["kind"] = kind, ["id"] = id });
                else throw new InputError("Invalid selected conversation");
            }
        }
        DiscoveryModels.Normalize(raw,config);
        DiscoveryPreferences.Normalize(raw, config);
        return config;
    }

    private static string LocalPath(string? value) =>
        value is { Length: > 0 and <= 1024 } && TranscriptSources.Local(value) ? value : throw new InputError("Choose an absolute local path");
    internal JsonObject Load()
    {
        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            if (stream.Length > 65536) throw new InvalidDataException("Invalid discovery-sources.json");
            var buffer = new byte[stream.Length];
            stream.ReadExactly(buffer);
            using var doc = JsonDocument.Parse(buffer);
            return Normalize(doc.RootElement);
        }
        catch (FileNotFoundException) { return Normalize(JsonSerializer.SerializeToElement(new { })); }
    }
    internal static string Revision(JsonObject config) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(config.ToJsonString(Json))));
    internal static bool Enabled(JsonObject config) => (bool?)config["enabled"] ?? Environment.GetEnvironmentVariable("RHARNESS_PROACTIVE_DISCOVERY") == "1";
    internal static bool Notify(JsonObject config) => Enabled(config) && ((bool?)config["notify"] ?? Environment.GetEnvironmentVariable("RHARNESS_PROACTIVE_DISCOVERY_NOTIFY") == "1");

    internal object Snapshot(JsonObject config, NodeStore store) => new { sources = config, enabled = Enabled(config), notify = Notify(config),
        compatibleRoles = new[] { "eval", "assistant", "executor" }.Where(role => new DiscoveryDrivers(store, directory, role).CanEvaluate).ToArray(),
        roleModels = new[] { "eval", "assistant", "executor" }.ToDictionary(role=>role,role=>ModelSchedule.Active(store,role,DateTimeOffset.Now)),
        inferred = store.Get("proactive-discovery-state-v2")?["inferred"],
        completedTasks = Completed(config, store),asrConfigured=ObservationScan.HasAsr,
        models=DiscoveryModels.Catalog(directory).Select(m=>new {m.provider,m.model}).ToArray(),
        revision = Revision(config), processorAvailable = true, sites = SocialSite.All.Select(s => new { id = s.Id, name = s.Name }) };
    private static string[] Completed(JsonObject config, NodeStore store)
    {
        var done = (store.Get("proactive-discovery-state-v2")?["completed"] as JsonArray ?? []).Select(s => (string?)s).ToHashSet();
        return config["tasks"]!.AsArray().OfType<JsonObject>()
            .Where(t => (bool)t["once"]! && done.Contains(SocialScan.Signature(t))).Select(t => (string)t["id"]!).ToArray();
    }

    internal JsonObject Save(JsonElement body, NodeStore store)
    {
        var next = Normalize(body.Field("sources"));
        var contents = Encoding.UTF8.GetBytes(next.ToJsonString(Json) + "\n");
        if (contents.Length > 65536) throw new InputError("Source settings are too large");
        return store.Atomic(records =>
        {
            var previous=Load();
            if (body.Text("revision") != Revision(previous)) throw new InputError("Reload the latest source settings", 409);
            DiscoveryModels.Validate(directory,previous,next);
            // A newly enabled or edited collection must not wait for the previous global
            // timer. Preserve the clocks and completion markers of unchanged collections.
            const string key = "proactive-discovery-state-v2";
            if (Enabled(next) && records.Get(key) is JsonObject state &&
                (!Enabled(previous) || !JsonNode.DeepEquals(previous["tasks"], next["tasks"]) ||
                 !JsonNode.DeepEquals(previous["social"], next["social"]) ||
                 !JsonNode.DeepEquals(previous["intervalHours"], next["intervalHours"])))
            {
                state.Remove("nextAt");
                state.Remove("generalAt");
                records.Set(key,state);
            }
            var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                var options = new FileStreamOptions { Access = FileAccess.Write, Mode = FileMode.CreateNew, Share = FileShare.None };
                if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
                using (var file = new FileStream(temp, options)) { file.Write(contents); file.Flush(true); }
                File.Move(temp, path, true);
            }
            finally { File.Delete(temp); }
            return next;
        });
    }
}
