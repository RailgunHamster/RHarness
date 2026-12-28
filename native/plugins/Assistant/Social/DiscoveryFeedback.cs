using System.Text.Json;
using System.Text.Json.Nodes;
using RHarness.PluginSdk;

internal static class DiscoveryFeedback
{
    internal const string Key = "discovery-feedback-v1";
    internal static JsonObject Load(NodeStore store) => store.Get(Key) as JsonObject ?? new();

    // Kept separate so a running scan cannot overwrite a user's corrections.
    internal static object Update(NodeStore store, JsonElement body)
    {
        var id = body.Text("id") ?? "";
        var action = body.Text("action");
        if (action is not ("save" or "like" or "dismiss" or "clear")) throw new InputError("Invalid feedback");
        return store.Atomic<object>(records =>
        {
            var all = records.Get(Key) as JsonObject ?? new();
            var card = (records.Get("proactive-discovery-state-v2")?["candidates"] as JsonArray)?
                .FirstOrDefault(c => (string?)c?["id"] == id) ?? all[id]?["card"];
            if (card == null) throw new InputError("Unknown recommendation", 404);
            all.Remove(id);
            if (action != "clear") all[id] = new JsonObject { ["action"] = action, ["card"] = card.DeepClone() };
            while (all.Count > 300)
            {
                var evict = all.FirstOrDefault(p => (string?)p.Value?["action"] != "save" && p.Key != id);
                if (evict.Key == null) throw new InputError("Clear saved cards before saving more", 409);
                all.Remove(evict.Key);
            }
            records.Set(Key, all);
            return new { ok = true };
        });
    }
    internal static void Decorate(NodeStore store, JsonObject state)
    {
        var all = Load(store);
        var cards = state["candidates"] as JsonArray ?? [];
        foreach (var card in cards.OfType<JsonObject>())
            if (all[(string)card["id"]!]?["action"] is JsonNode action) card["feedback"] = action.DeepClone();
        state["saved"] = new JsonArray(all.Reverse().Where(p => (string?)p.Value?["action"] == "save")
            .Select(p => p.Value!["card"]!.DeepClone()).ToArray());
    }
}
