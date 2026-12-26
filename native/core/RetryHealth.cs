using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>One session event as RetryHealth observes it (type, monotonic seq, epoch milliseconds and data).</summary>
public sealed class RetryHealthEvent
{
    public string Type { get; set; } = "";
    public long Seq { get; set; }
    public double Time { get; set; }
    public JsonNode? Data { get; set; }
}

/// <summary>A session waiting on a model-budget retry, as shown in ticket cards and the models health entry.</summary>
public sealed class BudgetRetryStatus
{
    public string SessionId { get; set; } = "";
    public string Provider { get; set; } = "";
    public long Attempts { get; set; }
    public string Since { get; set; } = "";
    public string LastAt { get; set; } = "";

    public BudgetRetryStatus Clone() => new()
    {
        SessionId = SessionId,
        Provider = Provider,
        Attempts = Attempts,
        Since = Since,
        LastAt = LastAt,
    };
}

/// <summary>
/// Tracks which managed sessions are currently blocked on model budget retries by observing session lifecycle and retry
/// events. Sessions feeds session events into it and mirrors the aggregated retry state into the models health entry,
/// while resources and views attach per-session retry status to ticket cards.
/// </summary>
public sealed class RetryHealth
{
    private sealed class Chain
    {
        public string Id = "";
        public string Provider = "";
        public BudgetRetryStatus Status = new();
    }

    private sealed class State
    {
        public long Seq = -1;
        public long Turn = -1;
        public long Step = -1;
        public bool Ended;
        public bool Settled;
        public Chain? Active;
    }

    private static readonly Regex SensitiveCode = new(@"AUTH|RATE_LIMIT|CONTEXT|TOKEN_LIMIT", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex BudgetText = new(@"\bBudget has been exceeded(?:!|[.:]|$)", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
    private static readonly Regex ProviderName = new(@"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$", RegexOptions.CultureInvariant);
    private const double MaxTime = 8.64e15;
    private const double MaxSafeInteger = 9007199254740991;

    private readonly Dictionary<string, State> _sessions = new();

    private static JsonObject? Record(JsonNode? value) => value as JsonObject;

    /// <summary>Reads a JSON number regardless of how the node stores it (parsed element or CLR primitive).</summary>
    private static bool Number(JsonNode? value, out double number)
    {
        number = 0;
        if (value is null || value.GetValueKind() != JsonValueKind.Number) return false;
        return double.TryParse(value.ToJsonString(), System.Globalization.NumberStyles.Float,
            System.Globalization.CultureInfo.InvariantCulture, out number);
    }

    /// <summary>Non-negative safe integer, as JavaScript Number.isSafeInteger &amp;&amp; &gt;= 0 requires.</summary>
    private static bool Ordinal(JsonNode? value, out long number)
    {
        number = 0;
        if (!Number(value, out var doubleValue)) return false;
        if (double.IsNaN(doubleValue) || double.IsInfinity(doubleValue)) return false;
        if (doubleValue < 0 || doubleValue > MaxSafeInteger || Math.Floor(doubleValue) != doubleValue) return false;
        number = (long)doubleValue;
        return true;
    }

    private static string? StringOf(JsonNode? value)
        => value is JsonValue json && json.GetValueKind() == JsonValueKind.String ? json.GetValue<string>() : null;

    /// <summary>Identify model budget exhaustion from structured failure metadata without inspecting assistant message content.</summary>
    public static bool BudgetFailure(JsonNode? value)
    {
        var failure = Record(value);
        if (failure is null) return false;
        if (Number(failure["status"], out var status) && (status == 401 || status == 403 || status == 429))
            return false;
        var code = StringOf(failure["code"]);
        if (code is not null && SensitiveCode.IsMatch(code)) return false;
        if (StringOf(failure["type"]) == "budget_exceeded" || code == "budget_exceeded") return true;
        var message = StringOf(failure["message"]);
        if (message is null) return false;
        if (message.Length > 8192) message = message[..8192];
        var start = message.IndexOf('{');
        if (start >= 0)
        {
            try
            {
                var body = Record(JsonNode.Parse(message[start..]));
                if (body is not null)
                {
                    var error = Record(body["error"]) ?? body;
                    if (StringOf(error["type"]) == "budget_exceeded" || StringOf(error["code"]) == "budget_exceeded") return true;
                }
            }
            catch (JsonException)
            {
                // Some providers expose only the known plain-text budget error.
            }
        }
        return BudgetText.IsMatch(message);
    }

    /// <summary>Replay an ordered native event snapshot; the caller must clear idle or disposed agents afterwards.</summary>
    public void Restore(string sessionId, IEnumerable<RetryHealthEvent> events)
    {
        _sessions.Remove(sessionId);
        foreach (var item in events) Observe(sessionId, item);
    }

    /// <summary>Clear active retry status while preserving the sequence watermark against out-of-order events.</summary>
    public void Clear(string sessionId)
    {
        if (!_sessions.TryGetValue(sessionId, out var state)) return;
        state.Active = null;
        state.Settled = true;
    }

    public BudgetRetryStatus? Get(string sessionId)
        => _sessions.TryGetValue(sessionId, out var state) && state.Active is not null ? state.Active.Status.Clone() : null;

    public List<BudgetRetryStatus> List()
        => _sessions.Values.Where(state => state.Active is not null).Select(state => state.Active!.Status.Clone()).ToList();

    public void Observe(string sessionId, RetryHealthEvent item)
    {
        if (item.Seq < 0 || !IsFinite(item.Time) || item.Time < 0 || item.Time > MaxTime) return;
        if (!_sessions.TryGetValue(sessionId, out var state))
        {
            state = new State();
            _sessions[sessionId] = state;
        }
        if (item.Seq <= state.Seq) return;
        state.Seq = item.Seq;
        var data = Record(item.Data);
        if (data is null) return;
        if (item.Type is "turn/start" or "turn/end")
        {
            if (!Ordinal(data["turn"], out var turn) || turn < state.Turn) return;
            if (turn > state.Turn)
            {
                state.Turn = turn;
                state.Step = -1;
                state.Ended = false;
                state.Settled = false;
                state.Active = null;
            }
            if (item.Type == "turn/end")
            {
                state.Active = null;
                state.Ended = true;
            }
            return;
        }
        // A retry attempt starting does not mean the budget failure has recovered.
        if (item.Type == "llm/retry-started") return;
        if (item.Type is not ("step/start" or "llm/retry" or "assistant/message")) return;
        if (!Ordinal(data["turn"], out var eventTurn) || !Ordinal(data["step"], out var eventStep)) return;
        if (eventTurn < state.Turn || (eventTurn == state.Turn && (state.Ended || eventStep < state.Step))) return;
        if (item.Type == "assistant/message")
        {
            var message = Record(data["message"]);
            var source = message is null ? null : Record(message["source"]);
            var interrupted = data["interrupted"] is JsonValue flag && flag.GetValueKind() == JsonValueKind.True;
            if (state.Active is not null && eventTurn == state.Turn && eventStep == state.Step && !interrupted
                && StringOf(source?["kind"]) == "model" && StringOf(source?["provider"]) == state.Active.Provider)
            {
                state.Active = null;
                state.Settled = true;
            }
            return;
        }
        if (eventTurn > state.Turn || eventStep > state.Step)
        {
            state.Turn = eventTurn;
            state.Step = eventStep;
            state.Ended = false;
            state.Settled = false;
            state.Active = null;
        }
        if (item.Type == "step/start" || state.Settled) return;
        var retryId = StringOf(data["retryId"]);
        var provider = StringOf(data["provider"]);
        if (string.IsNullOrEmpty(retryId) || provider is null) return;
        if (!Number(data["retry"], out var retry) || Math.Floor(retry) != retry || retry < 1) return;
        if (!BudgetFailure(data["failure"]))
        {
            state.Active = null;
            return;
        }
        var attempts = retry > MaxSafeInteger ? (long)MaxSafeInteger : (long)retry;
        var previous = state.Active is not null && state.Active.Id == retryId && state.Active.Provider == provider
            ? state.Active.Status
            : null;
        if (previous is not null && attempts <= previous.Attempts) return;
        var at = JsDate.ToIso((long)item.Time);
        state.Active = new Chain
        {
            Id = retryId,
            Provider = provider,
            Status = new BudgetRetryStatus
            {
                SessionId = sessionId,
                Provider = ProviderName.IsMatch(provider) ? provider : "unknown",
                Attempts = attempts,
                Since = previous?.Since ?? at,
                LastAt = at,
            },
        };
    }

    private static bool IsFinite(double value) => !double.IsNaN(value) && !double.IsInfinity(value);
}
