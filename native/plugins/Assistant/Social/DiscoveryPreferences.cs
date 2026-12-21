using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using RHarness.PluginSdk;

internal sealed record SocialSite(string Id, string Name, string Home, string Following,
    string Search, string Profile, string AuthorPattern)
{
    internal static readonly SocialSite[] All =
    [
        new("bilibili", "B 站", "https://www.bilibili.com/", "https://t.bilibili.com/",
            "https://search.bilibili.com/all?keyword=", "https://space.bilibili.com/", "[1-9][0-9]{0,18}"),
        new("xiaohongshu", "小红书", "https://www.xiaohongshu.com/explore", "https://www.xiaohongshu.com/follow",
            "https://www.xiaohongshu.com/search_result?keyword=", "https://www.xiaohongshu.com/user/profile/", "[a-fA-F0-9]{24}")
    ];
    internal static readonly string[] Modes = ["recommend", "following", "search", "track"];
    internal string Author(string value)
    {
        var id = value;
        if (value.StartsWith(Profile, StringComparison.OrdinalIgnoreCase))
            id = value[Profile.Length..].Split('?', '#')[0].TrimEnd('/');
        if (!Regex.IsMatch(id, @"\A" + AuthorPattern + @"\z", RegexOptions.CultureInvariant))
            throw new InputError("Invalid author ID or profile URL");
        return id;
    }
}

internal static class DiscoveryPreferences
{
    private static bool Flag(JsonElement obj, string key, bool fallback = false) => obj.Field(key).ValueKind switch
    {
        JsonValueKind.True => true, JsonValueKind.False => false, JsonValueKind.Undefined => fallback,
        _ => throw new InputError("Expected a switch for " + key)
    };
    private static int Number(JsonElement obj, string key, int fallback, int min, int max)
    {
        var field = obj.Field(key);
        if (field.ValueKind == JsonValueKind.Undefined) return fallback;
        return field.ValueKind == JsonValueKind.Number && field.TryGetInt32(out var value) && value >= min && value <= max
            ? value : throw new InputError("Invalid " + key);
    }
    private static string Text(JsonElement item, int min, int max)
    {
        var text = item.ValueKind == JsonValueKind.String ? item.GetString()!.Trim() :
            min == 0 && item.ValueKind == JsonValueKind.Undefined ? "" : throw new InputError("Expected text");
        if (text.Length < min || text.Length > max || text.Any(c => char.IsControl(c) && c != '\n'))
            throw new InputError("Invalid collection text length");
        return text;
    }
    internal static string Keyword(JsonElement raw)
    {
        var value = Text(raw, 1, 100);
        if (NewsScan.IsSensitive(value) || value.Contains('\n')) throw new InputError("请填写可公开的搜索关键词");
        return value;
    }
    private static IEnumerable<JsonElement> List(JsonElement raw, string key, int max)
    {
        var items = raw.Field(key);
        if (items.ValueKind == JsonValueKind.Undefined) return [];
        if (items.ValueKind != JsonValueKind.Array || items.GetArrayLength() > max) throw new InputError("Invalid collection list " + key);
        return items.EnumerateArray();
    }
    internal static void Normalize(JsonElement raw, JsonObject config)
    {
        config["web"] = Flag(raw, "web", true);
        config["sharePicks"] = Flag(raw, "sharePicks");
        var role = raw.Text("evaluator") ?? "eval";
        config["evaluator"] = role is "eval" or "assistant" or "executor" ? role : throw new InputError("Invalid evaluation role");
        config["intervalHours"] = Number(raw, "intervalHours", 6, 1, 168);
        config["dailyLimit"] = Number(raw, "dailyLimit", 8, 1, 50);
        foreach (var key in new[] { "interests", "exclude" })
        {
            var items = List(raw, key, 40).Select(v => Text(v, 1, 80)).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();
            if (key == "interests" && items.Any(NewsScan.IsSensitive)) throw new InputError("Use public interest terms only");
            config[key] = JsonSerializer.SerializeToNode(items);
        }
        var social = new JsonObject();
        var options = raw.Field("social");
        if (options.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Object) ||
            options.ValueKind == JsonValueKind.Object && options.EnumerateObject().Any(p => !SocialSite.All.Any(s => s.Id == p.Name)))
            throw new InputError("Unregistered discovery platform");
        foreach (var site in SocialSite.All)
        {
            var source = options.ValueKind == JsonValueKind.Object ? options.Field(site.Id) : default;
            if (source.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Object))
                throw new InputError("Invalid discovery platform");
            var settings = new JsonObject();
            foreach (var key in SocialSite.Modes) settings[key] = Flag(source, key);
            settings["port"] = Number(source, "port", 9222, 1024, 65535);
            settings["guest"] = Flag(source, "guest");
            settings["details"] = Flag(source, "details");
            social[site.Id] = settings;
        }
        config["social"] = social;
        var tasks = new JsonArray();
        var ids = new HashSet<string>();
        foreach (var task in List(raw, "tasks", 24))
        {
            if (task.ValueKind != JsonValueKind.Object) throw new InputError("Expected a collection task");
            var id = Text(task.Field("id"), 1, 64);
            if (!Regex.IsMatch(id, @"\A[a-zA-Z0-9_-]+\z") || !ids.Add(id)) throw new InputError("Invalid collection task ID");
            var site = SocialSite.All.FirstOrDefault(s => s.Id == task.Text("platform")) ?? throw new InputError("Invalid task platform");
            var kind = task.Text("kind");
            var value = kind switch
            {
                "author" => site.Author(Text(task.Field("value"), 1, 240)),
                "keyword" => Keyword(task.Field("value")),
                _ => throw new InputError("Use a public keyword or an author ID")
            };
            var brief = Text(task.Field("brief"), 0, 400);
            if (NewsScan.IsSensitive(brief)) throw new InputError("Remove sensitive information from instructions");
            tasks.Add(new JsonObject { ["id"] = id, ["platform"] = site.Id, ["kind"] = kind, ["value"] = value,
                ["brief"] = brief, ["enabled"] = Flag(task, "enabled", true), ["once"] = Flag(task, "once") });
        }
        config["tasks"] = tasks;
    }
}
