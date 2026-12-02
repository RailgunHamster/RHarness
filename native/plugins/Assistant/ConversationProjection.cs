using System.Text.Json.Nodes;

internal static class ConversationProjection
{
    internal const string Base = "/orchestrator/standalone/conversations";
    internal static string Encode(string key) => Uri.EscapeDataString(key).Replace("%21", "!").Replace("%27", "'")
        .Replace("%28", "(").Replace("%29", ")").Replace("%2A", "*");
    internal static string Link(string key) => Base + "/" + Encode(key) + "/messages";
    internal static JsonObject Summary(string source, string key, string title, string? at, string? project = null)
    {
        var id = source + ":" + key;
        var summary = new JsonObject
        {
            ["id"] = id,
            ["source"] = source,
            ["scope"] = source == "assistant" ? "personal" : "engineering",
            ["title"] = title,
            ["updatedAt"] = at,
            ["href"] = Link(id)
        };
        if (!string.IsNullOrEmpty(project)) summary["project"] = project;
        return summary;
    }

    internal static JsonObject Message(string id, string? at, string role, string actor, string kind, string text) =>
        new() { ["id"] = id, ["at"] = at, ["role"] = role, ["actor"] = actor, ["kind"] = kind, ["text"] = text };

    internal static IEnumerable<JsonObject> Objects(JsonNode? value) => (value as JsonArray ?? []).OfType<JsonObject>();
    internal static string? S(this JsonNode? value, string key) => (value as JsonObject)?[key]?.GetValue<string>();
    internal static string SessionTitle(JsonObject session) => session.S("title") is { Length: > 0 } t ? t : session.S("id")!;
    internal static string? LastAt(JsonNode? value) => (value as JsonArray)?.LastOrDefault().S("at");

    internal static JsonObject Chat(JsonObject entry)
    {
        var sender = entry.S("sender") ?? "";
        var bot = (bool?)entry["bot"] == true || sender == "claw-assistant";
        var row = Message(entry.S("id")!, entry.S("at"), bot ? "assistant" : "user", sender, "message", entry.S("text") ?? "");
        var attachments = new JsonArray();
        foreach (var p in Objects(entry["content"]))
        {
            if (p.S("type") != "image" || p["image"] is not JsonObject image) continue;
            var item = new JsonObject { ["type"] = "image" };
            CopyFields(image, item, "id", "mediaType", "name");
            attachments.Add(item);
        }
        if (entry["sticker"] is JsonObject sticker)
        {
            var item = new JsonObject { ["type"] = "sticker" };
            CopyFields(sticker, item, "id", "name");
            attachments.Add(item);
        }
        if (attachments.Count > 0) row["attachments"] = attachments;
        if (entry.S("replyTo") is { Length: > 0 } reply) row["replyTo"] = reply;
        if (entry["handoff"].S("conversation") is string panel) row["related"] = new JsonArray(Link("panel:" + panel));
        return row;
    }

    internal static void CopyFields(JsonObject source, JsonObject target, params string[] keys)
    {
        foreach (var key in keys) if (source[key] is { } value) target[key] = value.DeepClone();
    }

    internal static List<JsonObject> Session(JsonArray events)
    {
        var messages = new List<JsonObject>();
        var byId = new Dictionary<string, JsonObject>();
        JsonObject? last = null;
        for (var seq = 0; seq < events.Count; seq++)
        {
            if (events[seq] is not JsonObject e) continue;
            var type = e.S("type");
            var at = e.S("at");
            var data = e["data"] as JsonObject ?? new();
            var id = seq.ToString(System.Globalization.CultureInfo.InvariantCulture);
            if (type == "user/message")
            {
                last = null;
                var parts = Objects(data["content"]).ToArray();
                var row = Message(id, at, "user", "user", "message",
                    string.Join('\n', parts.Where(p => p.S("type") == "text").Select(p => p.S("text"))));
                var attachments = new JsonArray();
                foreach (var p in parts.Where(p => p.S("type") == "image"))
                {
                    var item = new JsonObject { ["type"] = "image" };
                    CopyFields(p, item, "mediaType");
                    attachments.Add(item);
                }
                if (attachments.Count > 0) row["attachments"] = attachments;
                messages.Add(row);
            }
            else if (type is "assistant/step" or "assistant/message")
            {
                var text = data.S("text") ?? string.Concat(Objects(data["message"]?["content"])
                    .Where(p => p.S("type") == "text").Select(p => p.S("text")));
                if (string.IsNullOrWhiteSpace(text)) continue;
                var supplied = data.S("messageId") ?? data["message"].S("id");
                var record = supplied != null ? byId.GetValueOrDefault(supplied) :
                    type == "assistant/message" && last.S("text") == text ? last : null;
                if (record == null)
                {
                    record = Message(id, at, "assistant", "assistant", "message", text);
                    messages.Add(record);
                }
                record["text"] = text;
                if ((bool?)data["streaming"] == true) record["streaming"] = true;
                else record.Remove("streaming");
                if (supplied != null) byId[supplied] = record;
                last = type == "assistant/step" ? record : null;
            }
            else if (type == "tool/call" && data.S("tool") is "orchestrator_reply" or "orchestrator_report")
            {
                var tool = data.S("tool");
                var args = data["arguments"];
                var text = string.Join("\n\n", new[] { args.S(tool == "orchestrator_reply" ? "text" : "summary"), args.S("human_action") }
                    .Where(s => !string.IsNullOrEmpty(s)));
                if (text.Length == 0) continue;
                var row = Message(id, at, "assistant", "assistant", "tool/call", text);
                row["tool"] = tool;
                messages.Add(row);
            }
            else if (type is "turn/error" or "turn/cancelled")
            {
                foreach (var m in messages) m.Remove("streaming");
                if (type == "turn/error") messages.Add(Message(id, at, "system", "system", "error", data.S("message") ?? "执行失败"));
            }
        }
        return messages;
    }

    internal static string Markdown(JsonObject conversation, IEnumerable<JsonObject> messages)
    {
        var blocks = new List<string> { "# " + System.Text.RegularExpressions.Regex.Replace(conversation.S("title") ?? "", @"[\r\n]+", " ") };
        foreach (var m in messages)
        {
            var heading = "## " + m.S("at") + " · " + m.S("actor");
            if (m.S("kind") != "message") heading += " · " + (m.S("tool") ?? m.S("kind"));
            if (m.S("jobId") is { } job) heading += " · " + job;
            blocks.Add(heading);
            if (m.S("text") is { Length: > 0 } text) blocks.Add(text);
            foreach (var a in Objects(m["attachments"]))
                blocks.Add("[" + a.S("type") + "] " + (a.S("name") ?? a.S("id") ?? a.S("mediaType") ?? ""));
        }
        return string.Join("\n\n", blocks) + "\n";
    }
}
