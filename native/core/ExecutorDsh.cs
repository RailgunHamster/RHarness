using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace RHarness.Core;

/// <summary>
/// Pure helpers shared by the DSH executor, worker tools and session decoration: worker session IDs, mandate
/// instructions, ticket execution metadata, worker message formatting, policy-change notices and slot accounting.
/// </summary>
public static class ExecutorDsh
{
    public const int PrepareTimeoutMs = 10 * 60_000;
    public const int TransientTries = 3, TransientBackoffMs = 15_000;
    public const int BackgroundLimitMs = 30 * 60_000;
    public const int ShutdownStopMs = 10_000;
    public const int SlotWaitMs = 5000;
    public const int AssignmentChars = 1500, TriggerChars = 600;

    private static readonly Regex Passing = new(
        string.Join("|", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "UND_ERR", "socket hang up", "fetch failed",
            "network error", "overloaded", "rate limit", @"\b(?:408|429|50[0-4])\b"),
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    private static readonly Regex WorktreeNamePattern = new(@"^[a-z]+(?:-[a-z0-9]+){0,3}$", RegexOptions.CultureInvariant);
    private static readonly Regex Whitespace = new(@"\s+", RegexOptions.CultureInvariant);

    public const string Resumed = "This ticket ended earlier and the message that follows, on its thread, resumed it under the same mandate. If it asks for "
        + "more within the original scope, inspect the worktree, git history and PR state and continue; if it asks for work beyond that scope or "
        + "for another ticket, hand it back with orchestrator_trigger_handback and report dropped; if it needs nothing, such as thanks, "
        + "report dropped without a message. Report ready when the follow-up is done. Do not repeat completed work.";
    public const string Retried = "A person retried this ticket. Continue the assignment from the current worktree, git history and PR state.";

    /// <summary>Returns the worker session ID (<c>worker-&lt;ticketId&gt;</c>) for a ticket.</summary>
    public static string WorkerSessionId(string ticketId) => $"worker-{ticketId}";

    /// <summary>Returns the ticket ID for a worker session ID, or null for non-worker sessions.</summary>
    public static string? TicketOfSession(string sessionId)
        => sessionId.StartsWith("worker-", StringComparison.Ordinal) ? sessionId["worker-".Length..] : null;

    /// <summary>True when an input comes from a person (a non-context human trigger or a direct text input such as a status request).</summary>
    public static bool FromPerson(TicketInput? input)
        => input?.Kind == "trigger" ? input.Human && !input.Context : input?.Kind == "text";

    private static int? StatusOf(Exception error)
    {
        var property = error.GetType().GetProperty("Status");
        if (property?.GetValue(error) is int status) return status;
        if (error is HttpRequestException http && http.StatusCode is { } code) return (int)code;
        return null;
    }

    private static string CodeOf(Exception error)
    {
        var property = error.GetType().GetProperty("Code");
        var value = property?.GetValue(error);
        return value is string text ? text : value?.ToString() ?? "";
    }

    /// <summary>
    /// True when an error represents a transient network or model-provider failure: an HTTP 408, 429, or 5xx status, or a
    /// connection that was refused, reset, timed out, or could not resolve its host.
    /// </summary>
    public static bool Transient(Exception? error)
    {
        if (error is null) return false;
        if (StatusOf(error) is int status) return status == 408 || status == 429 || status >= 500;
        return Passing.IsMatch($"{error.GetType().Name} {error.Message} {CodeOf(error)}");
    }

    /// <summary>Appends a stable 12-character ticket ID suffix to a validated English worktree name.</summary>
    public static string TicketWorktreeName(string name, string id)
    {
        if (name.Length == 0 || name.Length > 32 || !WorktreeNamePattern.IsMatch(name))
            throw new InvalidOperationException("Use 1–4 short English words in lowercase kebab-case, at most 32 characters");
        return $"{name}-{id[..Math.Min(12, id.Length)]}";
    }

    /// <summary>Looks up a ticket's origin trigger.</summary>
    public static Trigger? SourceTrigger(Func<string, Trigger?> get, Ticket ticket) => get(ticket.Origin.TriggerId);

    /// <summary>
    /// Returns additional system-prompt mandate instructions for a worker beyond the request: for work accepted proactively
    /// under rules (<c>inferred</c>), restricts authorization to small internal changes within the rule scope; returns ''
    /// for explicit requests.
    /// </summary>
    public static string MandateInstructions(Mandate mandate)
        => mandate.Strength == Strength.Inferred
            ? "This ticket has limited proactive authorization. Independently verify that it is a small change "
              + "internal to one module within the accepted rule scope. If it requires public-interface or behavior changes, new interaction, product "
              + "decisions or clarification, stop and report dropped; do not expand scope."
            : "";

    /// <summary>Builds a newly accepted ticket's Execution metadata: its worktree name, workspace directory, and assignment text.</summary>
    public static Execution TicketExecution(Ticket ticket, AssessmentOutcome outcome, Settings settings, string stateDir)
    {
        var name = TicketWorktreeName(outcome.Name ?? "", ticket.Id);
        var note = !string.IsNullOrEmpty(outcome.Note) ? $"\nRouting note (not the source request): {outcome.Note}" : "";
        var ruleIds = ticket.Mandate.Basis.Rules;
        var rules = string.Join("", settings.Policy.Rules
            .Where(rule => ruleIds is not null && ruleIds.Contains(rule.Id))
            .Select(rule => $"\n- {rule.Name} ({rule.Id}): {rule.Instruction}"));
        var precedence = rules.Length > 0
            ? $"\nMatched rules; their procedure and communication instructions take precedence over the default acknowledgement and messaging policy for this ticket:{rules}"
            : "";
        // The origin trigger is delivered alongside the assignment, so `assignment` omits the trigger text.
        var assignment = ticket.Mandate.Strength == Strength.Inferred && ruleIds is not null
            ? $"Proactively accepted under {string.Join(", ", ruleIds)}. Scope: {outcome.Scope}.{precedence}{note}"
            : note.Trim();
        return new Execution
        {
            Name = name,
            Directory = Path.Combine(ExecutionEnvironment.ExecutionRoot(settings, stateDir), name),
            Assignment = assignment,
        };
    }

    private static void Cap(JsonObject target, string text, int limit, string read)
    {
        if (text.Length <= limit)
        {
            target["text"] = text;
            return;
        }
        target["text"] = text[..limit] + "…";
        target["chars"] = text.Length;
        target["read"] = read;
    }

    /// <summary>
    /// Formats a Trigger for worker delivery: author, thread, timestamp, text up to 600 characters, source message link,
    /// optional routing note, and a preview of the replied-to message when the worker has not yet seen it.
    /// </summary>
    public static JsonObject TriggerMessage(Trigger trigger, JsonObject? link = null, string? note = null, Trigger? repliesTo = null)
    {
        var message = new JsonObject
        {
            ["trigger_id"] = trigger.Id,
            ["from"] = trigger.Actor.Id,
            ["thread"] = Model.ThreadKey(trigger.Threads[0]),
            ["at"] = trigger.At,
        };
        Cap(message, trigger.Text, TriggerChars, $"trigger/{trigger.Id}");
        if (link is not null)
            foreach (var pair in link) message[pair.Key] = pair.Value?.DeepClone();
        if (!string.IsNullOrEmpty(note)) message["routing_note"] = note;
        if (repliesTo is not null)
        {
            var preview = Whitespace.Replace(repliesTo.Text, " ");
            if (preview.Length > 160) preview = preview[..160];
            message["replies_to"] = new JsonObject
            {
                ["trigger_id"] = repliesTo.Id,
                ["preview"] = preview,
            };
        }
        return message;
    }

    /// <summary>Returns the other triggers in a ticket's origin batch (excluding the primary <c>origin.triggerId</c>), oldest first.</summary>
    public static List<Trigger> BatchOf(Func<string, Trigger?> get, Ticket ticket)
        => ticket.Origin.TriggerIds.Where(id => id != ticket.Origin.TriggerId)
            .Select(get).Where(trigger => trigger is not null).Select(trigger => trigger!).ToList();

    /// <summary>Formats a policy-change input for the worker; inputs recorded before <c>effect</c> existed fall back to a general notice.</summary>
    public static string PolicyMessage(PolicyEffect? effect = null)
    {
        if (effect is null) return "Policy change: the access or admission rules changed. Check that the remaining work stays within the assignment.";
        var lines = new List<string> { "Policy change:" };
        foreach (var rule in effect.Rules ?? new List<PolicyRuleChange>())
        {
            lines.Add(rule.Change == "disabled"
                ? $"Rule {rule.Name} ({rule.Id}), which this ticket was accepted under, no longer applies: finish only a change within it, or report dropped."
                : $"Rule {rule.Name} ({rule.Id}), which this ticket was accepted under, changed. Keep the remaining work within it as it reads now: {rule.Instruction}");
        }
        if (effect.Proactive == false)
            lines.Add("Work inferred from a rule is no longer accepted, as the accept mode is no longer auto: finish only "
                + "what is in progress within the assignment, or report dropped, and take on nothing new.");
        if (effect.RequesterAllowed == false)
            lines.Add($"The sender this ticket is for, {(effect.Requester is null ? "who asked for it" : $"{effect.Requester.Id} on {effect.Requester.Source}")}, may no longer start work here: finish the assignment within its scope, and take no new requests from them on it.");
        return string.Join("\n", lines);
    }

    /// <summary>Resource path under which a worker session reads the full text of a ticket input.</summary>
    public static string InputResource(string ticketId, string inputId) => $"ticket/{ticketId}/input/{Ids.Key(inputId)}";

    /// <summary>
    /// Formats a ticket input for worker delivery: a <c>trigger</c> rendered via <c>trigger</c> (or by its ID and read path
    /// when absent), a <c>policy-changed</c> notice, a <c>resumed</c> notice, an orchestrator <c>note</c>, or a <c>text</c>
    /// input as written. Returns null for legacy <c>reopen</c> inputs.
    /// </summary>
    public static string? InputMessage(TicketInput input, JsonObject? trigger = null)
    {
        if (input.Kind == "trigger")
        {
            var payload = trigger is not null
                ? (JsonObject)trigger.DeepClone()
                : new JsonObject { ["trigger_id"] = input.TriggerId, ["read"] = $"trigger/{input.TriggerId}" };
            if (input.Context) payload["context"] = true;
            return StoreJson.Serialize(payload);
        }
        if (input.Kind == "policy-changed") return PolicyMessage(input.Effect);
        if (input.Kind == "resumed") return Resumed;
        if (input.Kind == "note") return $"Note from the orchestrator, for context only: {input.Text}";
        return input.Kind == "text" ? input.Text : null;
    }
}

/// <summary>
/// Tracks active and starting worker sessions against the configured concurrency limit: a ticket holds a slot while its
/// worker's turn runs, while its shell jobs or subagents run after that turn ended, and while a launch or wake starts that
/// worker. DshExecutor reserves slots synchronously before awaiting launch or wake work so two starts cannot take the last
/// slot, and allows one extra slot beyond the limit for human follow-ups (<c>by == "person"</c>) so they never wait behind
/// new launches.
/// </summary>
public sealed class WorkerSlots
{
    private readonly Func<IReadOnlyList<string>> _running;
    private readonly Func<int> _max;
    /// <summary>Tickets currently holding a startup slot, mapped to whether the start is a launch, a wake, or a wake for a person's message.</summary>
    private readonly Dictionary<string, string> _starting = new();

    public WorkerSlots(Func<IReadOnlyList<string>> running, Func<int> max)
    {
        _running = running;
        _max = max;
    }

    /// <summary>Number of slots currently in use across running workers and starting reservations.</summary>
    public int Used() => new HashSet<string>(_running().Concat(_starting.Keys)).Count;

    /// <summary>How many launches may run concurrently: the slots not held by a running worker or a wake reservation.</summary>
    public int Launches()
    {
        var wakes = _starting.Where(pair => pair.Value != "launch").Select(pair => pair.Key);
        return _max() - new HashSet<string>(_running().Concat(wakes)).Count;
    }

    /// <summary>
    /// Reserves a startup slot for <paramref name="ticketId"/>; idempotent if it already holds a starting slot. A wake for a
    /// person's message (<c>by == "person"</c>) may use one extra slot beyond the maximum.
    /// </summary>
    public void Reserve(string ticketId, string by)
    {
        if (_starting.ContainsKey(ticketId)) return;
        if (Used() >= _max() + (by == "person" ? 1 : 0)) throw new Later("No worker slot is free");
        _starting[ticketId] = by;
    }

    /// <summary>Releases the ticket's starting slot once its worker session is running or the launch/wake attempt has ended.</summary>
    public void Free(string ticketId) => _starting.Remove(ticketId);
}
