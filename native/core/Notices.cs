using System.Text.Json.Nodes;

namespace RHarness.Core;

/// <summary>
/// A background notice tuple for the main Session: Name is the coalescing key in Effects (a newer notice with the same
/// name overwrites an unsent waiting one), Value the payload and Summary the short description.
/// </summary>
public sealed record Notice(string Name, JsonObject Value, string Summary);

/// <summary>Formats background notices and steering relays delivered to the main Session via the effect queue.</summary>
public static class Notices
{
    /// <summary>Builds a notice for a saved prompt configuration revision, coalescing under 'prompts'.</summary>
    public static Notice PromptsNotice(int revision) => new(
        "prompts",
        new JsonObject
        {
            ["prompt_config_saved"] = revision,
            ["effect"] = "next-request",
            ["read"] = $"prompts/{revision}",
        },
        $"Prompt configuration saved (revision {revision})");

    /// <summary>
    /// Builds a notice for a saved settings block with the changed dot-separated paths (coalescing per block under
    /// settings:&lt;block&gt;), or for the whole settings on legacy saves that recorded no block.
    /// </summary>
    public static Notice SettingsNotice(string? block = null, IReadOnlyList<string>? changed = null)
    {
        if (block is not null)
        {
            var paths = new JsonArray();
            if (changed is not null)
                foreach (var path in changed) paths.Add(path);
            return new Notice(
                $"settings:{block}",
                new JsonObject
                {
                    ["settings_saved"] = block,
                    ["changed"] = paths,
                    ["read"] = $"settings/{block}",
                },
                $"Settings saved: {block}");
        }
        return new Notice(
            "settings",
            new JsonObject
            {
                ["settings_saved"] = true,
                ["read"] = "settings",
            },
            "Settings saved");
    }

    /// <summary>Returns up to 20 dot-separated paths where two values differ (e.g. eval.mode or policy.rules.1.enabled).</summary>
    public static List<string> ChangedPaths(JsonNode? before, JsonNode? after, string path = "")
    {
        if (JsonNode.DeepEquals(before, after)) return new List<string>();
        if (before is not (JsonObject or JsonArray) || after is not (JsonObject or JsonArray))
            return new List<string> { path };
        var keys = new List<string>();
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var key in KeysOf(before))
            if (seen.Add(key)) keys.Add(key);
        foreach (var key in KeysOf(after))
            if (seen.Add(key)) keys.Add(key);
        var result = new List<string>();
        foreach (var key in keys)
        {
            result.AddRange(ChangedPaths(At(before, key), At(after, key), path.Length > 0 ? $"{path}.{key}" : key));
            if (result.Count >= 20) return result.Take(20).ToList();
        }
        return result;
    }

    private static IEnumerable<string> KeysOf(JsonNode? value) => value switch
    {
        JsonObject obj => obj.Select(pair => pair.Key).ToList(),
        JsonArray array => Enumerable.Range(0, array.Count).Select(index => index.ToString(System.Globalization.CultureInfo.InvariantCulture)).ToList(),
        _ => new List<string>(),
    };

    private static JsonNode? At(JsonNode? value, string name) => value switch
    {
        JsonObject obj => obj.TryGetPropertyValue(name, out var found) ? found : null,
        JsonArray array when int.TryParse(name, System.Globalization.NumberStyles.None,
            System.Globalization.CultureInfo.InvariantCulture, out var index) && index >= 0 && index < array.Count => array[index],
        _ => null,
    };

    /// <summary>Creates a one-off receipt notice with a unique name key so repeated occurrences are each delivered.</summary>
    public static Notice ReceiptNotice(JsonObject value, string summary)
        => new(Ids.Key("receipt", Guid.NewGuid().ToString()), value, summary);

    /// <summary>Builds a notice that a person removed a thread's subscriptions at at.</summary>
    public static Notice SubscriptionNotice(string thread, string? at = null)
    {
        var change = new JsonObject
        {
            ["thread"] = thread,
            ["removed"] = true,
        };
        var value = new JsonObject
        {
            ["subscription_changes"] = new JsonArray(change),
        };
        if (at is not null) value["at"] = at;
        return new Notice($"subscription:{thread}", value, $"Removed the subscriptions on thread {thread}");
    }
}
