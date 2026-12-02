using System.Globalization;
using System.Text.Json.Nodes;

internal record ModelChoice(string provider, string model, string? reasoningEffort);

internal static class ModelSchedule
{
    private static readonly JsonObject Calendar = LoadCalendar();
    private static JsonObject LoadCalendar()
    {
        using var stream = typeof(ModelSchedule).Assembly.GetManifestResourceStream("calendar-dates.json")!;
        return JsonNode.Parse(stream)!.AsObject();
    }

    private static bool Contains(JsonNode? array, string text) =>
        array is JsonArray items && items.Any(item => ((string?)item)?.Trim() == text);

    private static bool IsWorkday(DateTimeOffset at, JsonNode? config)
    {
        var date = at.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
        var mode = (string?)config?["dayModeOverride"];
        if (mode == "force-workday") return true;
        if (mode == "force-holiday" || Contains(config?["customHolidays"], date)) return false;
        if (Contains(config?["customWorkdays"], date)) return true;
        if (Contains(Calendar["holidays"], date)) return false;
        return Contains(Calendar["workdays"], date) || at.DayOfWeek is not (DayOfWeek.Saturday or DayOfWeek.Sunday);
    }

    private static bool InSlot(JsonNode slot, int minute, bool workday)
    {
        if ((bool?)slot["enabled"] != true || (string?)slot["dayType"] == (workday ? "holiday" : "workday")) return false;
        string[] times = ["H:mm", "HH:mm"];
        if (!TimeOnly.TryParseExact(((string?)slot["startTime"])?.Trim(), times, CultureInfo.InvariantCulture, DateTimeStyles.None, out var from) ||
            !TimeOnly.TryParseExact(((string?)slot["endTime"])?.Trim(), times, CultureInfo.InvariantCulture, DateTimeStyles.None, out var until)) return false;
        var start = from.Hour * 60 + from.Minute;
        var end = until.Hour * 60 + until.Minute;
        return start < end ? minute >= start && minute < end : minute >= start || minute < end;
    }

    internal static ModelChoice? Active(NodeStore store, string role, DateTimeOffset at)
    {
        if (role is not ("assistant" or "eval" or "executor")) throw new ArgumentException("Unknown role");
        return store.Read(records =>
        {
            var config = records?.Get("model-profiles-config");
            var profiles = config?["profiles"] as JsonArray;
            var profile = profiles?.FirstOrDefault(p => (string?)p?["id"] == (string?)config?["activeProfileId"])
                ?? profiles?.FirstOrDefault();
            var revision = records?.Get("settings-revision");
            var settings = revision == null ? null : records?.Get("settings-version:" + revision)?["settings"];
            var inherited = role == "assistant" ? "eval" : role;
            var schedule = profile?[role];
            var slots = schedule?["timeSlots"] as JsonArray ?? profile?[inherited]?["timeSlots"] as JsonArray;
            var workday = IsWorkday(at, config);
            var chosen = slots?.FirstOrDefault(s => s != null && InSlot(s, at.Hour * 60 + at.Minute, workday))?["model"]
                ?? schedule?["defaultModel"] ?? profile?[inherited]?["defaultModel"] ?? profile?[inherited + "Model"]
                ?? settings?[inherited]?["model"];
            if (chosen == null && profile != null)
                return role == "executor" ? new ModelChoice("niumacode", "gpt-6.1-sol", "xhigh") : new ModelChoice("deepseek-official", "deepseek-flash", "low");
            if (chosen is not JsonObject obj || (string?)obj["provider"] is not string provider || (string?)obj["model"] is not string model ||
                string.IsNullOrWhiteSpace(provider) || string.IsNullOrWhiteSpace(model)) return null;
            return new ModelChoice(provider, model, (string?)obj["reasoningEffort"]);
        });
    }
}
