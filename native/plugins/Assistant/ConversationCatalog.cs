using RHarness.PluginSdk;
using System.Collections.Specialized;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Web;
using static ConversationProjection;

internal sealed class ConversationCatalog(string stateDir)
{
    private readonly ConversationStore records = new(stateDir);
    private static readonly string[] Sources = ["assistant", "panel", "session", "teamwork"];
    private static string Scope(string source) => source == "assistant" ? "personal" : "engineering";
    private static HashSet<string> Scopes(JsonElement request)
    {
        var auth = request.Text("authorization");
        var personal = Environment.GetEnvironmentVariable("RHARNESS_CONVERSATIONS_PERSONAL_TOKEN");
        var engineering = Environment.GetEnvironmentVariable("RHARNESS_CONVERSATIONS_ENGINEERING_TOKEN");
        if (string.IsNullOrEmpty(auth) && string.IsNullOrEmpty(personal) && string.IsNullOrEmpty(engineering) &&
            request.Field("local").ValueKind == JsonValueKind.True) return ["personal", "engineering"];
        var bearer = Regex.Match(auth ?? "", @"\ABearer (\S+)\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        var granted = new HashSet<string>();
        if (bearer.Success)
        {
            var digest = SHA256.HashData(Encoding.UTF8.GetBytes(bearer.Groups[1].Value));
            foreach (var (scope, token) in new[] { ("personal", personal), ("engineering", engineering) })
                if (!string.IsNullOrEmpty(token) && CryptographicOperations.FixedTimeEquals(digest, SHA256.HashData(Encoding.UTF8.GetBytes(token))))
                    granted.Add(scope);
        }
        if (granted.Count == 0) throw new InputError("A read token for this node is required", 401);
        return granted;
    }
    private static string? Next(string path, string query, string? cursor)
    {
        if (cursor == null) return null;
        var items = query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries)
            .Where(kv => HttpUtility.UrlDecode(kv.Split('=', 2)[0]) != "after")
            .Append("after=" + Uri.EscapeDataString(cursor));
        return path + "?" + string.Join('&', items);
    }
    private static (string Time, string Id) SortKey(JsonObject item) => (item.S("updatedAt") ?? "", item.S("id")!);
    private static int Compare((string Time, string Id) a, (string Time, string Id) b)
    {
        var time = string.CompareOrdinal(b.Time, a.Time);
        return time == 0 ? string.CompareOrdinal(a.Id, b.Id) : time;
    }
    private static string Cursor(JsonObject item)
    {
        var (at, id) = SortKey(item);
        return Convert.ToBase64String(JsonSerializer.SerializeToUtf8Bytes(new[] { at, id })).TrimEnd('=').Replace('+', '-').Replace('/', '_');
    }
    private static (string, string) ReadCursor(string encoded)
    {
        try
        {
            var raw = encoded.Replace('-', '+').Replace('_', '/');
            var key = JsonSerializer.Deserialize<string[]>(Convert.FromBase64String(raw.PadRight((raw.Length + 3) / 4 * 4, '=')));
            if (key is [string time, string id]) return (time, id);
        }
        catch (Exception e) when (e is FormatException or JsonException) { }
        throw new InputError("Invalid catalog cursor");
    }
    internal object Serve(JsonElement request)
    {
        var access = Scopes(request);
        if (request.Text("verb") is { } verb && verb != "GET") throw new InputError("Read-only endpoint", 405);
        var path = request.Text("path") ?? Base;
        var query = request.Text("query") ?? "";
        var p = HttpUtility.ParseQueryString(query.TrimStart('?'));
        if (!int.TryParse(p["limit"] ?? "50", out var limit) || limit is < 1 or > 200)
            throw new InputError("limit must be between 1 and 200");
        if (path == Base) return List(access, path, query, p, limit);
        var route = Regex.Match(path, @"\A/orchestrator/standalone/conversations/([^/]+)/messages\z");
        if (!route.Success) throw new InputError("Unknown conversation endpoint", 404);
        var id = Uri.UnescapeDataString(route.Groups[1].Value);
        var parts = id.Split(':', 2);
        if (parts.Length != 2 || !Sources.Contains(parts[0]) || !access.Contains(Scope(parts[0])))
            throw new InputError("Conversation not found", 404);
        var format = p["format"] ?? "json";
        var order = p["order"] ?? "asc";
        if (format is not ("json" or "markdown")) throw new InputError("Unknown format");
        if (order is not ("asc" or "desc")) throw new InputError("Unknown message order");
        var result = records.Read(parts[0], parts[1], p["after"], limit, order == "desc", p["q"] ?? "")
            ?? throw new InputError("Conversation not found", 404);
        var messages = result.Messages.Take(limit).ToArray();
        var next = Next(path, query, result.Messages.Count > limit ? messages[^1].S("id") : null);
        if (format == "markdown") return new { format, body = Markdown(result.Summary, messages), next };
        var body = new JsonObject
        {
            ["conversation"] = result.Summary.DeepClone(),
            ["messages"] = new JsonArray(messages.Cast<JsonNode>().ToArray()),
            ["next"] = next
        };
        if (result.Jobs != null) body["jobs"] = result.Jobs;
        return new { format, body };
    }

    private object List(HashSet<string> access, string path, string query, NameValueCollection p, int limit)
    {
        var scope = p["scope"];
        var source = p["source"];
        if (!string.IsNullOrEmpty(scope) && scope is not ("personal" or "engineering") ||
            !string.IsNullOrEmpty(source) && !Sources.Contains(source)) throw new InputError("Unknown scope or source");
        if (!string.IsNullOrEmpty(scope) && !access.Contains(scope)) throw new InputError("Scope unavailable", 403);
        var allowed = Sources.Where(s => access.Contains(Scope(s)) && (string.IsNullOrEmpty(scope) || Scope(s) == scope) &&
            (string.IsNullOrEmpty(source) || s == source)).ToHashSet();
        var q = (p["q"] ?? "").Trim();
        var match = p["match"] ?? "metadata";
        if (match is not ("metadata" or "text") || match == "text" && q.Length == 0) throw new InputError("Use match=metadata or supply q with match=text");
        (string, string)? after = p["after"] is { } cursor ? ReadCursor(cursor) : null;
        var items = records.List(allowed);
        items.Sort((a, b) => Compare(SortKey(a), SortKey(b)));
        var hits = new List<JsonObject>();
        foreach (var item in items)
        {
            if (after.HasValue && Compare(SortKey(item), after.Value) <= 0) continue;
            var hit = item;
            if (match == "text")
            {
                if ((bool?)item["unreadable"] == true) continue;
                var parts = item.S("id")!.Split(':', 2);
                if (records.Read(parts[0], parts[1], null, 1, true, q)?.Messages.Count is not > 0) continue;
                hit = (JsonObject)item.DeepClone();
                hit["matchesHref"] = item.S("href") + "?q=" + Uri.EscapeDataString(q) + "&order=desc";
            }
            else if (!new[] { item.S("id"), item.S("title"), item.S("project") }.Any(s => s?.Contains(q, StringComparison.OrdinalIgnoreCase) == true)) continue;
            hits.Add(hit);
            if (hits.Count > limit) break;
        }
        var page = hits.Take(limit).ToArray();
        var next = Next(path, query, hits.Count > limit ? Cursor(page[^1]) : null);
        return new { format = "json", body = new { conversations = page, next } };
    }
}
